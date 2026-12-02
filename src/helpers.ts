import type { EmailDetail, AttachmentMeta } from './api';
import type { AttachmentSaveError, InlineAttachmentContext } from './attachments';
import { buildAttachmentBase, toAttachmentSaveError } from './attachments';

export interface InlinePlaceholderResult {
  body: string;
  inlineEmbeds: Record<number, string>;
  inlineMeta: InlineAttachmentContext[];
  errors: AttachmentSaveError[];
}

export type InlineBinarySaver = (opts: {
  data: ArrayBuffer;
  suggestedName: string;
  mimeType?: string | null;
}) => Promise<{ filename: string; path: string }>;

export interface RenderedMarkdown {
  markdown: string;
  inlineEmbeds: Record<number, string>;
  inlineErrors: AttachmentSaveError[];
}

export interface RenderMarkdownOptions {
  /**
   * The email's non-inline attachments — the ones that get an Attachments
   * section entry. Partitioned once by the caller (see `writeEmailNote`);
   * this function does not re-filter.
   */
  nonInlineAttachments: AttachmentMeta[];
  savedPaths?: Record<number, string>;
  inlineSaver: InlineBinarySaver;
}

export async function processInlinePlaceholders(
  email: EmailDetail,
  saveBinary: InlineBinarySaver
): Promise<InlinePlaceholderResult> {
  const body = email.markdownBody ?? '';
  const pattern = /!\[\s*([^\]]*?)\s*\]\s*\(\s*(data:[^)]+?)\s*\)/gims;

  let lastIndex = 0;
  let placeholderIndex = 0;
  let output = '';

  const inlineEmbeds: Record<number, string> = {};
  const inlineMeta: InlineAttachmentContext[] = [];
  const errors: AttachmentSaveError[] = [];

  const matches = Array.from(body.matchAll(pattern)) as RegExpMatchArray[];
  for (const match of matches) {
    const matchIndex = match.index ?? 0;
    const matchEnd = matchIndex + match[0].length;
    const altRaw = (match[1] ?? '').trim();
    const dataUriRaw = (match[2] ?? '').trim();

    const context: InlineAttachmentContext = {
      emailId: email.id,
      placeholderIndex,
      dataUriSnippet: dataUriRaw.slice(0, 80),
      altText: altRaw || null,
    };

    inlineMeta.push(context);
    output += body.slice(lastIndex, matchIndex);

    const parsed = parseDataUri(dataUriRaw);
    if (!parsed.ok) {
      errors.push(toAttachmentSaveError(context, parsed.error));
      output += match[0];
      placeholderIndex += 1;
      lastIndex = matchEnd;
      continue;
    }

    context.mimeType = parsed.mimeType;

    let binary: ArrayBuffer;
    try {
      binary = decodeBase64ToArrayBuffer(parsed.base64Data);
    } catch (error) {
      errors.push(toAttachmentSaveError(context, error));
      output += match[0];
      placeholderIndex += 1;
      lastIndex = matchEnd;
      continue;
    }

    const baseName = buildAttachmentBase({
      source: 'inline',
      emailId: email.id,
      index: placeholderIndex,
      suggestedName: altRaw || undefined,
      mimeType: parsed.mimeType ?? undefined,
    });

    try {
      const saved = await saveBinary({
        data: binary,
        suggestedName: baseName,
        mimeType: parsed.mimeType,
      });

      inlineEmbeds[placeholderIndex] = saved.path;
      output += embedLink(saved.path);
    } catch (error) {
      errors.push(toAttachmentSaveError(context, error));
      output += match[0];
    }

    placeholderIndex += 1;
    lastIndex = matchEnd;
  }

  output += body.slice(lastIndex);

  return { body: output, inlineEmbeds, inlineMeta, errors };
}

/**
 * Build markdown with frontmatter, body replacements for inline attachments,
 * and a trailing Attachments section for the non-inline files the caller
 * supplies. Rendering the body can itself save files, via `inlineSaver`.
 */
export async function renderEmailMarkdown(
  email: EmailDetail,
  options: RenderMarkdownOptions
): Promise<RenderedMarkdown> {
  const tags = Array.from(new Set([...email.hashtags, 'email2obsidian']));
  const frontmatter = [
    '---',
    `title: ${yamlString(email.subject)}`,
    `created: ${email.createdAt}`,
    // Each tag quoted: bare, a tag holding a comma became two tags and one
    // holding brackets became a nested list.
    `tags: [${tags.map(yamlString).join(', ')}]`,
    `email2obsidianID: ${email.id}`,
    // ADR-0003: every note carries the Vault Marker it arrived under, so a
    // later cleanup or re-route can work locally. Written on every note and
    // left empty for an Unmarked Email rather than omitted, so a query over
    // the property needs no null branch.
    `email2obsidianVault: ${yamlString(email.vaultMarker ?? '')}`,
    '---',
  ].join('\n');

  const shouldProcessInline =
    typeof email.markdownBody === 'string' &&
    email.markdownBody.includes('data:') &&
    email.markdownBody.includes('![');

  const inlineResult = shouldProcessInline
    ? await processInlinePlaceholders(email, options.inlineSaver)
    : {
        body: email.markdownBody ?? '',
        inlineEmbeds: {},
        inlineMeta: [],
        errors: [],
      };

  const nonInline = options.nonInlineAttachments;

  const body = rewriteCidReferences(inlineResult.body, nonInline, options.savedPaths);

  const attachmentSection = nonInline.length
    ? buildAttachmentSection(nonInline, options.savedPaths)
    : '';

  const markdown = [frontmatter, '', body.trimEnd(), attachmentSection]
    .filter(Boolean)
    .join('\n\n');

  return {
    markdown,
    inlineEmbeds: inlineResult.inlineEmbeds,
    inlineErrors: inlineResult.errors,
  };
}

/**
 * The key a `cid:` reference and a Content-ID are compared by.
 *
 * `cid:abc%40host` names the part whose Content-ID header is `<abc@host>`
 * (RFC 2392), so the scheme, the percent-encoding and the brackets all come
 * off. Compared without case: mail clients are not consistent about it, and
 * two parts of one email never differ by case alone.
 */
export function cidKey(value: string): string {
  // Turndown backslash-escapes `)` and `\` in a bare target; undo that first.
  let id = value.trim().replace(/^cid:/i, '').replace(/\\(.)/g, '$1');
  try {
    id = decodeURIComponent(id);
  } catch {
    // A stray `%` that is not an escape: compare the text as it is.
  }
  return id.replace(/^<(.*)>$/, '$1').trim().toLowerCase();
}

/**
 * A `cid:` target as turndown writes it: bare, with any `)` or `\` in it
 * backslash-escaped, or in angle brackets, where it may hold spaces.
 */
const CID_TARGET = String.raw`<(cid:[^>]+)>|(cid:(?:\\.|[^\s)\\])+)`;

/**
 * Link text, which may already hold one embed: turndown writes an image
 * wrapped in a link as `[![alt](cid:…)](cid:…)`, and the inner image is
 * rewritten first, to `![[…]]` or `![](…)`.
 */
const CID_TEXT = String.raw`(?:\\.|!\[\[[^\]]*\]\]|!\[[^\]]*\]\([^)]*\)|[^[\]\\])*`;

/** An optional link title: `"…"` or `'…'`, with escaped quotes inside. */
const CID_TITLE = String.raw`(?:\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'))?`;

/**
 * A `cid:` image or link, as the service's HTML-to-markdown conversion writes
 * them: `![alt](cid:…)` or `[text](cid:…)`, optionally with a title.
 */
function cidReferencePattern(): RegExp {
  return new RegExp(
    String.raw`(!?)\[(${CID_TEXT})\]\(\s*(?:${CID_TARGET})${CID_TITLE}\s*\)`,
    'gi'
  );
}

/**
 * The Content-IDs the email text refers to, as `cidKey` keys. Read with the
 * same pattern `rewriteCidReferences` rewrites, so the two cannot disagree
 * about what counts as a reference.
 */
export function referencedCids(body: string): Set<string> {
  const keys = new Set<string>();
  const matches: RegExpMatchArray[] = Array.from(body.matchAll(cidReferencePattern()));
  for (const match of matches) {
    keys.add(cidKey(match[3] ?? match[4] ?? ''));
    // A link's text can hold an image of its own (`[![…](cid:…)](cid:…)`).
    const inner: Set<string> = referencedCids(match[2] ?? '');
    inner.forEach((key) => keys.add(key));
  }
  return keys;
}

/**
 * Point every `cid:` reference in the email text at the file it names.
 *
 * Apple Mail and Outlook show attachments inside the HTML, above all in a
 * forwarded message, and refer to each by Content-ID. Left as they arrive,
 * those references are links into the original email that Obsidian cannot
 * follow, so the note showed a link to the attachment that opened an empty
 * note, although the file itself had been saved.
 *
 * A reference that matches a saved attachment becomes an embed (`![…]`) or
 * a link (`[…]`) to it. One that matches nothing saved, because the service
 * sent no Content-ID or the download failed, keeps only its text: a dead
 * link is worse than none.
 *
 * A link wrapping an image needs two passes, inner image first; the loop
 * stops as soon as a pass changes nothing.
 */
function rewriteCidReferences(
  body: string,
  attachments: AttachmentMeta[],
  savedPaths: Record<number, string> | undefined
): string {
  if (!/cid:/i.test(body)) return body;

  const pathByCid = new Map<string, string>();
  for (const att of attachments) {
    const path = savedPaths?.[att.id];
    if (att.contentId && path) pathByCid.set(cidKey(att.contentId), path);
  }

  const rewriteOnce = (text: string) =>
    text.replace(
      cidReferencePattern(),
      (_match, isEmbed: string, label: string, bracketed?: string, bare?: string) => {
        const path = pathByCid.get(cidKey(bracketed ?? bare ?? ''));
        if (!path) return label;
        if (isEmbed) return embedLink(path);
        return fileLink(label.trim().length ? label : escapeLinkText(fileNameOf(path)), path);
      }
    );

  let current = body;
  for (let pass = 0; pass < 3; pass += 1) {
    const next = rewriteOnce(current);
    if (next === current) break;
    current = next;
  }
  return current;
}

/** The last segment of a vault path. */
function fileNameOf(path: string): string {
  return path.replace(/\\/g, '/').split('/').pop() ?? path;
}

/** A markdown link to a saved file; `text` is already markdown. */
function fileLink(text: string, path: string): string {
  return `[${text}](${encodeLinkTarget(normalizeLinkPath(path))})`;
}

/**
 * A YAML double-quoted scalar, quotes included.
 *
 * Inside double quotes a backslash starts an escape sequence, so escaping
 * only the quote character left every other backslash to be read as one: a
 * subject naming a Windows path (`C:\Users\Name\report.docx`) produced
 * frontmatter that Obsidian could not parse at all, and the note arrived with
 * an empty or broken properties panel. A newline was the quieter version of
 * the same fault — legal YAML, but the subject came back folded onto one line.
 *
 * Double-quoted rather than single: it is the one YAML style that can carry
 * a line break, and the escapes below are only available here.
 */
function yamlString(input: string): string {
  const escaped = input
    // Backslash first, or it would escape the backslashes added below.
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')
    // Whatever else the wire carried: a raw control character is not legal
    // in a double-quoted scalar, so it goes in as its escape.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, (char) =>
      `\\x${char.charCodeAt(0).toString(16).padStart(2, '0')}`
    );
  return `"${escaped}"`;
}

function buildAttachmentSection(
  attachments: AttachmentMeta[],
  savedPaths: Record<number, string> | undefined
): string {
  const lines = ['## Email Attachments', ''];
  for (const att of attachments) {
    const text = escapeLinkText(att.fileName);
    const savedPath = savedPaths?.[att.id];
    // No saved file, no link. A link to a path that holds nothing is one
    // Obsidian answers by creating an empty note there when it is clicked,
    // which reads to the user as the attachment having gone missing inside
    // the vault rather than never arriving.
    lines.push(
      savedPath
        ? `- ${fileLink(text, savedPath)}`
        : `- ${escapePlainName(att.fileName)} (could not be downloaded)`
    );
  }
  return lines.join('\n');
}

/**
 * A markdown link target that Obsidian reads back as the path it was given.
 *
 * Obsidian percent-decodes a markdown link's target, and its own links are
 * written that way: `Scan%2027.11.pdf`, never a bare space. A bare space is
 * accepted by the Live Preview parser but not by Reading view's, so the same
 * link worked in one mode and was plain text in the other; a bare `%` was
 * decoded into a different name; and `#` or `^` split the path into a note
 * and a heading or block, so clicking it created a new, empty note named
 * after the part before it. Each of those is encoded, and so are brackets
 * and `|`, so the same target also serves the embeds a wikilink cannot hold
 * (see `embedLink`).
 */
function encodeLinkTarget(path: string): string {
  // encodeURIComponent leaves `(` and `)` alone, so those are done by hand.
  return path
    .replace(/[%\s#^<>[\]|]/g, (char) => encodeURIComponent(char))
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29');
}

/**
 * A file name written as plain text, not a link. Markdown punctuation in it is
 * escaped so the name reads as typed: a leading `#` would otherwise become a
 * tag, `*` or `_` emphasis, and `<b>` an HTML tag.
 */
function escapePlainName(text: string): string {
  return text.replace(/([\\`*_[\]<>#|~])/g, '\\$1');
}

/** The visible half of the link: `[` and `]` would end it early too. */
function escapeLinkText(text: string): string {
  return text.replace(/([[\]])/g, '\\$1');
}

/**
 * Characters a wikilink gives a meaning to, with no way to escape them: `#`
 * and `^` start a heading or block reference, `|` starts the display text,
 * and brackets end the link. Saved file names never contain them
 * (`sanitizeAttachmentName` in attachments.ts strips them), but the
 * attachment folder the user chose can.
 */
const WIKILINK_UNSAFE = /[#^[\]|]/;

/**
 * An embed of the saved file. The wikilink form is kept wherever it can
 * reach the file, so notes look as they always have; a path it cannot
 * reach falls back to a markdown embed with an encoded target.
 */
function embedLink(path: string): string {
  const target = normalizeLinkPath(path);
  return WIKILINK_UNSAFE.test(target)
    ? `![](${encodeLinkTarget(target)})`
    : `![[${target}]]`;
}

function normalizeLinkPath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\/+/, '');
}

function parseDataUri(
  raw: string
): { ok: true; mimeType: string | null; base64Data: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed.toLowerCase().startsWith('data:')) {
    return { ok: false, error: 'Inline data URI is malformed' };
  }

  const commaIndex = trimmed.indexOf(',');
  if (commaIndex === -1) {
    return { ok: false, error: 'Inline data URI is malformed' };
  }

  const header = trimmed.slice(5, commaIndex);
  const data = trimmed.slice(commaIndex + 1);

  const parts = header
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean);

  const hasBase64 = parts.some((part) => part.toLowerCase() === 'base64');
  if (!hasBase64) {
    return { ok: false, error: 'Inline data URI is not base64' };
  }

  const mimeType = parts.find(
    (part) => part.length && part.toLowerCase() !== 'base64' && !part.includes('=')
  );

  return { ok: true, mimeType: mimeType ?? null, base64Data: data };
}

function decodeBase64ToArrayBuffer(data: string): ArrayBuffer {
  const cleaned = data.replace(/\s+/g, '');
  if (!cleaned.length) {
    return new ArrayBuffer(0);
  }

  if (/[^A-Za-z0-9+/=]/.test(cleaned)) {
    throw new Error('Inline data URI is not valid base64');
  }

  const atobFn = typeof globalThis.atob === 'function' ? globalThis.atob : null;
  if (atobFn) {
    const binary = atobFn(cleaned);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes.buffer;
  }

  const bufferCtor = typeof globalThis.Buffer === 'function' ? globalThis.Buffer : null;
  if (!bufferCtor) {
    throw new Error('Base64 decoding is unavailable in this environment');
  }

  const buffer = bufferCtor.from(cleaned, 'base64');
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
}
