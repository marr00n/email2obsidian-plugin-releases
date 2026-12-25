import { FileManager, TFile, TFolder, Vault } from 'obsidian';
import type { AttachmentMeta, DownloadAttachment, EmailDetail } from './api';
import {
  saveAttachments,
  saveBinaryData,
  type AttachmentSaveError,
  type Sleep,
} from './attachments';
import { cidKey, referencedCids, renderEmailMarkdown } from './helpers';
import type { NoteNamer } from './note-namer';
import type { SyncReport } from './sync-report';
import { stripSubjectPrefixes, type SubjectPrefixConfig } from './subject-prefixes';
import { childIgnoringCase, ensureFolder, folderAt } from './note-folder';
import { basename, dirname, extname, joinPosix } from './path-utils';

/** What one email-to-note job needs from its caller. */
export interface WriteEmailNoteContext {
  vault: Vault;
  fileManager: FileManager;
  /** Hands out the note path; already opened over the note folder. */
  namer: NoteNamer;
  /** The Service Client's `downloadAttachment`; credentials live in the client. */
  downloadAttachment: DownloadAttachment;
  /** Passed to `saveAttachments` for its retry pause; injectable for tests. */
  sleep?: Sleep;
  /**
   * Where this job's diagnostics and per-file warnings go — passed straight
   * through to `saveAttachments`. Use `silentSyncReport()` to say nothing.
   */
  report: SyncReport;
  /**
   * Forwarding/reply chatter ("RE:", "FWD:", ...) stripped off the start of
   * the subject before it becomes a filename. Undefined or blank strips
   * nothing: that is what `runSync` passes when the user has switched
   * stripping off.
   */
  subjectPrefixStrip?: SubjectPrefixConfig;
  /**
   * Whether an email carrying attachments gets its own folder —
   * `noteFolder/Subject/Subject.md` alongside `noteFolder/Subject/*` for the
   * files — instead of the note landing under `noteFolder` on its own with
   * its files wherever the Obsidian Vault's attachment setting points.
   * Undefined means no, the shipped default; the settings toggle passes
   * `true` to turn it on.
   */
  useAttachmentFolders?: boolean;
}

export interface WriteEmailNoteResult {
  /** The path the note was written to, as reserved by the Note Namer. */
  notePath: string;
  /**
   * Per-file failures — a download that failed, a data URI that would not
   * decode. These are reported, never thrown: one bad attachment does not
   * cost the user the note.
   */
  attachmentErrors: AttachmentSaveError[];
}

/**
 * One email becomes one note plus its files.
 *
 * Reserves a note path, writes the note, saves the email's attachments and
 * inline images beside it, and hands back the path plus whatever went wrong
 * per file. The path it settles on never names another note that was there
 * before — see `claimNotePath`, and `writeOrCreateNote` for one that arrives
 * while the files are being saved.
 *
 * ## The note is created empty before any file is saved
 *
 * This ordering is load-bearing, not incidental. Attachment paths come from
 * Obsidian's `fileManager.getAvailablePathForAttachment(name, sourcePath)`,
 * which resolves the user's attachment-location setting — "same folder as the
 * current file", "in a subfolder under the current folder" — against the
 * actual vault state at the moment it is called. If the note at `sourcePath`
 * does not exist yet, Obsidian cannot resolve those relative settings and
 * files land in the wrong folder. That was a shipped bug (commit d2961b6).
 *
 * So the job is two-phase: create the note empty, save every file against it,
 * then write the rendered markdown into the note that is already there. The
 * rendered markdown embeds the paths the saves came back with, so the render
 * cannot come first either.
 *
 * Callers do not need to know any of this — nor that rendering the body itself
 * writes files (inline data URIs), nor that those writes need a `sourcePath`.
 *
 * Attachment trouble comes back in `attachmentErrors` rather than thrown —
 * one bad file does not cost the user the note. It throws when the note
 * itself cannot be written, and when the service rate limits a download: that
 * one is the run's to answer, not this note's (see `saveAttachments`). Either
 * way the empty note phase one created is taken back on the way out.
 */
export async function writeEmailNote(
  ctx: WriteEmailNoteContext,
  detail: EmailDetail
): Promise<WriteEmailNoteResult> {
  const { vault, namer } = ctx;

  // Partition once, here. `saveAttachments` takes the non-inline files;
  // `renderEmailMarkdown` lists those same files in the Attachments section.
  // Inline attachments are not saved from this list at all — they reach the
  // note as data URIs in the body and are saved by the inline saver below.
  const { inline, nonInline } = partitionByInline(
    detail.attachments,
    detail.markdownBody
  );
  // Data-URI images in the body are saved as files too, even with no
  // attachment metadata behind them, so they count.
  const hasAttachments =
    inline.length > 0 || nonInline.length > 0 || hasDataUriEmbed(detail.markdownBody);
  const useFolder = ctx.useAttachmentFolders === true && hasAttachments;

  // The subject as it becomes a filename only — the title in the note's own
  // frontmatter stays `detail.subject`, untouched.
  const namingSubject = ctx.subjectPrefixStrip
    ? stripSubjectPrefixes(detail.subject, ctx.subjectPrefixStrip, (msg) => ctx.report.warn(msg))
    : detail.subject;

  const { notePath, attachmentFolder } = await claimNotePath(
    vault,
    namer,
    detail,
    namingSubject,
    useFolder
  );

  // Remembered so a failure below can take back a folder this run made, and
  // only that: a folder that was already there, with a note being rewritten
  // inside it, is left alone.
  const createdFolder =
    attachmentFolder !== undefined && !vault.getAbstractFileByPath(attachmentFolder)
      ? attachmentFolder
      : undefined;

  try {
    if (createdFolder !== undefined) {
      await ensureFolder(vault, createdFolder);
    }
    // Phase one: the empty note. See the ordering invariant above. A note
    // already there satisfies it, and keeps its contents until phase two has
    // new ones, so a failure in between costs nothing.
    if (!vault.getAbstractFileByPath(notePath)) {
      await vault.create(notePath, '');
    }
  } catch (error) {
    if (createdFolder !== undefined) {
      await discardEmptyFolder(ctx, createdFolder);
    }
    throw error;
  }

  try {
    return await fillNote(
      ctx,
      detail,
      { notePath, attachmentFolder },
      namingSubject,
      { inline, nonInline }
    );
  } catch (error) {
    // The email was not written, so a note phase one made is normally still an
    // empty placeholder (one that was already there kept its contents, and
    // stays). Left there it is a blank note in the user's inbox for ever,
    // and because its name is taken the next run writes the same email
    // beside it as `-1`. Take it back before the failure goes up.
    await discardEmptyNote(ctx, notePath);
    if (createdFolder !== undefined) {
      await discardEmptyFolder(ctx, createdFolder);
    }
    throw error;
  }
}

/** Does the body carry an image as a `data:` URI, which the inline saver turns into a file? */
function hasDataUriEmbed(markdownBody: string): boolean {
  return /!\[[^\]]*\]\(\s*data:/i.test(markdownBody);
}

/**
 * Phase two: everything that happens once the empty note exists — the files,
 * the render, and the contents written into the note phase one created, or
 * into the next free name if another email's note has taken that one.
 */
async function fillNote(
  ctx: WriteEmailNoteContext,
  detail: EmailDetail,
  claimed: ClaimedNotePath,
  namingSubject: string,
  attachments: { inline: AttachmentMeta[]; nonInline: AttachmentMeta[] }
): Promise<WriteEmailNoteResult> {
  const { vault, namer, fileManager, downloadAttachment, report, sleep } = ctx;
  const { attachmentFolder } = claimed;
  let { notePath } = claimed;
  const { inline, nonInline } = attachments;

  // `attachmentFolder` is the per-email folder when this email's note sits
  // in one. Passed to both savers below so every file this email owns lands
  // beside its note rather than wherever the Obsidian Vault's attachment
  // setting would otherwise put it.
  const attachmentErrors: AttachmentSaveError[] = [];

  const saveStart = Date.now();
  const savedAttachments = await saveAttachments({
    vault,
    fileManager,
    nonInlineAttachments: nonInline,
    sourcePath: claimed.notePath,
    downloader: downloadAttachment,
    report,
    sleep,
    folderOverride: attachmentFolder,
  });
  report.debug(
    `saveAttachments for email ${detail.id} completed in ${Date.now() - saveStart}ms; saved ${
      Object.keys(savedAttachments.savedPathById).length
    } of ${nonInline.length} non-inline attachments (${inline.length} inline)`
  );
  attachmentErrors.push(...savedAttachments.errors);

  const renderStart = Date.now();
  const renderResult = await renderEmailMarkdown(
    detail,
    {
      nonInlineAttachments: nonInline,
      savedPaths: savedAttachments.savedPathById,
      inlineSaver: (opts) =>
        saveBinaryData({
          vault,
          fileManager,
          data: opts.data,
          suggestedName: opts.suggestedName,
          sourcePath: claimed.notePath,
          mimeType: opts.mimeType,
          folderOverride: attachmentFolder,
        }),
    }
  );
  report.debug(
    `renderEmailMarkdown for email ${detail.id} in ${Date.now() - renderStart}ms (inline embeds: ${
      Object.keys(renderResult.inlineEmbeds).length
    }, inline errors: ${renderResult.inlineErrors.length})`
  );
  attachmentErrors.push(...renderResult.inlineErrors);

  // Phase two: the same note, now with its contents.
  const writeStart = Date.now();
  while (!(await writeOrCreateNote(vault, notePath, renderResult.markdown, detail.id))) {
    // Another email's note landed here while the files downloaded. It stays,
    // and this one goes under the next free name. The files are already saved
    // and linked by their full paths, so they need not move.
    ({ notePath } = await claimNotePath(vault, namer, detail, namingSubject, false));
  }
  report.debug(`writeOrCreateNote ${notePath || '(root)'} in ${Date.now() - writeStart}ms`);

  return { notePath, attachmentErrors };
}

/**
 * Undo phase one. Only ever removes a file that is still empty: a note that
 * was already there with contents kept them, and anything written since is
 * someone else's, so both stay. Trashed rather than deleted, so it follows the
 * user's own deletion preference.
 */
async function discardEmptyNote(
  ctx: WriteEmailNoteContext,
  notePath: string
): Promise<void> {
  const file = ctx.vault.getAbstractFileByPath(notePath);
  if (!(file instanceof TFile)) return;
  try {
    if ((await ctx.vault.read(file)).trim().length) return;
    await ctx.fileManager.trashFile(file);
  } catch (error) {
    // The original failure is the one worth reporting; this is a tidy-up.
    ctx.report.warn(
      `Could not remove the empty note at ${notePath}: ${(error as Error).message}`
    );
  }
}

/**
 * Undo the per-email folder phase one made, once its note is gone. Kept if
 * anything is still in it: an attachment that saved before the failure is
 * the user's to keep, and a note that was not empty stayed put.
 */
async function discardEmptyFolder(
  ctx: WriteEmailNoteContext,
  folderPath: string
): Promise<void> {
  const folder = ctx.vault.getAbstractFileByPath(folderPath);
  if (!(folder instanceof TFolder) || folder.children.length > 0) return;
  try {
    await ctx.fileManager.trashFile(folder);
  } catch (error) {
    ctx.report.warn(
      `Could not remove the empty folder at ${folderPath}: ${(error as Error).message}`
    );
  }
}

/**
 * The frontmatter property every note this plugin writes carries: the id of
 * the email the note was made from.
 */
const EMAIL_ID_PROPERTY = 'email2obsidianID';

/**
 * How many names to try before giving up. Only a name that some other note or
 * file already holds costs an attempt, so reaching this means the folder is
 * genuinely full under this subject — worth failing loudly over.
 */
const MAX_NAME_ATTEMPTS = 100;

/**
 * Take a note path the Note Namer hands out, and keep taking the next one
 * until it names something safe to write.
 *
 * The namer scans the destination folder once, so between that scan and this
 * write a file can appear at the path it believes is free — Obsidian Sync
 * landing a note from another device, another plugin, the user. Writing there
 * replaced that file's whole contents with an email, silently and with no
 * undo. Each name is therefore checked against the vault as it is right now,
 * and anything that is not this same email's note — one this plugin made from
 * a different email included — is a collision like any other: the namer is
 * asked again and answers `-1`, `-2`, and so on.
 *
 * Concurrent workers stay safe because `reserve` still hands out and records
 * each candidate in one tick; the awaits here only decide whether to keep the
 * name it gave or step past it, and a name stepped past stays reserved.
 *
 * A candidate can be occupied in either of two shapes: the plain note file
 * the namer named, or a per-email folder of the same base name with the note
 * inside it. Folders matter only when this email is to get one: then its own
 * note is rewritten inside the folder it already has, and any other folder of
 * that name is a collision, so this email's files never go into it. Otherwise
 * the note takes the name the namer gave, and no folder is looked into. Folder
 * names are compared ignoring letter case, as the disk under the vault may.
 */
async function claimNotePath(
  vault: Vault,
  namer: NoteNamer,
  detail: EmailDetail,
  namingSubject: string,
  useFolder: boolean
): Promise<ClaimedNotePath> {
  for (let attempt = 0; attempt < MAX_NAME_ATTEMPTS; attempt += 1) {
    const candidate = namer.reserve(namingSubject, detail.createdAt);
    const flat: ClaimedNotePath = { notePath: candidate, attachmentFolder: undefined };

    const existing = vault.getAbstractFileByPath(candidate);
    if (existing instanceof TFile) {
      if (await isNoteOf(vault, existing, detail.id)) return flat;
      continue;
    }
    if (existing) continue;
    if (!useFolder) return flat;

    const parent = folderAt(vault, dirname(candidate));
    const sameName = parent && childIgnoringCase(parent, basename(candidate, extname(candidate)));
    if (sameName instanceof TFolder) {
      const inner = childIgnoringCase(sameName, basename(candidate));
      if (inner instanceof TFile && (await isNoteOf(vault, inner, detail.id))) {
        return { notePath: inner.path, attachmentFolder: sameName.path };
      }
    }
    if (sameName) continue;

    const attachmentFolder = attachmentFolderFor(candidate);
    return { notePath: joinPosix(attachmentFolder, basename(candidate)), attachmentFolder };
  }
  throw new Error(
    `Could not find a free filename for email ${detail.id} after ${MAX_NAME_ATTEMPTS} tries.`
  );
}

/**
 * Where a note goes, and the per-email folder its files go to with it —
 * undefined when its files follow the Obsidian Vault's attachment setting.
 */
interface ClaimedNotePath {
  notePath: string;
  attachmentFolder: string | undefined;
}

/**
 * The per-email folder a note path would sit in if it carried attachments:
 * `Notes/Hello.md` → `Notes/Hello`.
 */
function attachmentFolderFor(candidate: string): string {
  return joinPosix(dirname(candidate), basename(candidate, extname(candidate)));
}

/**
 * Is this file the note of email `emailId`, and so safe to rewrite with it?
 *
 * Carrying `email2obsidianID` is not enough: two emails can share a subject,
 * and rewriting one's note with the other loses it. The id has to match. An
 * empty file counts too: that is what a run interrupted between creating the
 * note and filling it leaves behind, and there is no content in it to lose.
 */
async function isNoteOf(vault: Vault, file: TFile, emailId: number): Promise<boolean> {
  let contents: string;
  try {
    contents = await vault.read(file);
  } catch {
    // Unreadable is not provably ours, so treat it as the user's.
    return false;
  }
  if (!contents.trim().length) return true;
  return emailIdOf(contents) === emailId;
}

/** The id of the email a note was made from, or null if it names none. */
function emailIdOf(contents: string): number | null {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/.exec(contents);
  if (!frontmatter) return null;
  // Obsidian may requote the value when the user edits the note's properties.
  const id = new RegExp(`^${EMAIL_ID_PROPERTY}:[ \\t]*["']?(\\d+)["']?[ \\t]*\\r?$`, 'm').exec(
    frontmatter[1]
  );
  return id ? Number(id[1]) : null;
}

/**
 * An attachment is left to the body only when the body can carry it: an
 * image, in an email whose body holds data URIs. Anything else marked inline
 * (Apple Mail and Outlook mark PDFs this way) is downloaded like any other
 * file, or it would never reach the vault at all.
 *
 * So is an inline image the body refers to by `cid:`, even when other images
 * in the same body are data URIs: the body does not carry that one, and the
 * reference is rewritten to the downloaded file (`rewriteCidReferences`).
 */
function partitionByInline(
  attachments: AttachmentMeta[] | undefined,
  markdownBody: string
): {
  inline: AttachmentMeta[];
  nonInline: AttachmentMeta[];
} {
  const bodyEmbeds = markdownBody.includes('data:');
  const referenced = referencedCids(markdownBody);
  const inline: AttachmentMeta[] = [];
  const nonInline: AttachmentMeta[] = [];
  for (const att of attachments || []) {
    const referencedByCid =
      att.contentId !== null && referenced.has(cidKey(att.contentId));
    const embeddedInBody =
      att.isInline &&
      bodyEmbeds &&
      !referencedByCid &&
      att.mimeType.toLowerCase().startsWith('image/');
    if (embeddedInBody) {
      inline.push(att);
    } else {
      nonInline.push(att);
    }
  }
  return { inline, nonInline };
}

/**
 * Write `contents` as the note of email `emailId`, or answer false and change
 * nothing when the file has become a different email's note. Only another
 * email's id stops it: a template plugin may fill the empty note the moment it
 * is created, and treating that as foreign would push every email to `-1`. The
 * cost is that any other text put there during the save is replaced too.
 */
async function writeOrCreateNote(
  vault: Vault,
  path: string,
  contents: string,
  emailId: number
): Promise<boolean> {
  const existing = vault.getAbstractFileByPath(path);
  if (!(existing instanceof TFile)) {
    await vault.create(path, contents);
    return true;
  }
  let written = true;
  await vault.process(existing, (current) => {
    const holder = emailIdOf(current);
    written = holder === null || holder === emailId;
    return written ? contents : current;
  });
  return written;
}
