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
    // ADR-0004: the Original Sender and when they sent it. Unlike the Vault
    // Marker these are omitted when unknown — an empty date property would
    // read as a broken date, and an older service simply does not send them.
    // The sender is untrusted text, so it is always quoted.
    ...(email.originalSender ? [`from: ${yamlString(email.originalSender)}`] : []),
    ...(email.sentAt ? [`sent: ${email.sentAt}`] : []),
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

/** Where each `cid:` reference sits in the email text. */
interface CidReference {
  /** Index of the `!` or `[` that opens it. */
  start: number;
  /** Index just past the closing `)`. */
  end: number;
  isEmbed: boolean;
  /** The alt or link text, still markdown. */
  label: string;
  /** The `cid:` target as written, scheme included. */
  cid: string;
}

/** Longest link text, target or title read, so a reference costs bounded work. */
const MAX_REFERENCE_PART = 2000;

/**
 * Where a `cid:` target can start: `](cid:` or `](<cid:`. Searched for
 * directly, so the scan is linear in the body; each candidate is then read
 * forwards for its target and backwards for its text.
 */
const CID_TARGET_START = /\]\(\s*<?cid:/gi;

/**
 * The target and optional title after `](`, as turndown writes them: bare
 * with any `)` or `\` backslash-escaped, or in angle brackets, where it may
 * hold spaces. Sticky, and bounded, so it reads only from where it is put.
 */
const CID_TARGET_TAIL = new RegExp(
  String.raw`\s*(?:<(cid:[^>\n]{1,${MAX_REFERENCE_PART}})>|(cid:(?:\\.|[^\s)\\]){1,${MAX_REFERENCE_PART}}))` +
    String.raw`(?:\s+(?:"(?:\\.|[^"\\\n]){0,${MAX_REFERENCE_PART}}"|'(?:\\.|[^'\\\n]){0,${MAX_REFERENCE_PART}}'))?\s*\)`,
  'iy'
);

/** Is the character at `index` escaped by an odd run of backslashes before it? */
function isEscaped(text: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i -= 1) slashes += 1;
  return slashes % 2 === 1;
}

/**
 * Every `cid:` image or link in the email text: `![alt](cid:…)` or
 * `[text](cid:…)`, as the service's HTML-to-markdown conversion writes them.
 *
 * Not one regular expression: link text can hold brackets and a whole image
 * (`[![…](cid:…)](cid:…)`), and a pattern loose enough for that backtracked
 * for minutes on a long plain-text body full of `[`. Instead each `](cid:` is
 * found directly and its opening `[` by walking back over balanced brackets.
 */
function findCidReferences(body: string): CidReference[] {
  const references: CidReference[] = [];
  const candidates: RegExpMatchArray[] = Array.from(body.matchAll(CID_TARGET_START));
  for (const candidate of candidates) {
    const close: number = candidate.index ?? 0;
    if (isEscaped(body, close)) continue;

    CID_TARGET_TAIL.lastIndex = close + 2;
    const tail = CID_TARGET_TAIL.exec(body);
    if (!tail) continue;

    // Back from the `]` to the `[` that opens it, over balanced pairs.
    let depth = 0;
    let open = -1;
    for (let i = close; i >= 0 && close - i <= MAX_REFERENCE_PART; i -= 1) {
      const char = body[i];
      if ((char !== '[' && char !== ']') || isEscaped(body, i)) continue;
      depth += char === ']' ? 1 : -1;
      if (depth === 0) {
        open = i;
        break;
      }
    }
    if (open === -1) continue;

    const isEmbed = open > 0 && body[open - 1] === '!' && !isEscaped(body, open - 1);
    references.push({
      start: isEmbed ? open - 1 : open,
      end: CID_TARGET_TAIL.lastIndex,
      isEmbed,
      label: body.slice(open + 1, close),
      cid: tail[1] ?? tail[2] ?? '',
    });
  }
  return references;
}

/**
 * The Content-IDs the email text refers to, as `cidKey` keys. Read by the
 * same scanner `rewriteCidReferences` uses, so the two cannot disagree about
 * what counts as a reference.
 */
export function referencedCids(body: string): Set<string> {
  if (!/cid:/i.test(body)) return new Set();
  return new Set(findCidReferences(body).map((ref) => cidKey(ref.cid)));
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
 * Innermost references are rewritten first, so a link wrapping an image
 * sees the image's result as its text: an image that came to nothing leaves
 * the link empty, and the link then takes the file's name.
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

  const rewrite = (ref: CidReference, label: string): string => {
    const path = pathByCid.get(cidKey(ref.cid));
    if (!path) return label;
    if (ref.isEmbed) return embedLink(path);
    return fileLink(label.trim().length ? label : escapeLinkText(fileNameOf(path)), path);
  };

  // References nest (an image inside a link) but never overlap otherwise.
  // Sorted by start, outermost first, a stack gives each its children in one
  // pass; the output is then built outermost-down, each label from its
  // children's results, so innermost references are rewritten first.
  type Node = CidReference & { children: Node[] };
  const roots: Node[] = [];
  const stack: Node[] = [];
  const sorted = findCidReferences(body).sort((a, b) => a.start - b.start || b.end - a.end);
  for (const ref of sorted) {
    const node: Node = { ...ref, children: [] };
    while (stack.length && stack[stack.length - 1].end <= node.start) stack.pop();
    const parent = stack[stack.length - 1];
    if (parent && node.end > parent.end) continue; // overlaps without nesting: leave it
    (parent ? parent.children : roots).push(node);
    stack.push(node);
  }

  const render = (from: number, to: number, nodes: Node[]): string => {
    let out = '';
    let cursor = from;
    for (const node of nodes) {
      out += body.slice(cursor, node.start);
      const labelStart = node.start + (node.isEmbed ? 2 : 1);
      out += rewrite(node, render(labelStart, labelStart + node.label.length, node.children));
      cursor = node.end;
    }
    return out + body.slice(cursor, to);
  };
  return render(0, body.length, roots);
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
