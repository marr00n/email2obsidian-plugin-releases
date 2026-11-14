import { describe, it, expect, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { cidKey, processInlinePlaceholders, renderEmailMarkdown } from '../src/helpers';
import type { AttachmentMeta, EmailDetail } from '../src/api';

const saver = vi.fn(async (opts: any) => {
  const existing = saver.calls?.map((c: any) => c[0]?.suggestedName) || [];
  let filename = opts.suggestedName;
  let suffix = 1;
  while (existing.includes(filename)) {
    filename = `${opts.suggestedName}-${suffix}`;
    suffix += 1;
  }
  saver.calls = saver.calls || [];
  saver.calls.push([opts]);
  return { filename, path: `Assets/${filename}` };
});

describe('processInlinePlaceholders', () => {
  const emailBase: EmailDetail = {
    id: 1,
    subject: 'Subj',
    createdAt: '2021-01-01',
    hashtags: [],
    vaultMarker: null,
    markdownBody: '',
    attachments: [],
  };

  it('parses valid data URIs with whitespace and replaces with embeds', async () => {
    const email = {
      ...emailBase,
      markdownBody: 'Hello!\n![ alt ](  data:image/png;base64,QUJD  )',
    };

    const result = await processInlinePlaceholders(email, saver as any);

    expect(result.errors).toHaveLength(0);
    expect(result.body).toContain('![[Assets/alt.png]]');
    expect(result.inlineEmbeds[0]).toBe('Assets/alt.png');
  });

  describe('folders with characters a wikilink cannot hold', () => {
    const inFolder = (folder: string) =>
      vi.fn(async (opts: any) => ({
        filename: opts.suggestedName,
        path: `${folder}/${opts.suggestedName}`,
      }));
    const email = {
      ...emailBase,
      markdownBody: '![pic](data:image/png;base64,QUJD)',
    };

    it.each(['Mail #2', 'Mail ^2', 'Mail [2', 'Mail 2]', 'A|B'])(
      'embeds the file in %s with an encoded markdown link',
      async (folder) => {
        const result = await processInlinePlaceholders(email, inFolder(folder) as any);

        expect(result.errors).toHaveLength(0);
        expect(result.body).not.toContain('![[');
        const match = result.body.match(/^!\[\]\(([^()\s]+)\)$/);
        expect(match).not.toBeNull();
        expect(match![1]).not.toMatch(/[#^[\]|]/);
        expect(decodeURIComponent(match![1])).toBe(`${folder}/pic.png`);
      }
    );

    it('keeps the wikilink form for an ordinary folder', async () => {
      const result = await processInlinePlaceholders(email, inFolder('Mail 2') as any);
      expect(result.body).toBe('![[Mail 2/pic.png]]');
    });
  });

  it('rejects non-base64 URIs and preserves placeholder', async () => {
    const email = {
      ...emailBase,
      markdownBody: 'Test ![](data:image/png,aaaa)',
    };

    const result = await processInlinePlaceholders(email, saver as any);
    expect(result.errors).toHaveLength(1);
    expect(result.body).toContain('![](data:image/png,aaaa)');
  });

  it('records decode failure and preserves placeholder', async () => {
    const email = {
      ...emailBase,
      markdownBody: 'Broken ![](data:image/png;base64,****)',
    };

    const result = await processInlinePlaceholders(email, saver as any);
    expect(result.errors).toHaveLength(1);
    expect(result.body).toContain('![](data:image/png;base64,****)');
  });
});

describe('renderEmailMarkdown', () => {
  const inlineData = 'iVBORw0KGgo='; // minimal valid base64
  const email: EmailDetail = {
    id: 10,
    subject: 'Hello',
    createdAt: '2021-01-01',
    hashtags: ['tag'],
    vaultMarker: null,
    markdownBody: `Body ![](data:image/png;base64,${inlineData})`,
    attachments: [
      {
        id: 1,
        fileName: 'a.txt',
        fileSize: 1,
        mimeType: 'text/plain',
        createdAt: '2021',
        isInline: false,
      } as AttachmentMeta,
      {
        id: 2,
        fileName: 'inline.png',
        fileSize: 1,
        mimeType: 'image/png',
        createdAt: '2021',
        isInline: true,
      } as AttachmentMeta,
    ],
  };

  it('builds markdown with inline embeds and attachment list', async () => {
    const savedPaths = { 1: 'Notes/saved-a.txt' } as Record<number, string>;
    const renderResult = await renderEmailMarkdown(
      email,
      {
        nonInlineAttachments: email.attachments.filter((att) => !att.isInline),
        savedPaths,
        inlineSaver: async (opts) => ({
          filename: opts.suggestedName,
          path: `Notes/${opts.suggestedName}`,
        }),
      }
    );

    expect(renderResult.markdown).toContain('## Email Attachments');
    expect(renderResult.markdown).toContain('[a.txt](Notes/saved-a.txt)');
    expect(renderResult.inlineEmbeds).toHaveProperty('0');
  });
});

describe('renderEmailMarkdown frontmatter', () => {
  const plain: EmailDetail = {
    id: 7,
    subject: 'Subj',
    createdAt: '2026-01-01T00:00:00',
    hashtags: [],
    vaultMarker: null,
    markdownBody: 'Body',
    attachments: [],
  };

  /**
   * Render, then read the frontmatter back the way Obsidian does. Asserting on
   * the string alone is what let a subject full of backslashes ship: the line
   * looked right and no parser ever saw it.
   */
  async function properties(
    overrides: Partial<EmailDetail>
  ): Promise<Record<string, unknown>> {
    const { markdown } = await renderEmailMarkdown(
      { ...plain, ...overrides },
      { nonInlineAttachments: [], savedPaths: {}, inlineSaver: async () => ({
        filename: 'x',
        path: 'Notes/x',
      }) }
    );
    const match = /^---\n([\s\S]*?)\n---\n/.exec(markdown);
    expect(match).not.toBeNull();
    return parseYaml((match as RegExpExecArray)[1]) as Record<string, unknown>;
  }

  it('keeps a subject holding backslashes readable, and unchanged', async () => {
    // A forwarded email naming a Windows path. Inside double quotes a
    // backslash starts an escape sequence, so unescaped this produced
    // frontmatter Obsidian could not parse at all.
    const subject = String.raw`C:\Users\Name\report.docx`;

    expect(await properties({ subject })).toMatchObject({ title: subject });
  });

  it('keeps a subject holding a quote, a newline and a tab intact', async () => {
    const subject = 'Re: "urgent"\nsecond line\tafter a tab';

    expect(await properties({ subject })).toMatchObject({ title: subject });
  });

  it('keeps a Vault Marker holding a backslash intact', async () => {
    const props = await properties({ vaultMarker: String.raw`Work\Archive` });

    expect(props.email2obsidianVault).toBe(String.raw`Work\Archive`);
  });

  it('keeps a tag holding a comma or brackets as one tag', async () => {
    // Bare in a flow sequence, `a,b` became two tags and `[x]` a nested list.
    const props = await properties({ hashtags: ['a,b', '[x]', 'plain'] });

    expect(props.tags).toEqual(['a,b', '[x]', 'plain', 'email2obsidian']);
  });

  it('still writes an ordinary subject and tag list plainly', async () => {
    const props = await properties({ subject: 'Hello', hashtags: ['todo'] });

    expect(props).toEqual({
      title: 'Hello',
      created: '2026-01-01T00:00:00',
      tags: ['todo', 'email2obsidian'],
      email2obsidianID: 7,
      email2obsidianVault: '',
    });
  });
  describe('Original Sender and sent date', () => {
    it('writes from and sent when both are known', async () => {
      const props = await properties({
        originalSender: 'Jane Doe <jane@example.com>',
        sentAt: '2026-11-13T09:15:00',
      });

      expect(props).toMatchObject({
        from: 'Jane Doe <jane@example.com>',
        sent: '2026-11-13T09:15:00',
      });
    });

    it('writes the sent date unquoted, as Obsidian expects a date-time', async () => {
      const { markdown } = await renderEmailMarkdown(
        { ...plain, sentAt: '2026-11-13T09:15:00' },
        { nonInlineAttachments: [], savedPaths: {}, inlineSaver: async () => ({ filename: 'x', path: 'Notes/x' }) }
      );

      expect(markdown.split('\n')).toContain('sent: 2026-11-13T09:15:00');
    });

    it('omits both properties when neither is known', async () => {
      const props = await properties({});

      expect(props).not.toHaveProperty('from');
      expect(props).not.toHaveProperty('sent');
    });

    it('omits only the one that is missing', async () => {
      expect(await properties({ originalSender: 'jane@example.com' })).not.toHaveProperty('sent');
      expect(await properties({ sentAt: '2026-11-13T09:15:00' })).not.toHaveProperty('from');
    });

    it.each([
      ['quotes and a colon', 'Jane "JD" Doe: CEO <jane@example.com>'],
      ['a newline and a frontmatter fence', 'Jane\n---\ntitle: hijacked'],
      ['a fence on its own', '---'],
      ['a hash and flow characters', '#boss [x], {y} & *z <a@b.c>'],
      ['a backslash, tab and carriage return', 'Doe\\Jane\t\r<j@x.y>'],
      ['a leading quote and trailing colon', "'O'Brien:"],
    ])('keeps a sender holding %s as one intact string', async (_label, originalSender) => {
      const props = await properties({ originalSender });

      expect(props.from).toBe(originalSender);
      // Nothing it carried escaped into a property of its own.
      expect(props.title).toBe('Subj');
      expect(Object.keys(props)).toEqual([
        'title',
        'created',
        'tags',
        'email2obsidianID',
        'email2obsidianVault',
        'from',
      ]);
    });
  });
});

describe('renderEmailMarkdown attachment links', () => {
  const withAttachment = (fileName: string) => ({
    id: 11,
    subject: 'Hello',
    createdAt: '2026-01-01T00:00:00',
    hashtags: [],
    vaultMarker: null,
    markdownBody: 'Body',
    attachments: [
      {
        id: 1,
        fileName,
        fileSize: 1,
        mimeType: 'application/pdf',
        createdAt: '2026-01-01T00:00:00',
        isInline: false,
      } as AttachmentMeta,
    ],
  });

  async function render(fileName: string, savedPath?: string): Promise<string> {
    const email = withAttachment(fileName);
    const { markdown } = await renderEmailMarkdown(email as EmailDetail, {
      nonInlineAttachments: email.attachments,
      savedPaths: savedPath ? { 1: savedPath } : {},
      inlineSaver: async () => ({ filename: 'x', path: 'Notes/x' }),
    });
    return markdown;
  }

  /** The attachment's line in the Email Attachments section. */
  async function attachmentLine(fileName: string, savedPath?: string): Promise<string> {
    const markdown = await render(fileName, savedPath);
    return markdown.split('\n').find((row) => row.startsWith('- ')) ?? '';
  }

  /**
   * What a markdown reader takes the link target to be: everything up to the
   * `)` that closes the one that opened it, counting nested pairs the way
   * CommonMark does. An unmatched `)` inside the target ends the link early,
   * which is exactly the defect these tests are about.
   */
  function linkTarget(line: string): string | null {
    const open = line.indexOf('](');
    if (open === -1) return null;
    let depth = 1;
    let target = '';
    for (const char of line.slice(open + 2)) {
      if (char === '(') depth += 1;
      else if (char === ')' && --depth === 0) return target;
      target += char;
    }
    return null;
  }

  /** The target as Obsidian reads it back: percent-decoded. */
  const decoded = (line: string) => decodeURIComponent(linkTarget(line) ?? '');

  it('leaves an ordinary name exactly as it was', async () => {
    expect(await attachmentLine('report.pdf', 'Notes/report.pdf')).toBe(
      '- [report.pdf](Notes/report.pdf)'
    );
  });

  it('encodes spaces, which Reading view will not take bare in a link', async () => {
    const line = await attachmentLine('Scan 27.11.pdf', 'Attachments/Scan 27.11.pdf');

    expect(line).toBe('- [Scan 27.11.pdf](Attachments/Scan%2027.11.pdf)');
    expect(decoded(line)).toBe('Attachments/Scan 27.11.pdf');
  });

  it('keeps umlauts readable, as Obsidian does', async () => {
    const line = await attachmentLine('Bestätigung.pdf', 'Attachments/Bestätigung.pdf');

    expect(linkTarget(line)).toBe('Attachments/Bestätigung.pdf');
  });

  it('encodes a percent sign, so decoding gives the real name back', async () => {
    const line = await attachmentLine('100% Rabatt.pdf', 'Attachments/100% Rabatt.pdf');

    expect(decoded(line)).toBe('Attachments/100% Rabatt.pdf');
  });

  it('encodes # and ^, which would split the path into a note and a heading', async () => {
    const line = await attachmentLine('a#b^c.pdf', 'Attachments/a#b^c.pdf');

    expect(linkTarget(line)).toBe('Attachments/a%23b%5Ec.pdf');
    expect(decoded(line)).toBe('Attachments/a#b^c.pdf');
  });

  it('encodes brackets, balanced or not, so none can end the link early', async () => {
    const balanced = await attachmentLine('Invoice (final).pdf', 'Notes/Invoice (final).pdf');
    const unmatched = await attachmentLine('report).pdf', 'Assets/odd)folder/report).pdf');

    expect(decoded(balanced)).toBe('Notes/Invoice (final).pdf');
    expect(decoded(unmatched)).toBe('Assets/odd)folder/report).pdf');
  });

  it('writes no link for a file that was not saved, so a click cannot create an empty note', async () => {
    const line = await attachmentLine('report.pdf');

    expect(line).toBe('- report.pdf (could not be downloaded)');
  });

  it('escapes markdown in the name of a file that was not saved', async () => {
    const line = await attachmentLine('#Rechnung *neu*.pdf');

    // Bare, the leading `#` became a tag and the stars emphasis.
    expect(line).toBe('- \\#Rechnung \\*neu\\*.pdf (could not be downloaded)');
  });

  it('escapes square brackets in the visible half of the link', async () => {
    const line = await attachmentLine('[draft] report.pdf', 'Notes/draft report.pdf');

    expect(line.startsWith('- [\\[draft\\] report.pdf]')).toBe(true);
  });
});

describe('cidKey', () => {
  it('matches a cid: URL to its Content-ID however each is written', () => {
    const key = cidKey('<Part1.ABC@Mail.Example>');

    expect(cidKey('cid:part1.abc@mail.example')).toBe(key);
    expect(cidKey('CID:Part1.ABC%40Mail.Example')).toBe(key);
    expect(cidKey('Part1.ABC@Mail.Example')).toBe(key);
  });

  it('survives a stray percent sign', () => {
    expect(cidKey('cid:50%off@x')).toBe('50%off@x');
  });
});

describe('renderEmailMarkdown cid: references', () => {
  const pdf = {
    id: 5,
    fileName: 'a.pdf',
    fileSize: 1,
    mimeType: 'application/pdf',
    createdAt: '2026-01-01T00:00:00',
    isInline: true,
    contentId: 'doc@x',
  } as AttachmentMeta;

  async function body(markdownBody: string, savedPaths: Record<number, string>) {
    const { markdown } = await renderEmailMarkdown(
      {
        id: 1,
        subject: 'S',
        createdAt: '2026-01-01T00:00:00',
        hashtags: [],
        vaultMarker: null,
        markdownBody,
        attachments: [pdf],
      } as EmailDetail,
      {
        nonInlineAttachments: [pdf],
        savedPaths,
        inlineSaver: async () => ({ filename: 'x', path: 'x' }),
      }
    );
    return markdown.split('## Email Attachments')[0];
  }

  it('embeds a matched cid: image reference, title and angle brackets included', async () => {
    const out = await body('![](<cid:doc@x> "Scan")', { 5: 'Files/a.pdf' });

    expect(out).toContain('![[Files/a.pdf]]');
  });

  it('labels a matched link with no text by the file name', async () => {
    const out = await body('[](cid:doc@x)', { 5: 'Files/a.pdf' });

    expect(out).toContain('[a.pdf](Files/a.pdf)');
  });

  it('keeps the text of a reference whose file was not saved', async () => {
    const out = await body('[Open it](cid:doc@x)', {});

    expect(out).toContain('Open it');
    expect(out).not.toContain('cid:');
  });

  it('leaves links that are not cid: alone', async () => {
    const out = await body('[site](https://example.com/cid:doc@x)', { 5: 'Files/a.pdf' });

    expect(out).toContain('[site](https://example.com/cid:doc@x)');
  });
});

describe('renderEmailMarkdown cid: references as turndown writes them', () => {
  const att = (id: number, contentId: string, mimeType: string) =>
    ({
      id,
      fileName: `f${id}`,
      fileSize: 1,
      mimeType,
      createdAt: '2026-01-01T00:00:00',
      isInline: true,
      contentId,
    }) as AttachmentMeta;

  async function render(markdownBody: string, atts: AttachmentMeta[], savedPaths: Record<number, string>) {
    const { markdown } = await renderEmailMarkdown(
      {
        id: 1,
        subject: 'S',
        createdAt: '2026-01-01T00:00:00',
        hashtags: [],
        vaultMarker: null,
        markdownBody,
        attachments: atts,
      } as EmailDetail,
      { nonInlineAttachments: atts, savedPaths, inlineSaver: async () => ({ filename: 'x', path: 'x' }) }
    );
    return markdown.split('## Email Attachments')[0];
  }

  const img = att(1, 'IMG-1@home', 'image/png');
  const pdf = att(2, 'PDF-1@home', 'application/pdf');

  it('rewrites a link wrapping an image, both halves', async () => {
    const out = await render('[![Rechnung.pdf](cid:IMG-1@home)](cid:PDF-1@home)', [img, pdf], {
      1: 'Att/img.png',
      2: 'Att/Rechnung.pdf',
    });

    expect(out).toContain('[![[Att/img.png]]](Att/Rechnung.pdf)');
    expect(out).not.toContain('cid:');
  });

  it('leaves no cid: link when neither half of a wrapped image matches', async () => {
    const out = await render('[![Logo](cid:nope1@x)](cid:nope2@x)', [img, pdf], {});

    expect(out).toContain('Logo');
    expect(out).not.toContain('cid:');
    expect(out).not.toContain('[](');
  });

  it('matches a title holding escaped quotes', async () => {
    const out = await render('![a](cid:IMG-1@home "Scan \\"one\\"")', [img], { 1: 'Att/img.png' });

    expect(out).toContain('![[Att/img.png]]');
    expect(out).not.toContain('cid:');
  });

  it('matches a cid with an escaped bracket, and one in angle brackets with a space', async () => {
    const odd = att(3, 'a)b@x', 'image/png');
    const spaced = att(4, 'a b@x', 'image/png');

    const out = await render('![](cid:a\\)b@x) ![](<cid:a b@x>)', [odd, spaced], {
      3: 'Att/odd.png',
      4: 'Att/spaced.png',
    });

    expect(out).toContain('![[Att/odd.png]] ![[Att/spaced.png]]');
  });

  it('names a matched link by its file when the image inside it came to nothing', async () => {
    const out = await render('[![](cid:nope@x)](cid:PDF-1@home)', [img, pdf], { 2: 'Att/Rechnung.pdf' });

    expect(out).toContain('[Rechnung.pdf](Att/Rechnung.pdf)');
  });

  it('stays fast on long bodies full of brackets that are not references', async () => {
    const bodies = [
      '![' .repeat(500_000) + ' cid:x',
      ('[' + 'word ![ '.repeat(6)).repeat(20_000) + ' cid:x',
      '[x](cid:' + 'a'.repeat(1_000_000),
      ']('.repeat(200_000) + 'cid:x)',
    ];
    for (const markdownBody of bodies) {
      const started = Date.now();
      await render(markdownBody, [img], { 1: 'Att/img.png' });
      expect(Date.now() - started).toBeLessThan(2000);
    }
  });
});

