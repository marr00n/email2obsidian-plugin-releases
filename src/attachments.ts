/* global setTimeout */
import { Vault, TFile, FileManager } from 'obsidian';
import { childIgnoringCase, folderAt } from './note-folder';
import { ApiError, endsRun } from './api';
import type { AttachmentDownload, AttachmentMeta, DownloadAttachment } from './api';
import { basename, extname, joinPosix } from './path-utils';
import { mapWithConcurrency } from './concurrency';
import type { SyncReport } from './sync-report';

export interface SaveAttachmentsOptions {
  vault: Vault;
  fileManager: FileManager;
  sourcePath: string;
  /**
   * Non-inline attachments only. The caller partitions the email's attachment
   * list once (see `writeEmailNote`); anything passed here is downloaded and
   * saved, inline or not.
   */
  nonInlineAttachments: AttachmentMeta[];
  /** Where per-file failures are warned. Use `silentSyncReport()` to say nothing. */
  report: SyncReport;
  /** The Service Client's `downloadAttachment`; credentials live in the client. */
  downloader: DownloadAttachment;
  /** How the retry pause is taken. Injectable so tests need not really wait. */
  sleep?: Sleep;
  /**
   * When set, every file is saved directly into this folder instead of
   * wherever `fileManager.getAvailablePathForAttachment` would put it —
   * the per-email attachment folder (see `write-email-note.ts`). Undefined
   * keeps the plugin's long-standing behaviour of following the Obsidian
   * Vault's own attachment-location setting.
   */
  folderOverride?: string;
}

export type Sleep = (ms: number) => Promise<void>;

export interface SaveAttachmentsResult {
  errors: AttachmentSaveError[];
  savedPathById: Record<number, string>;
}

export type AttachmentSaveContext = AttachmentMeta | InlineAttachmentContext;

export interface AttachmentSaveError {
  context: AttachmentSaveContext;
  message: string;
}

export interface InlineAttachmentContext {
  emailId: number;
  placeholderIndex: number;
  mimeType?: string | null;
  dataUriSnippet?: string;
  altText?: string | null;
}

const MIME_EXTENSION_MAP: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
};

export function buildAttachmentBase(opts: {
  source: 'inline' | 'api';
  emailId: number;
  index: number;
  suggestedName?: string | null;
  mimeType?: string | null;
}): string {
  const { source, emailId, index, suggestedName, mimeType } = opts;
  const fallbackPrefix = source === 'api' ? 'attachment' : 'inline';
  const fallback = `${fallbackPrefix}-${emailId}-${index}`;
  const mimeExt = getExtensionForMime(mimeType);

  const sanitized = suggestedName ? sanitizeAttachmentName(suggestedName, '') : '';
  // A name that sanitises down to nothing but an extension (`#.pdf` becomes
  // `.pdf`) would be saved as a dotfile, which Obsidian does not index, so a
  // link to it opens an empty note. Such a name falls back like a missing one.
  if (sanitized && !sanitized.startsWith('.')) {
    const ext = extname(sanitized);
    if (ext && ext.length) {
      return sanitized;
    }
    return `${sanitized}${mimeExt}`;
  }

  return `${fallback}${mimeExt}`;
}

export function getExtensionForMime(mime?: string | null): string {
  if (!mime || typeof mime !== 'string') {
    return '.bin';
  }
  const normalized = mime.split(';')[0]?.trim().toLowerCase();
  if (!normalized) {
    return '.bin';
  }
  return MIME_EXTENSION_MAP[normalized] ?? '.bin';
}

export function toAttachmentSaveError(
  context: AttachmentSaveContext,
  err: unknown
): AttachmentSaveError {
  const message =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : 'Unknown attachment error';
  return { context, message };
}

export async function saveBinaryData(opts: {
  vault: Vault;
  fileManager: FileManager;
  data: ArrayBuffer;
  suggestedName: string;
  sourcePath: string;
  mimeType?: string | null;
  /** See `SaveAttachmentsOptions.folderOverride`. */
  folderOverride?: string;
}): Promise<{ filename: string; path: string }> {
  const { vault, fileManager, data, suggestedName, sourcePath, mimeType, folderOverride } = opts;

  const sanitized = sanitizeAttachmentName(suggestedName);
  const providedExt = extname(sanitized);
  const extension = providedExt || getExtensionForMime(mimeType);
  const base = basename(sanitized, providedExt);
  const fileName = `${base}${extension}`;

  const path = folderOverride !== undefined
    ? getAvailablePathInFolder(vault, folderOverride, fileName)
    : await fileManager.getAvailablePathForAttachment(fileName, sourcePath);
  await writeBinaryFile(vault, path, data);

  return { filename: basename(path), path };
}

/**
 * The collision-safe equivalent of `fileManager.getAvailablePathForAttachment`
 * for a folder chosen by the plugin rather than by the user's attachment
 * settings: try `name.ext`, then `name 1.ext`, `name 2.ext`, and so on, until
 * nothing in the vault sits at that path.
 */
function getAvailablePathInFolder(vault: Vault, folder: string, fileName: string): string {
  const ext = extname(fileName);
  const base = basename(fileName, ext);
  const target = folderAt(vault, folder);
  // Ignoring case: `Scan.PDF` and `scan.pdf` are one file on the disks under
  // macOS and Windows vaults.
  const taken = (name: string) => target !== null && childIgnoringCase(target, name) !== null;
  let name = fileName;
  let suffix = 1;
  while (taken(name)) {
    name = `${base} ${suffix}${ext}`;
    suffix += 1;
  }
  return joinPosix(folder, name);
}

/**
 * How long to wait before each retry of a rate-limited download.
 *
 * One, deliberately: the transport already retries a 429 once (`safeFetch`),
 * so each attempt here is two requests, and a rate limit that survives both
 * of these is the service meaning it.
 */
const RATE_LIMIT_RETRY_DELAYS_MS = [3000];

const defaultSleep: Sleep = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

function isRateLimited(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'rate-limited';
}

/**
 * Download and save the given (already non-inline) attachments to the vault,
 * collision-proofing filenames. Targets the attachment folder when provided,
 * otherwise the note folder. The note at `sourcePath` must already exist —
 * Obsidian resolves relative attachment locations against it.
 *
 * ## A rate limit is the run's problem, not the file's
 *
 * Every other download failure is per-file: it is reported, the note is
 * written with the link it can manage, and the email counts as done. A rate
 * limit cannot be treated that way. The service is asking the whole run to
 * slow down, so skipping the file would write a note with a broken link, mark
 * the email as imported — a re-fetch will never repair it — and carry on
 * hammering the service for every attachment after it.
 *
 * So a rate-limited download is retried after a pause, and if it is still
 * rate limited it is thrown, out through `writeEmailNote` to `runSync`, which
 * stops the run and leaves the email unrecorded for the next one. An API key
 * that expires part way through ends the run the same way, without the retry.
 */
export async function saveAttachments(
  opts: SaveAttachmentsOptions
): Promise<SaveAttachmentsResult> {
  const {
    vault,
    fileManager,
    nonInlineAttachments,
    sourcePath,
    report,
    downloader,
    sleep = defaultSleep,
    folderOverride,
  } = opts;

  const errors: AttachmentSaveError[] = [];
  const savedPathById: Record<number, string> = {};

  // Held rather than thrown from inside the worker: a second worker throwing
  // after the pool has already rejected would have nowhere to land. Once set,
  // `shouldStop` keeps the pool from starting any download it has not begun,
  // and the run is abandoned below.
  let runEnd = null as ApiError | null;

  const downloads = await mapWithConcurrency(
    nonInlineAttachments,
    3,
    async (att, index) => {
      const baseName = buildAttachmentBase({
        source: 'api',
        emailId: att.id,
        index,
        suggestedName: att.fileName,
        mimeType: att.mimeType,
      });

      try {
        const downloaded = await downloadWithRetry({
          downloader,
          att,
          baseName,
          report,
          sleep,
        });
        return { att, baseName, downloaded };
      } catch (error) {
        if (endsRun(error)) {
          runEnd = error;
          return null;
        }
        const errObj = toAttachmentSaveError(att, error);
        report.warn(`Attachment ${att.id}: ${errObj.message}`);
        errors.push(errObj);
        return null;
      }
    },
    { shouldStop: () => runEnd !== null }
  );

  if (runEnd) throw runEnd;

  for (const item of downloads) {
    if (!item || !item.downloaded) continue;
    const { att, baseName, downloaded } = item;

    try {
      const saved = await saveBinaryData({
        vault,
        data: downloaded.data,
        suggestedName: baseName,
        fileManager,
        sourcePath,
        mimeType: downloaded.mimeType,
        folderOverride,
      });
      savedPathById[att.id] = saved.path;
    } catch (error) {
      const errObj = toAttachmentSaveError(att, error);
      report.warn(`Attachment ${att.id}: ${errObj.message}`);
      errors.push(errObj);
    }
  }

  return { errors, savedPathById };
}

/**
 * One attachment's download, retried while the service is asking for a pause.
 * Any other failure is handed straight back to the caller, which reports it
 * per file; a rate limit that outlasts every retry is handed back too, and
 * the caller treats that one as the end of the run.
 */
async function downloadWithRetry(opts: {
  downloader: DownloadAttachment;
  att: AttachmentMeta;
  baseName: string;
  report: SyncReport;
  sleep: Sleep;
}): Promise<AttachmentDownload> {
  const { downloader, att, baseName, report, sleep } = opts;

  for (let attempt = 0; ; attempt += 1) {
    try {
      return await downloader(att.id, baseName);
    } catch (error) {
      const delay = RATE_LIMIT_RETRY_DELAYS_MS[attempt];
      if (!isRateLimited(error) || delay === undefined) throw error;
      report.debug(
        `Attachment ${att.id}: rate limited, retrying in ${delay}ms (attempt ${attempt + 1})`
      );
      await sleep(delay);
    }
  }
}

function sanitizeAttachmentName(name: string, emptyName = 'attachment'): string {
  const cleaned = name
    // Obsidian's own list of characters a file name cannot hold. Most are
    // illegal on some file system; `#`, `^`, `[` and `]` (and `|`) break a
    // wikilink to the file, as the inline `![[…]]` embeds usually are, so an
    // image named `Rechnung #12.png` was embedded as a note called `Rechnung `.
    // The folder can still hold them; `embedLink` in helpers.ts covers that.
    .replace(/[\\/:*?"<>|#^[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return emptyName;
  const ext = extname(cleaned);
  const base = basename(cleaned, ext);
  return `${base}${ext}`;
}

async function writeBinaryFile(
  vault: Vault,
  filePath: string,
  data: ArrayBuffer
): Promise<void> {
  const existing = vault.getAbstractFileByPath(filePath);
  if (existing instanceof TFile) {
    await vault.modifyBinary(existing, data);
    return;
  }
  await vault.createBinary(filePath, data);
}
