import { describe, it, expect } from 'vitest';

import { App, Plugin, TFile, Vault } from 'obsidian';
import { writeEmailNote, type WriteEmailNoteContext } from '../src/write-email-note';
import { openNoteNames } from '../src/note-namer';
import { silentSyncReport } from '../src/sync-report';
import { ApiError, type AttachmentMeta, type EmailDetail } from '../src/api';

const NOTE_FOLDER = 'Notes';

function toArrayBuffer(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer;
}

function attachment(overrides: Partial<AttachmentMeta> & { id: number }): AttachmentMeta {
  return {
    fileName: `file-${overrides.id}.txt`,
    fileSize: 1,
    mimeType: 'text/plain',
    createdAt: '2026-01-01T00:00:00',
    isInline: false,
    contentId: null,
    ...overrides,
  };
}

function email(overrides: Partial<EmailDetail> = {}): EmailDetail {
  return {
    id: 1,
    subject: 'Hello',
    createdAt: '2026-01-01T00:00:00',
    hashtags: [],
    vaultMarker: null,
    markdownBody: 'Body',
    attachments: [],
    ...overrides,
  };
}

/**
 * A context wired the way runSync wires one: the real Note Namer over a real
 * folder, and the App's own FileManager, whose default resolver refuses to
 * resolve against a note that does not exist yet.
 */
async function makeContext(
  downloaded: Record<number, string> = {},
  downloadCalls: number[] = []
): Promise<{ ctx: WriteEmailNoteContext; vault: Vault }> {
  const vault = new Vault();
  await vault.createFolder(NOTE_FOLDER);
  const plugin = new Plugin(new App(vault));

  const ctx: WriteEmailNoteContext = {
    vault,
    fileManager: plugin.app.fileManager,
    namer: await openNoteNames(vault, NOTE_FOLDER),
    downloadAttachment: async (id, expectedFileName) => {
      downloadCalls.push(id);
      const body = downloaded[id];
      if (body === undefined) {
        throw new Error(`Attachment ${id} is unavailable`);
      }
      return {
        data: toArrayBuffer(body),
        mimeType: 'text/plain',
        fileName: expectedFileName ?? `attachment-${id}`,
      };
    },
    report: silentSyncReport(),
  };

  return { ctx, vault };
}

function noteText(vault: Vault, path: string): string {
  const file = vault.getAbstractFileByPath(path);
  expect(file).toBeInstanceOf(TFile);
  return (file as TFile).text ?? '';
}

describe('writeEmailNote', () => {
  it('writes one note plus its files: attachment saved, inline image embedded', async () => {
    const { ctx, vault } = await makeContext({ 10: 'doc contents' });

    const result = await writeEmailNote(
      ctx,
      email({
        markdownBody: 'Body ![](data:text/plain;base64,QQ==)',
        attachments: [attachment({ id: 10, fileName: 'doc.txt' })],
      })
    );

    expect(result.notePath).toBe('Notes/Hello.md');
    expect(result.attachmentErrors).toEqual([]);

    expect(vault.getAbstractFileByPath('Notes/doc.txt')).toBeTruthy();
    expect(vault.getAbstractFileByPath('Notes/inline-1-0.txt')).toBeTruthy();

    const text = noteText(vault, result.notePath);
    expect(text).toContain('title: "Hello"');
    expect(text).toContain('email2obsidianID: 1');
    expect(text).toContain('![[Notes/inline-1-0.txt]]');
    expect(text).toContain('## Email Attachments');
    expect(text).toContain('- [doc.txt](Notes/doc.txt)');
  });

  it('strips a configured subject prefix from the filename, but not from the frontmatter title', async () => {
    const { ctx, vault } = await makeContext();
    const stripping: WriteEmailNoteContext = {
      ...ctx,
      subjectPrefixStrip: { value: 'RE:, FWD:' },
    };

    const result = await writeEmailNote(stripping, email({ subject: 'RE: Hello' }));

    expect(result.notePath).toBe('Notes/Hello.md');
    expect(noteText(vault, result.notePath)).toContain('title: "RE: Hello"');
  });

  it('strips a configured subject prefix using a regex when enabled', async () => {
    const { ctx, vault } = await makeContext();
    const stripping: WriteEmailNoteContext = {
      ...ctx,
      subjectPrefixStrip: { value: '(re|fwd)[:-]', useRegex: true },
    };

    const result = await writeEmailNote(stripping, email({ subject: 'Fwd- Hello' }));

    expect(result.notePath).toBe('Notes/Hello.md');
    expect(noteText(vault, result.notePath)).toContain('title: "Fwd- Hello"');
  });

  it('creates the note before saving files, so attachment locations resolve (regression, d2961b6)', async () => {
    // The FileManager fake refuses to resolve an attachment path against a
    // source note that is not in the vault, exactly as Obsidian cannot resolve
    // "same folder as the current file" without that file. Save the files
    // before the empty note is written and every save below fails.
    const { ctx, vault } = await makeContext({ 10: 'doc contents' });

    const result = await writeEmailNote(
      ctx,
      email({
        markdownBody: 'Body ![](data:text/plain;base64,QQ==)',
        attachments: [attachment({ id: 10, fileName: 'doc.txt' })],
      })
    );

    expect(result.attachmentErrors).toEqual([]);
    // Both save paths — downloaded attachment and inline data URI — resolved
    // relative to the note's folder rather than failing or landing at the root.
    expect(vault.getAbstractFileByPath('Notes/doc.txt')).toBeTruthy();
    expect(vault.getAbstractFileByPath('Notes/inline-1-0.txt')).toBeTruthy();
    expect(vault.getAbstractFileByPath('doc.txt')).toBeNull();
  });

  it('stamps the Vault Marker into frontmatter when the email carries one', async () => {
    const { ctx, vault } = await makeContext();

    const result = await writeEmailNote(ctx, email({ vaultMarker: 'Work' }));

    expect(noteText(vault, result.notePath)).toContain('email2obsidianVault: "Work"');
  });

  it('stamps an empty Vault Marker for an Unmarked Email rather than omitting the key', async () => {
    const { ctx, vault } = await makeContext();

    const result = await writeEmailNote(ctx, email({ vaultMarker: null }));

    // ADR-0003: the key is present on every note so a Bases or Dataview query
    // over it never needs a null branch.
    const text = noteText(vault, result.notePath);
    expect(text).toBe(
      [
        '---',
        'title: "Hello"',
        'created: 2026-01-01T00:00:00',
        'tags: ["email2obsidian"]',
        'email2obsidianID: 1',
        'email2obsidianVault: ""',
        '---',
        '',
        'Body',
      ].join('\n')
    );
  });

  it('surfaces attachment failures instead of throwing, and still writes the note', async () => {
    // Attachment 10 downloads; 11 has no body, so its download throws.
    const { ctx, vault } = await makeContext({ 10: 'fine' });

    const result = await writeEmailNote(
      ctx,
      email({
        // A malformed data URI fails on the inline side too.
        markdownBody: 'Body ![](data:image/png;base64,****)',
        attachments: [
          attachment({ id: 10, fileName: 'ok.txt' }),
          attachment({ id: 11, fileName: 'gone.txt' }),
        ],
      })
    );

    expect(result.attachmentErrors).toHaveLength(2);
    expect(result.attachmentErrors.map((err) => err.message)).toEqual([
      'Attachment 11 is unavailable',
      'Inline data URI is not valid base64',
    ]);

    const text = noteText(vault, result.notePath);
    expect(vault.getAbstractFileByPath('Notes/ok.txt')).toBeTruthy();
    // The failed download is named without a link: a link to a file that
    // does not exist makes Obsidian create an empty note when clicked. The
    // failed inline placeholder is left in the body as it arrived.
    expect(text).toContain('- gone.txt (could not be downloaded)');
    expect(text).not.toContain('](Notes/gone.txt)');
    expect(text).toContain('![](data:image/png;base64,****)');
  });

  it('partitions inline from non-inline once: neither side crosses over', async () => {
    const downloadCalls: number[] = [];
    const { ctx, vault } = await makeContext({ 10: 'doc', 11: 'never' }, downloadCalls);

    const result = await writeEmailNote(
      ctx,
      email({
        markdownBody: 'Body ![](data:text/plain;base64,QQ==)',
        attachments: [
          attachment({ id: 10, fileName: 'doc.txt' }),
          attachment({ id: 11, fileName: 'inline.png', mimeType: 'image/png', isInline: true }),
        ],
      })
    );

    // The inline attachment is never downloaded and never listed...
    expect(downloadCalls).toEqual([10]);
    const text = noteText(vault, result.notePath);
    expect(text).not.toContain('inline.png');
    // ...and the non-inline one is listed, not embedded.
    expect(text).toContain('- [doc.txt](Notes/doc.txt)');
    expect(text).not.toContain('![[Notes/doc.txt]]');
  });

  // Apple Mail and Outlook mark PDFs as inline. The body never embeds a PDF,
  // so skipping it as "already in the body" lost the file without a word.
  it('downloads an inline attachment that is not an image', async () => {
    const downloadCalls: number[] = [];
    const { ctx, vault } = await makeContext({ 20: 'pdf' }, downloadCalls);

    const result = await writeEmailNote(
      ctx,
      email({
        markdownBody: 'Body ![](data:image/png;base64,QQ==)',
        attachments: [
          attachment({ id: 20, fileName: 'brief.pdf', mimeType: 'application/pdf', isInline: true }),
        ],
      })
    );

    expect(downloadCalls).toEqual([20]);
    expect(vault.getAbstractFileByPath('Notes/brief.pdf')).toBeTruthy();
    expect(noteText(vault, result.notePath)).toContain('- [brief.pdf](Notes/brief.pdf)');
  });

  it('downloads an inline image when the body embeds nothing', async () => {
    const downloadCalls: number[] = [];
    const { ctx, vault } = await makeContext({ 21: 'png' }, downloadCalls);

    const result = await writeEmailNote(
      ctx,
      email({
        markdownBody: 'Body with no embedded images',
        attachments: [
          attachment({ id: 21, fileName: 'photo.png', mimeType: 'image/png', isInline: true }),
        ],
      })
    );

    expect(downloadCalls).toEqual([21]);
    expect(noteText(vault, result.notePath)).toContain('- [photo.png](Notes/photo.png)');
  });
});

describe('writeEmailNote and files it did not write', () => {
  /**
   * The Note Namer scans the folder once, when it is opened. Creating a file
   * after that is the gap this guards: Obsidian Sync landing a note from
   * another device, another plugin, the user typing.
   */
  async function contextWithLateFile(
    path: string,
    contents: string
  ): Promise<{ ctx: WriteEmailNoteContext; vault: Vault }> {
    const made = await makeContext();
    await made.vault.create(path, contents);
    return made;
  }

  it('takes the next name rather than replacing a note it did not write', async () => {
    const { ctx, vault } = await contextWithLateFile(
      'Notes/Hello.md',
      '# My own note\n\nWork I would rather keep.'
    );

    const result = await writeEmailNote(ctx, email());

    expect(result.notePath).toBe('Notes/Hello-1.md');
    expect(noteText(vault, 'Notes/Hello.md')).toBe(
      '# My own note\n\nWork I would rather keep.'
    );
    expect(noteText(vault, 'Notes/Hello-1.md')).toContain('email2obsidianID: 1');
  });

  it('keeps stepping past several foreign files', async () => {
    const { ctx, vault } = await contextWithLateFile('Notes/Hello.md', 'Mine');
    await vault.create('Notes/Hello-1.md', 'Also mine');

    const result = await writeEmailNote(ctx, email());

    expect(result.notePath).toBe('Notes/Hello-2.md');
    expect(noteText(vault, 'Notes/Hello.md')).toBe('Mine');
    expect(noteText(vault, 'Notes/Hello-1.md')).toBe('Also mine');
  });

  it('does rewrite a note this plugin wrote, so a re-fetch does not pile up copies', async () => {
    const { ctx, vault } = await contextWithLateFile(
      'Notes/Hello.md',
      ['---', 'title: "Hello"', 'email2obsidianID: 1', '---', '', 'Older body'].join('\n')
    );

    const result = await writeEmailNote(ctx, email({ markdownBody: 'Newer body' }));

    expect(result.notePath).toBe('Notes/Hello.md');
    expect(noteText(vault, 'Notes/Hello.md')).toContain('Newer body');
  });

  it('takes the next name rather than replacing the note of a different email', async () => {
    // Id 12, so a match on the leading digit alone would also be caught.
    const other = ['---', 'title: "Hello"', 'email2obsidianID: 12', '---', '', 'Another email'].join('\n');
    const { ctx, vault } = await contextWithLateFile('Notes/Hello.md', other);

    const result = await writeEmailNote(ctx, email());

    expect(result.notePath).toBe('Notes/Hello-1.md');
    expect(noteText(vault, 'Notes/Hello.md')).toBe(other);
  });

  it('still knows its own note after Obsidian has quoted the id', async () => {
    const { ctx, vault } = await contextWithLateFile(
      'Notes/Hello.md',
      '---\r\nemail2obsidianID: "1"\r\n---\r\nOlder body'
    );

    const result = await writeEmailNote(ctx, email({ markdownBody: 'Newer body' }));

    expect(result.notePath).toBe('Notes/Hello.md');
    expect(noteText(vault, 'Notes/Hello.md')).toContain('Newer body');
  });

  it('leaves its own existing note as it was when the save fails part way', async () => {
    const own = ['---', 'email2obsidianID: 1', '---', '', 'Older body'].join('\n');
    const { ctx, vault } = await contextWithLateFile('Notes/Hello.md', own);

    await expect(
      writeEmailNote(
        {
          ...ctx,
          sleep: async () => {},
          downloadAttachment: async () => {
            throw new ApiError('rate-limited', 'Slow down', 429);
          },
        },
        email({ attachments: [attachment({ id: 10 })] })
      )
    ).rejects.toThrow('Slow down');

    expect(noteText(vault, 'Notes/Hello.md')).toBe(own);
  });

  /** A context whose attachment download puts `contents` into the claimed note. */
  async function contextFilledDuringDownload(path: string, contents: string) {
    const { ctx, vault } = await makeContext({ 10: 'doc' });
    const download = ctx.downloadAttachment;
    const filling: WriteEmailNoteContext = {
      ...ctx,
      downloadAttachment: async (id, name) => {
        await vault.process(vault.getAbstractFileByPath(path) as TFile, () => contents);
        return download(id, name);
      },
    };
    return { ctx: filling, vault };
  }

  it("leaves a different email's note that lands while attachments download", async () => {
    const other = ['---', 'email2obsidianID: 2', '---', '', 'Another email'].join('\n');
    const { ctx, vault } = await contextFilledDuringDownload('Notes/Hello.md', other);

    const result = await writeEmailNote(ctx, email({ attachments: [attachment({ id: 10 })] }));

    expect(result.notePath).toBe('Notes/Hello-1.md');
    expect(noteText(vault, 'Notes/Hello.md')).toBe(other);
    expect(noteText(vault, 'Notes/Hello-1.md')).toContain('Notes/file-10.txt');
  });

  it('still fills its note when a template plugin wrote into the empty one', async () => {
    const { ctx, vault } = await contextFilledDuringDownload('Notes/Hello.md', '# My template');

    const result = await writeEmailNote(ctx, email({ attachments: [attachment({ id: 10 })] }));

    expect(result.notePath).toBe('Notes/Hello.md');
    expect(noteText(vault, 'Notes/Hello.md')).toContain('email2obsidianID: 1');
  });

  it('claims an empty file, which is all an interrupted run of its own leaves', async () => {
    // Phase one writes the note empty and phase two fills it. A crash between
    // the two leaves nothing to lose, so the name stays usable.
    const { ctx, vault } = await contextWithLateFile('Notes/Hello.md', '');

    const result = await writeEmailNote(ctx, email());

    expect(result.notePath).toBe('Notes/Hello.md');
    expect(noteText(vault, 'Notes/Hello.md')).toContain('email2obsidianID: 1');
  });

  it('does not mistake a body mentioning the property for frontmatter', async () => {
    const { ctx, vault } = await contextWithLateFile(
      'Notes/Hello.md',
      'Notes on the plugin: it writes email2obsidianID: 42 into frontmatter.'
    );

    const result = await writeEmailNote(ctx, email());

    expect(result.notePath).toBe('Notes/Hello-1.md');
    expect(noteText(vault, 'Notes/Hello.md')).toContain('Notes on the plugin');
  });
});

describe('writeEmailNote when the fill-in step fails', () => {
  it('takes back the empty note it created, so no blank twin is left behind', async () => {
    const { ctx, vault } = await makeContext();
    const failing: WriteEmailNoteContext = {
      ...ctx,
      downloadAttachment: () => {
        throw new ApiError('rate-limited', 'slow down', 429);
      },
      sleep: async () => {},
    };

    await expect(
      writeEmailNote(failing, email({ attachments: [attachment({ id: 10 })] }))
    ).rejects.toMatchObject({ code: 'rate-limited' });

    // Left there, it would be a blank note in the inbox for ever, and the
    // next run would write this email beside it as `Hello-1.md`.
    expect(vault.getAbstractFileByPath('Notes/Hello.md')).toBeNull();
  });

  it('leaves a note alone if something else has written to it in the meantime', async () => {
    const { ctx, vault } = await makeContext();
    const failing: WriteEmailNoteContext = {
      ...ctx,
      downloadAttachment: async () => {
        const placeholder = vault.getAbstractFileByPath('Notes/Hello.md') as TFile;
        placeholder.text = 'Someone else got here first.';
        throw new ApiError('rate-limited', 'slow down', 429);
      },
      sleep: async () => {},
    };

    await expect(
      writeEmailNote(failing, email({ attachments: [attachment({ id: 10 })] }))
    ).rejects.toMatchObject({ code: 'rate-limited' });

    expect(noteText(vault, 'Notes/Hello.md')).toBe('Someone else got here first.');
  });
});

describe('writeEmailNote and cid: references from a forwarded email', () => {
  it('embeds a cid: image and links a cid: PDF to the files it saved', async () => {
    const { ctx, vault } = await makeContext({ 20: 'png bytes', 21: 'pdf bytes' });

    const result = await writeEmailNote(
      ctx,
      email({
        markdownBody: [
          'Begin forwarded message:',
          '![](cid:7F3A-B2@home)',
          '[Rechnung Nr 12.pdf](cid:PDF-1@home)',
        ].join('\n\n'),
        attachments: [
          attachment({
            id: 20,
            fileName: 'scan.png',
            mimeType: 'image/png',
            isInline: true,
            contentId: '7F3A-B2@home',
          }),
          attachment({
            id: 21,
            fileName: 'Rechnung Nr 12.pdf',
            mimeType: 'application/pdf',
            isInline: true,
            contentId: 'pdf-1@home',
          }),
        ],
      })
    );

    const text = noteText(vault, result.notePath);
    expect(text).toContain('![[Notes/scan.png]]');
    expect(text).toContain('[Rechnung Nr 12.pdf](Notes/Rechnung%20Nr%2012.pdf)');
    expect(text).not.toContain('cid:');
  });

  it('downloads a cid: image even when the body also carries data: images', async () => {
    const downloadCalls: number[] = [];
    const { ctx, vault } = await makeContext({ 30: 'png bytes' }, downloadCalls);

    const result = await writeEmailNote(
      ctx,
      email({
        markdownBody: 'Logo ![](data:text/plain;base64,QQ==)\n\n![](cid:photo@x)',
        attachments: [
          attachment({
            id: 30,
            fileName: 'photo.png',
            mimeType: 'image/png',
            isInline: true,
            contentId: 'photo@x',
          }),
        ],
      })
    );

    expect(downloadCalls).toEqual([30]);
    expect(noteText(vault, result.notePath)).toContain('![[Notes/photo.png]]');
  });

  it('keeps only the text of a cid: reference it could not match', async () => {
    // A service without Content-IDs: the file is still saved and listed, but
    // nothing can say which reference it is, so no dead link is written.
    const { ctx, vault } = await makeContext({ 40: 'pdf bytes' });

    const result = await writeEmailNote(
      ctx,
      email({
        markdownBody: 'See [Vertrag.pdf](cid:abc@x) and ![Logo](cid:def@x)',
        attachments: [
          attachment({ id: 40, fileName: 'Vertrag.pdf', mimeType: 'application/pdf' }),
        ],
      })
    );

    const text = noteText(vault, result.notePath);
    expect(text).toContain('See Vertrag.pdf and Logo');
    expect(text).not.toContain('cid:');
    expect(text).toContain('- [Vertrag.pdf](Notes/Vertrag.pdf)');
  });
});

describe('writeEmailNote and a forwarded image wrapped in a link', () => {
  it('downloads the image even beside data: images, and rewrites both halves', async () => {
    const downloadCalls: number[] = [];
    const { ctx, vault } = await makeContext({ 50: 'png', 51: 'pdf' }, downloadCalls);

    const result = await writeEmailNote(
      ctx,
      email({
        markdownBody: '![](data:text/plain;base64,QQ==)\n\n[![Scan](cid:img@x)](cid:doc@x)',
        attachments: [
          attachment({ id: 50, fileName: 'scan.png', mimeType: 'image/png', isInline: true, contentId: 'img@x' }),
          attachment({ id: 51, fileName: 'doc.pdf', mimeType: 'application/pdf', isInline: true, contentId: 'doc@x' }),
        ],
      })
    );

    expect(downloadCalls.sort()).toEqual([50, 51]);
    const text = noteText(vault, result.notePath);
    expect(text).toContain('[![[Notes/scan.png]]](Notes/doc.pdf)');
    expect(text).not.toContain('cid:');
  });
});

describe('writeEmailNote with "Give attachments their own folder" on', () => {
  async function folderContext(downloaded: Record<number, string> = {}) {
    const made = await makeContext(downloaded);
    const ctx: WriteEmailNoteContext = { ...made.ctx, useAttachmentFolders: true };
    return { ctx, vault: made.vault };
  }

  it('is off by default: an email with attachments lands flat, as before the feature', async () => {
    const { ctx, vault } = await makeContext({ 10: 'doc contents' });

    const result = await writeEmailNote(
      ctx,
      email({ attachments: [attachment({ id: 10, fileName: 'doc.txt' })] })
    );

    expect(result.notePath).toBe('Notes/Hello.md');
    expect(vault.getAbstractFileByPath('Notes/doc.txt')).toBeTruthy();
    expect(vault.getAbstractFileByPath('Notes/Hello')).toBeNull();
  });

  it('saves the note and both kinds of attachment together in a folder named after the note', async () => {
    const { ctx, vault } = await folderContext({ 10: 'doc contents' });

    const result = await writeEmailNote(
      ctx,
      email({
        markdownBody: 'Body ![](data:text/plain;base64,QQ==)',
        attachments: [attachment({ id: 10, fileName: 'doc.txt' })],
      })
    );

    expect(result.notePath).toBe('Notes/Hello/Hello.md');
    expect(result.attachmentErrors).toEqual([]);
    expect(vault.getAbstractFileByPath('Notes/Hello/doc.txt')).toBeTruthy();
    expect(vault.getAbstractFileByPath('Notes/Hello/inline-1-0.txt')).toBeTruthy();

    const text = noteText(vault, result.notePath);
    expect(text).toContain('email2obsidianID: 1');
    expect(text).toContain('![[Notes/Hello/inline-1-0.txt]]');
    expect(text).toContain('- [doc.txt](Notes/Hello/doc.txt)');
  });

  it('leaves a note without attachments at the top level', async () => {
    const { ctx, vault } = await folderContext();

    const result = await writeEmailNote(ctx, email());

    expect(result.notePath).toBe('Notes/Hello.md');
    expect(vault.getAbstractFileByPath('Notes/Hello')).toBeNull();
  });

  it('points cid: links from a forwarded email at the files in the per-email folder', async () => {
    const { ctx, vault } = await folderContext({ 20: 'png bytes', 21: 'pdf bytes' });

    const result = await writeEmailNote(
      ctx,
      email({
        markdownBody: '![](cid:img@x)\n\n[Rechnung Nr 12.pdf](cid:pdf@x)',
        attachments: [
          attachment({
            id: 20,
            fileName: 'scan.png',
            mimeType: 'image/png',
            isInline: true,
            contentId: 'img@x',
          }),
          attachment({
            id: 21,
            fileName: 'Rechnung Nr 12.pdf',
            mimeType: 'application/pdf',
            isInline: true,
            contentId: 'pdf@x',
          }),
        ],
      })
    );

    expect(result.notePath).toBe('Notes/Hello/Hello.md');
    expect(vault.getAbstractFileByPath('Notes/Hello/scan.png')).toBeTruthy();
    const text = noteText(vault, result.notePath);
    expect(text).toContain('![[Notes/Hello/scan.png]]');
    expect(text).toContain('[Rechnung Nr 12.pdf](Notes/Hello/Rechnung%20Nr%2012.pdf)');
    expect(text).not.toContain('cid:');
  });

  // As in the late-file tests above: a note that appears after the namer
  // scanned the folder, so only the claim step can find it.
  const OWN_NOTE = ['---', 'title: "Hello"', 'email2obsidianID: 1', '---', '', 'Older body'].join('\n');

  it('rewrites its own note found inside a per-email folder rather than writing a twin', async () => {
    const { ctx, vault } = await folderContext({ 10: 'doc' });
    await vault.createFolder('Notes/Hello');
    await vault.create('Notes/Hello/Hello.md', OWN_NOTE);

    const result = await writeEmailNote(
      ctx,
      email({ markdownBody: 'Newer body', attachments: [attachment({ id: 10, fileName: 'doc.txt' })] })
    );

    expect(result.notePath).toBe('Notes/Hello/Hello.md');
    expect(noteText(vault, 'Notes/Hello/Hello.md')).toContain('Newer body');
  });

  it('rewrites its own flat note where it is, rather than moving it into a folder', async () => {
    const { ctx, vault } = await folderContext({ 10: 'doc' });
    await vault.create('Notes/Hello.md', OWN_NOTE);

    const result = await writeEmailNote(
      ctx,
      email({ markdownBody: 'Newer body', attachments: [attachment({ id: 10, fileName: 'doc.txt' })] })
    );

    expect(result.notePath).toBe('Notes/Hello.md');
    expect(noteText(vault, 'Notes/Hello.md')).toContain('Newer body');
    expect(vault.getAbstractFileByPath('Notes/Hello/Hello.md')).toBeNull();
  });

  it('with the setting off, leaves its own note inside a folder alone and writes beside it', async () => {
    const { ctx, vault } = await makeContext();
    await vault.createFolder('Notes/Hello');
    await vault.create('Notes/Hello/Hello.md', OWN_NOTE);

    const result = await writeEmailNote(ctx, email({ markdownBody: 'Newer body' }));

    expect(result.notePath).toBe('Notes/Hello.md');
    expect(noteText(vault, 'Notes/Hello/Hello.md')).toBe(OWN_NOTE);
  });

  it("with the setting on, does not rewrite a different email's note in a same-named folder", async () => {
    const { ctx, vault } = await folderContext({ 10: 'doc' });
    await vault.createFolder('Notes/Hello');
    await vault.create('Notes/Hello/Hello.md', OWN_NOTE);

    const result = await writeEmailNote(
      ctx,
      email({ id: 2, attachments: [attachment({ id: 10, fileName: 'doc.txt' })] })
    );

    expect(result.notePath).toBe('Notes/Hello-1/Hello-1.md');
    expect(noteText(vault, 'Notes/Hello/Hello.md')).toBe(OWN_NOTE);
  });

  it("steps out of its folder when a different email's note lands there during the download", async () => {
    const other = ['---', 'email2obsidianID: 2', '---', '', 'Another email'].join('\n');
    const { ctx, vault } = await folderContext({ 10: 'doc' });
    const download = ctx.downloadAttachment;

    const result = await writeEmailNote(
      {
        ...ctx,
        downloadAttachment: async (id, name) => {
          await vault.process(vault.getAbstractFileByPath('Notes/Hello/Hello.md') as TFile, () => other);
          return download(id, name);
        },
      },
      email({ attachments: [attachment({ id: 10, fileName: 'doc.txt' })] })
    );

    expect(result.notePath).toBe('Notes/Hello-1.md');
    expect(noteText(vault, 'Notes/Hello/Hello.md')).toBe(other);
    // The file stays where it was saved, and the moved note still links to it.
    expect(vault.getAbstractFileByPath('Notes/Hello/doc.txt')).toBeTruthy();
    expect(noteText(vault, 'Notes/Hello-1.md')).toContain('Notes/Hello/doc.txt');
  });

  it('counts an existing per-email folder as taking its note name', async () => {
    const { ctx, vault } = await makeContext();
    await vault.createFolder('Notes/Invoice');
    await vault.create('Notes/Invoice/Invoice.md', OWN_NOTE);

    const result = await writeEmailNote(
      {
        ...ctx,
        useAttachmentFolders: true,
        namer: await openNoteNames(vault, NOTE_FOLDER, { perEmailFolders: true }),
      },
      email({ id: 2, subject: 'Invoice' })
    );

    expect(result.notePath).toBe('Notes/Invoice-1.md');
  });

  it("with the setting off, a user's folder note takes no name, as before the feature", async () => {
    const { ctx, vault } = await makeContext();
    await vault.createFolder('Notes/Projects');
    await vault.create('Notes/Projects/Projects.md', '# My folder note');

    const result = await writeEmailNote(
      { ...ctx, namer: await openNoteNames(vault, NOTE_FOLDER) },
      email({ subject: 'Projects' })
    );

    expect(result.notePath).toBe('Notes/Projects.md');
    expect(noteText(vault, 'Notes/Projects/Projects.md')).toBe('# My folder note');
  });

  it("treats a user's folder differing only in letter case as the same folder", async () => {
    const { ctx, vault } = await folderContext({ 10: 'doc' });
    await vault.createFolder('Notes/receipts');
    await vault.create('Notes/receipts/March.pdf', '');

    const result = await writeEmailNote(
      ctx,
      email({ subject: 'Receipts', attachments: [attachment({ id: 10, fileName: 'doc.txt' })] })
    );

    expect(result.notePath).toBe('Notes/Receipts-1/Receipts-1.md');
    expect(vault.getAbstractFileByPath('Notes/receipts/doc.txt')).toBeNull();
    expect(vault.getAbstractFileByPath('Notes/Receipts/doc.txt')).toBeNull();
  });

  it('keeps two attachments whose names differ only in letter case apart', async () => {
    const { ctx, vault } = await folderContext({ 10: 'first', 11: 'second' });

    const result = await writeEmailNote(
      ctx,
      email({
        attachments: [
          attachment({ id: 10, fileName: 'Scan.txt' }),
          attachment({ id: 11, fileName: 'scan.txt' }),
        ],
      })
    );

    expect(result.attachmentErrors).toEqual([]);
    const saved = ['Notes/Hello/Scan.txt', 'Notes/Hello/scan 1.txt', 'Notes/Hello/Scan 1.txt']
      .filter((path) => vault.getAbstractFileByPath(path));
    expect(saved).toHaveLength(2);
  });

  it('gives an email whose only images are data: URIs in the body its own folder', async () => {
    const { ctx, vault } = await folderContext();

    const result = await writeEmailNote(
      ctx,
      email({ markdownBody: 'Body ![](data:text/plain;base64,QQ==)' })
    );

    expect(result.notePath).toBe('Notes/Hello/Hello.md');
    expect(vault.getAbstractFileByPath('Notes/Hello/inline-1-0.txt')).toBeTruthy();
  });

  it("does not let the user's own subfolder take a note name", async () => {
    const { ctx, vault } = await makeContext();
    await vault.createFolder('Notes/Receipts');
    await vault.create('Notes/Receipts/March.pdf', '');

    const result = await writeEmailNote(
      { ...ctx, useAttachmentFolders: true, namer: await openNoteNames(vault, NOTE_FOLDER) },
      email({ subject: 'Receipts' })
    );

    expect(result.notePath).toBe('Notes/Receipts.md');
  });

  it("never moves an email's files into the user's own folder of the same name", async () => {
    const { ctx, vault } = await makeContext({ 10: 'doc' });
    await vault.createFolder('Notes/Receipts');
    await vault.create('Notes/Receipts/March.pdf', '');

    const result = await writeEmailNote(
      { ...ctx, useAttachmentFolders: true, namer: await openNoteNames(vault, NOTE_FOLDER) },
      email({ subject: 'Receipts', attachments: [attachment({ id: 10, fileName: 'doc.txt' })] })
    );

    expect(result.notePath).toBe('Notes/Receipts-1/Receipts-1.md');
    expect(vault.getAbstractFileByPath('Notes/Receipts/doc.txt')).toBeNull();
  });

  it('takes back the per-email folder it made when the fill-in step fails', async () => {
    const { ctx, vault } = await folderContext();
    const failing: WriteEmailNoteContext = {
      ...ctx,
      downloadAttachment: () => {
        throw new ApiError('rate-limited', 'slow down', 429);
      },
      sleep: async () => {},
    };

    await expect(
      writeEmailNote(failing, email({ attachments: [attachment({ id: 10 })] }))
    ).rejects.toMatchObject({ code: 'rate-limited' });

    expect(vault.getAbstractFileByPath('Notes/Hello/Hello.md')).toBeNull();
    expect(vault.getAbstractFileByPath('Notes/Hello')).toBeNull();
  });
});
