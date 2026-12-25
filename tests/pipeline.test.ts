import { describe, it, expect, vi } from 'vitest';

import { runSync, type PipelineSettings } from '../src/pipeline';
import { createE2oClient } from '../src/api';
import { createSyncReport, silentSyncReport } from '../src/sync-report';
import { DEFAULT_SUBJECT_PREFIXES } from '../src/subject-prefixes';
import { Vault, Plugin, App, TFile } from 'obsidian';
import { createFakeHttp, jsonResponse, binaryResponse, type FakeRoute } from './fake-http';

function bytes(values: number[]): ArrayBuffer {
  return new Uint8Array(values).buffer;
}

/**
 * The wire timestamp the pretend server stamps on everything. Recent on
 * purpose: the real service deletes an email after 72 hours, so nothing older
 * is ever in the stream, and the ledger's retention rules read this date.
 */
function recentWireTimestamp(): string {
  return new Date(Date.now() - 60 * 60 * 1000).toISOString().slice(0, 19);
}

const WIRE_NOW = recentWireTimestamp();

function noteText(vault: Vault, path: string): string {
  const file = vault.getAbstractFileByPath(path);
  expect(file).toBeInstanceOf(TFile);
  return (file as TFile).text ?? '';
}

function noteExists(vault: Vault, path: string): boolean {
  return vault.getAbstractFileByPath(path) !== null;
}

/* -------------------------------------------------------------------------
 * A pretend server for the multi-vault cases: pages of email, each carrying
 * the wire `vault` field, with every detail and attachment request recorded.
 * Declining an email is meant to cost nothing, and the only way to show that
 * is to watch what the run asked the service for.
 * ---------------------------------------------------------------------- */

interface WireEmail {
  id: number;
  subject: string;
  /** The wire field, as the service sends it: a Vault Marker or null. */
  vault?: string | null;
  attachment?: boolean;
}

interface FakeServer {
  http: ReturnType<typeof createFakeHttp>;
  /** The `cursor` parameter of each list request, in order. */
  listCursors: (string | null)[];
  /** Every email whose detail was fetched. */
  detailCalls: number[];
  /** Every attachment downloaded. */
  attachmentCalls: number[];
}

function fakeServer(pages: WireEmail[][]): FakeServer {
  const all = pages.flat();
  const listCursors: (string | null)[] = [];
  const detailCalls: number[] = [];
  const attachmentCalls: number[] = [];

  const attachmentsOf = (email: WireEmail) =>
    email.attachment
      ? [
          {
            id: email.id * 100,
            fileName: `doc-${email.id}.txt`,
            fileSize: 1,
            mimeType: 'text/plain',
            createdAt: WIRE_NOW,
            contentDisposition: 'attachment',
          },
        ]
      : [];

  const routes: FakeRoute[] = [
    {
      pattern: /^\/api\/emails$/,
      handler: (_request, url) => {
        const cursor = url.searchParams.get('cursor');
        listCursors.push(cursor);
        const index = cursor ? Number(cursor) : 0;
        const page = pages[index] ?? [];
        const hasMore = index + 1 < pages.length;
        return jsonResponse(200, {
          emails: page.map((email) => ({
            id: email.id,
            subject: email.subject,
            createdAt: WIRE_NOW,
            hashtags: [],
            vault: email.vault ?? null,
          })),
          hasMore,
          nextCursor: hasMore ? String(index + 1) : null,
        });
      },
    },
    {
      pattern: /^\/api\/emails\/\d+$/,
      handler: (_request, url) => {
        const id = Number(url.pathname.split('/').pop());
        detailCalls.push(id);
        const email = all.find((candidate) => candidate.id === id);
        if (!email) return jsonResponse(404, { status: 404, message: 'Not found' });
        return jsonResponse(200, {
          id: email.id,
          subject: email.subject,
          createdAt: WIRE_NOW,
          hashtags: [],
          vault: email.vault ?? null,
          markdownBody: `Body of ${email.subject}.`,
          attachments: attachmentsOf(email),
        });
      },
    },
    {
      pattern: /^\/api\/attachments\/\d+\/download$/,
      handler: (_request, url) => {
        attachmentCalls.push(Number(url.pathname.split('/')[3]));
        return binaryResponse(200, bytes([1]), { 'content-type': 'text/plain' });
      },
    },
  ];

  return { http: createFakeHttp(routes), listCursors, detailCalls, attachmentCalls };
}

function settings(overrides: Partial<PipelineSettings> = {}): PipelineSettings {
  return { apiKey: 'k', notesFolder: 'Notes', ...overrides };
}

/** The mixed stream every receive-policy case below is read against. */
function mixedStream(): WireEmail[] {
  return [
    { id: 4, subject: 'For work', vault: 'Work' },
    { id: 3, subject: 'For art', vault: 'Art' },
    { id: 2, subject: 'For second brain', vault: 'Second Brain' },
    { id: 1, subject: 'Unmarked one', vault: null },
  ];
}

describe('pipeline runSync', () => {
  it('combines attachment and inline saving with resolved paths, writing a frontmatter note and the fetch log', async () => {
    const vault = new Vault();
    const plugin = new Plugin(new App(vault));

    const http = createFakeHttp([
      {
        pattern: /^\/api\/emails$/,
        handler: () =>
          jsonResponse(200, {
            emails: [
              { id: 1, subject: 'Hi', createdAt: '2021-01-01 00:00:00', hashtags: [], vault: null },
            ],
            hasMore: false,
          }),
      },
      {
        pattern: /^\/api\/emails\/1$/,
        handler: () =>
          jsonResponse(200, {
            id: 1,
            subject: 'Hi',
            createdAt: '2021-01-01 00:00:00',
            hashtags: [],
            vault: null,
            markdownBody: 'Body ![](data:text/plain;base64,QQ==)',
            attachments: [
              {
                id: 10,
                fileName: 'doc.txt',
                fileSize: 1,
                mimeType: 'text/plain',
                createdAt: '2021-01-01 00:00:00',
                contentDisposition: 'attachment',
              },
              {
                id: 11,
                fileName: 'inline.png',
                fileSize: 1,
                mimeType: 'image/png',
                createdAt: '2021-01-01 00:00:00',
                contentDisposition: 'inline',
              },
            ],
          }),
      },
      {
        pattern: /^\/api\/attachments\/10\/download$/,
        handler: () =>
          binaryResponse(200, bytes([1]), { 'content-type': 'text/plain' }),
      },
    ]);
    const client = createE2oClient({ apiKey: 'k', http });

    const result = await runSync({
      mode: 'fetch-new',
      settings: { apiKey: 'k', notesFolder: 'Notes' },
      vault,
      plugin,
      client,
    });

    expect(result.attachmentErrors).toHaveLength(0);
    expect(result.errors).toHaveLength(0);
    expect(result.synced).toBe(1);

    // attachments saved
    expect(vault.getAbstractFileByPath('Notes/doc.txt')).toBeTruthy();
    expect(vault.getAbstractFileByPath('Notes/inline-1-0.txt')).toBeTruthy();

    // note created with frontmatter
    const notePath = 'Notes/Hi.md';
    const text = noteText(vault, notePath);
    expect(text).toContain('title: "Hi"');
    expect(text).toContain('email2obsidianID: 1');
    expect(text).toContain('[doc.txt](Notes/doc.txt)');

    // fetch log written
    const stored = (await plugin.loadData()) as { 'fetch-log'?: Record<string, unknown> };
    expect(stored['fetch-log']).toHaveProperty('1');
  });

  it('with "Give attachments their own folder" on, saves the note and its files together in the note\'s own folder', async () => {
    const vault = new Vault();
    const plugin = new Plugin(new App(vault));

    const http = createFakeHttp([
      {
        pattern: /^\/api\/emails$/,
        handler: () =>
          jsonResponse(200, {
            emails: [
              { id: 1, subject: 'Hi', createdAt: '2021-01-01 00:00:00', hashtags: [], vault: null },
            ],
            hasMore: false,
          }),
      },
      {
        pattern: /^\/api\/emails\/1$/,
        handler: () =>
          jsonResponse(200, {
            id: 1,
            subject: 'Hi',
            createdAt: '2021-01-01 00:00:00',
            hashtags: [],
            vault: null,
            markdownBody: 'Body ![](data:text/plain;base64,QQ==)',
            attachments: [
              {
                id: 10,
                fileName: 'doc.txt',
                fileSize: 1,
                mimeType: 'text/plain',
                createdAt: '2021-01-01 00:00:00',
                contentDisposition: 'attachment',
              },
              {
                id: 11,
                fileName: 'inline.png',
                fileSize: 1,
                mimeType: 'image/png',
                createdAt: '2021-01-01 00:00:00',
                contentDisposition: 'inline',
              },
            ],
          }),
      },
      {
        pattern: /^\/api\/attachments\/10\/download$/,
        handler: () =>
          binaryResponse(200, bytes([1]), { 'content-type': 'text/plain' }),
      },
    ]);
    const client = createE2oClient({ apiKey: 'k', http });

    const result = await runSync({
      mode: 'fetch-new',
      settings: { apiKey: 'k', notesFolder: 'Notes', useAttachmentFolders: true },
      vault,
      plugin,
      client,
    });

    expect(result.attachmentErrors).toHaveLength(0);
    expect(result.errors).toHaveLength(0);
    expect(result.synced).toBe(1);

    // attachments saved
    expect(vault.getAbstractFileByPath('Notes/Hi/doc.txt')).toBeTruthy();
    expect(vault.getAbstractFileByPath('Notes/Hi/inline-1-0.txt')).toBeTruthy();

    // note created with frontmatter
    const notePath = 'Notes/Hi/Hi.md';
    const text = noteText(vault, notePath);
    expect(text).toContain('title: "Hi"');
    expect(text).toContain('email2obsidianID: 1');
    expect(text).toContain('[doc.txt](Notes/Hi/doc.txt)');

    // Fetch Ledger written
    const stored = (await plugin.loadData()) as { 'fetch-log'?: Record<string, unknown> };
    expect(stored['fetch-log']).toHaveProperty('1');
  });

  it('syncs an email whose wire hashtags are null (regression) with only the email2obsidian tag', async () => {
    const vault = new Vault();
    const plugin = new Plugin(new App(vault));

    const http = createFakeHttp([
      {
        pattern: /^\/api\/emails$/,
        handler: () =>
          jsonResponse(200, {
            emails: [
              { id: 2, subject: 'No tags', createdAt: '2021-01-01 00:00:00', hashtags: null, vault: null },
            ],
            hasMore: false,
          }),
      },
      {
        pattern: /^\/api\/emails\/2$/,
        handler: () =>
          jsonResponse(200, {
            id: 2,
            subject: 'No tags',
            createdAt: '2021-01-01 00:00:00',
            hashtags: null,
            vault: null,
            markdownBody: 'Plain body, no attachments.',
            attachments: [],
          }),
      },
    ]);
    const client = createE2oClient({ apiKey: 'k', http });

    const result = await runSync({
      mode: 'fetch-new',
      settings: { apiKey: 'k', notesFolder: 'Notes' },
      vault,
      plugin,
      client,
    });

    expect(result.errors).toHaveLength(0);
    expect(result.synced).toBe(1);

    const text = noteText(vault, 'Notes/No tags.md');
    expect(text).toContain('tags: ["email2obsidian"]');
  });

  it('never fetches page 2 when page 1 already holds a logged id', async () => {
    const vault = new Vault();
    const plugin = new Plugin(new App(vault));
    // Email 1 is already in the ledger, so the newest-first scan should stop
    // on the page that contains it: everything older is known.
    await plugin.saveData({
      'fetch-log': { '1': { fetchedAt: '2021-01-01T00:00:00.000Z', filename: 'Old.md' } },
    });

    const listCalls: (string | null)[] = [];

    const http = createFakeHttp([
      {
        pattern: /^\/api\/emails$/,
        handler: (_request, url) => {
          listCalls.push(url.searchParams.get('cursor'));
          return jsonResponse(200, {
            emails: [
              { id: 3, subject: 'Newest', createdAt: '2021-01-03 00:00:00', hashtags: [], vault: null },
              { id: 1, subject: 'Known', createdAt: '2021-01-01 00:00:00', hashtags: [], vault: null },
            ],
            hasMore: true,
            nextCursor: 'page-2',
          });
        },
      },
      {
        pattern: /^\/api\/emails\/3$/,
        handler: () =>
          jsonResponse(200, {
            id: 3,
            subject: 'Newest',
            createdAt: '2021-01-03 00:00:00',
            hashtags: [],
            vault: null,
            markdownBody: 'Body three, no attachments.',
            attachments: [],
          }),
      },
    ]);
    const client = createE2oClient({ apiKey: 'k', http });

    const result = await runSync({
      mode: 'fetch-new',
      settings: { apiKey: 'k', notesFolder: 'Notes' },
      vault,
      plugin,
      client,
    });

    expect(listCalls).toEqual([null]);
    expect(result.synced).toBe(1);
    expect(result.skipped).toBe(1);

    const stored = (await plugin.loadData()) as { 'fetch-log'?: Record<string, unknown> };
    expect(Object.keys(stored['fetch-log'] ?? {}).sort()).toEqual(['1', '3']);
  });

  it('stops on a 429 from getEmail and takes the rate-limited path with a partial log write', async () => {
    const vault = new Vault();
    const plugin = new Plugin(new App(vault));

    const http = createFakeHttp([
      {
        pattern: /^\/api\/emails$/,
        handler: () =>
          jsonResponse(200, {
            emails: [
              { id: 1, subject: 'First', createdAt: '2021-01-01 00:00:00', hashtags: [], vault: null },
              { id: 2, subject: 'Second', createdAt: '2021-01-02 00:00:00', hashtags: [], vault: null },
            ],
            hasMore: false,
          }),
      },
      {
        pattern: /^\/api\/emails\/1$/,
        handler: () =>
          jsonResponse(200, {
            id: 1,
            subject: 'First',
            createdAt: '2021-01-01 00:00:00',
            hashtags: [],
            vault: null,
            markdownBody: 'Body one, no attachments.',
            attachments: [],
          }),
      },
      {
        pattern: /^\/api\/emails\/2$/,
        handler: () => jsonResponse(429, { status: 429, message: 'Rate limited' }),
      },
    ]);
    const client = createE2oClient({ apiKey: 'k', http });

    const notices: string[] = [];

    const result = await runSync({
      mode: 'fetch-new',
      settings: { apiKey: 'k', notesFolder: 'Notes' },
      vault,
      plugin,
      client,
      report: createSyncReport({
        showNotice: (msg) => notices.push(msg),
        debugEnabled: false,
      }),
    });

    expect(result.synced).toBe(1);
    // The rate-limited path is what the user is told about: the run's only
    // notice is the rate-limit warning, not the usual sync summary.
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatch(/rate limit/i);

    // partial log write: the email that made it through before the limit hit
    // is logged, the one that hit the limit is not.
    const stored = (await plugin.loadData()) as { 'fetch-log'?: Record<string, unknown> };
    expect(stored['fetch-log']).toHaveProperty('1');
    expect(stored['fetch-log']).not.toHaveProperty('2');
  });

  it('stops the scan instead of looping forever when hasMore is true but no cursor is sent', async () => {
    const vault = new Vault();
    const plugin = new Plugin(new App(vault));

    let listCalls = 0;

    const http = createFakeHttp([
      {
        pattern: /^\/api\/emails$/,
        handler: () => {
          listCalls += 1;
          return jsonResponse(200, {
            emails: [
              { id: 1, subject: 'Only page', createdAt: '2021-01-01 00:00:00', hashtags: [], vault: null },
            ],
            // A server bug: more claimed to exist, but no cursor to fetch it with.
            hasMore: true,
            nextCursor: null,
          });
        },
      },
      {
        pattern: /^\/api\/emails\/1$/,
        handler: () =>
          jsonResponse(200, {
            id: 1,
            subject: 'Only page',
            createdAt: '2021-01-01 00:00:00',
            hashtags: [],
            vault: null,
            markdownBody: 'Body, no attachments.',
            attachments: [],
          }),
      },
    ]);
    const client = createE2oClient({ apiKey: 'k', http });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // fetch-all: paginateEmails runs with no stopWhen, so this exercises the
    // pagination loop itself rather than the ledger's early-stop.
    const result = await runSync({
      mode: 'fetch-all',
      settings: { apiKey: 'k', notesFolder: 'Notes' },
      vault,
      plugin,
      client,
      report: createSyncReport({ showNotice: () => {}, debugEnabled: false }),
    });

    // Completes rather than hanging, having fetched only the one page.
    expect(listCalls).toBe(1);
    expect(result.synced).toBe(1);
    expect(result.errors).toHaveLength(0);

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('reported more emails but sent no cursor')
    );

    warnSpy.mockRestore();
  });
});

describe('pipeline runSync subject prefix stripping', () => {
  const stream = (): WireEmail[] => [{ id: 1, subject: 'RE: Fwd: Invoice', vault: null }];

  it('strips prefixes from the filename on a fresh install, keeping the full subject as the title', async () => {
    const vault = new Vault();
    const plugin = new Plugin(new App(vault));
    const server = fakeServer([stream()]);

    await runSync({
      mode: 'fetch-new',
      settings: settings({
        subjectPrefixStripEnabled: true,
        subjectPrefixStrip: DEFAULT_SUBJECT_PREFIXES,
      }),
      vault,
      plugin,
      client: createE2oClient({ apiKey: 'k', http: server.http }),
    });

    expect(noteExists(vault, 'Notes/Invoice.md')).toBe(true);
    expect(noteText(vault, 'Notes/Invoice.md')).toContain('title: "RE: Fwd: Invoice"');
  });

  it('strips with the default list when the settings carry no list at all', async () => {
    const vault = new Vault();
    const plugin = new Plugin(new App(vault));
    const server = fakeServer([stream()]);

    await runSync({
      mode: 'fetch-new',
      settings: settings(),
      vault,
      plugin,
      client: createE2oClient({ apiKey: 'k', http: server.http }),
    });

    expect(noteExists(vault, 'Notes/Invoice.md')).toBe(true);
  });

  it('warns once per sync, not once per email, about an invalid pattern', async () => {
    const vault = new Vault();
    const plugin = new Plugin(new App(vault));
    const server = fakeServer([
      [
        { id: 2, subject: 'RE: One', vault: null },
        { id: 1, subject: 'RE: Two', vault: null },
      ],
    ]);
    const warnings: string[] = [];
    const report = { ...silentSyncReport(), warn: (msg: string) => warnings.push(msg) };

    await runSync({
      mode: 'fetch-new',
      settings: settings({ subjectPrefixStrip: '(unclosed', subjectPrefixIsRegex: true }),
      vault,
      plugin,
      client: createE2oClient({ apiKey: 'k', http: server.http }),
      report,
    });

    expect(warnings.filter((w) => w.includes('not a valid regular expression'))).toHaveLength(1);
    expect(noteExists(vault, 'Notes/RE- One.md')).toBe(true);
  });

  it('names the file from the full subject when the switch is off, keeping the list', async () => {
    const vault = new Vault();
    const plugin = new Plugin(new App(vault));
    const server = fakeServer([stream()]);

    await runSync({
      mode: 'fetch-new',
      settings: settings({
        subjectPrefixStripEnabled: false,
        subjectPrefixStrip: 'Re:, Fwd:, Fw:',
      }),
      vault,
      plugin,
      client: createE2oClient({ apiKey: 'k', http: server.http }),
    });

    expect(noteExists(vault, 'Notes/RE- Fwd- Invoice.md')).toBe(true);
    expect(noteExists(vault, 'Notes/Invoice.md')).toBe(false);
  });
});

describe('pipeline runSync receive policy', () => {
  it('writes only the notes this vault claims out of a mixed stream', async () => {
    const vault = new Vault();
    const plugin = new Plugin(new App(vault));
    const server = fakeServer([mixedStream()]);

    const result = await runSync({
      mode: 'fetch-new',
      settings: settings({ vaultMarkers: ['Work', 'Second Brain'], receiveUnmarked: false }),
      vault,
      plugin,
      client: createE2oClient({ apiKey: 'k', http: server.http }),
    });

    expect(result.synced).toBe(2);
    expect(result.declined).toBe(2);
    expect(noteExists(vault, 'Notes/For work.md')).toBe(true);
    expect(noteExists(vault, 'Notes/For second brain.md')).toBe(true);
    expect(noteExists(vault, 'Notes/For art.md')).toBe(false);
    expect(noteExists(vault, 'Notes/Unmarked one.md')).toBe(false);
  });

  it('takes the whole stream when no markers are configured, which is the shipped default', async () => {
    const vault = new Vault();
    const plugin = new Plugin(new App(vault));
    const server = fakeServer([mixedStream()]);

    // No vaultMarkers and no receiveUnmarked at all: exactly the settings an
    // install that has never heard of this feature loads with.
    const result = await runSync({
      mode: 'fetch-new',
      settings: settings(),
      vault,
      plugin,
      client: createE2oClient({ apiKey: 'k', http: server.http }),
    });

    expect(result.synced).toBe(4);
    expect(result.declined).toBe(0);
    for (const email of mixedStream()) {
      expect(noteExists(vault, `Notes/${email.subject}.md`)).toBe(true);
    }
  });

  it('takes the whole stream on blank markers even with the unmarked answer stored as off', async () => {
    const vault = new Vault();
    const plugin = new Plugin(new App(vault));
    const server = fakeServer([mixedStream()]);

    // A blank markers field takes everything, so there is nothing for the
    // unmarked answer to narrow and it is not read. Settings disables the
    // toggle in this state rather than letting it move without effect, and
    // this is the behaviour that makes disabling it honest — a stored `false`
    // left over from when markers were filled in must not quietly bite.
    const result = await runSync({
      mode: 'fetch-new',
      settings: settings({ vaultMarkers: [], receiveUnmarked: false }),
      vault,
      plugin,
      client: createE2oClient({ apiKey: 'k', http: server.http }),
    });

    expect(result.synced).toBe(4);
    expect(result.declined).toBe(0);
    expect(noteExists(vault, 'Notes/Unmarked one.md')).toBe(true);
  });

  it('turns away unmarked email once a marker list gives that answer something to do', async () => {
    const vault = new Vault();
    const plugin = new Plugin(new App(vault));
    const server = fakeServer([mixedStream()]);

    const result = await runSync({
      mode: 'fetch-new',
      settings: settings({ vaultMarkers: ['Work', 'Art'], receiveUnmarked: false }),
      vault,
      plugin,
      client: createE2oClient({ apiKey: 'k', http: server.http }),
    });

    expect(result.synced).toBe(2);
    expect(result.declinedByMarker).toEqual([
      { marker: '', count: 1 },
      { marker: 'Second Brain', count: 1 },
    ]);
    expect(noteExists(vault, 'Notes/For art.md')).toBe(true);
    expect(noteExists(vault, 'Notes/Unmarked one.md')).toBe(false);
  });

  it('claims a marker however it was capitalised, spaced or repeated in settings', async () => {
    const vault = new Vault();
    const plugin = new Plugin(new App(vault));
    const server = fakeServer([
      [
        { id: 3, subject: 'Shouted', vault: 'WORK' },
        { id: 2, subject: 'Whispered', vault: 'work' },
        { id: 1, subject: 'As typed', vault: 'Work' },
      ],
    ]);

    const result = await runSync({
      mode: 'fetch-new',
      settings: settings({
        // One marker, however badly the user typed the field.
        vaultMarkers: ['  work  ; WORK ;; Work'],
        receiveUnmarked: false,
      }),
      vault,
      plugin,
      client: createE2oClient({ apiKey: 'k', http: server.http }),
    });

    expect(result.synced).toBe(3);
    expect(result.declined).toBe(0);
  });

  it('costs a declined email no detail request and no attachment download', async () => {
    const vault = new Vault();
    const plugin = new Plugin(new App(vault));
    const server = fakeServer([
      [
        { id: 2, subject: 'Claimed', vault: 'Work', attachment: true },
        { id: 1, subject: 'Declined', vault: 'Art', attachment: true },
      ],
    ]);

    await runSync({
      mode: 'fetch-new',
      settings: settings({ vaultMarkers: ['Work'], receiveUnmarked: false }),
      vault,
      plugin,
      client: createE2oClient({ apiKey: 'k', http: server.http }),
    });

    expect(server.detailCalls).toEqual([2]);
    expect(server.attachmentCalls).toEqual([200]);
  });

  it('logs a decline with its marker, so a page of nothing but declines still stops the next scan', async () => {
    const vault = new Vault();
    const plugin = new Plugin(new App(vault));
    const pages = [
      [
        { id: 4, subject: 'Art four', vault: 'Art' },
        { id: 3, subject: 'Art three', vault: 'Art' },
      ],
      [{ id: 2, subject: 'Work two', vault: 'Work' }],
    ];

    const first = fakeServer(pages);
    await runSync({
      mode: 'fetch-new',
      settings: settings({ vaultMarkers: ['Work'], receiveUnmarked: false }),
      vault,
      plugin,
      client: createE2oClient({ apiKey: 'k', http: first.http }),
    });

    // Page one was declined outright — and logged, marker and all.
    const stored = (await plugin.loadData()) as { 'fetch-log': Record<string, { status?: string; vaultMarker?: string }> };
    expect(stored['fetch-log']['4']).toMatchObject({ status: 'declined', vaultMarker: 'Art' });
    expect(stored['fetch-log']['2']).toMatchObject({ filename: 'Work two.md' });

    // A ledger of accepts only would hold nothing from page one, and the next
    // run would scan straight past it. Recording the declines is what stops it.
    const second = fakeServer(pages);
    const result = await runSync({
      mode: 'fetch-new',
      settings: settings({ vaultMarkers: ['Work'], receiveUnmarked: false }),
      vault,
      plugin,
      client: createE2oClient({ apiKey: 'k', http: second.http }),
    });

    expect(second.listCursors).toEqual([null]);
    expect(second.detailCalls).toEqual([]);
    expect(result.synced).toBe(0);
    expect(result.skipped).toBe(2);
  });

  it('imports what an earlier run declined once the markers widen, once and without a full re-fetch', async () => {
    const vault = new Vault();
    const plugin = new Plugin(new App(vault));
    const pages = [
      [
        { id: 4, subject: 'Work four', vault: 'Work' },
        { id: 3, subject: 'Art three', vault: 'Art' },
      ],
      [{ id: 2, subject: 'Work two', vault: 'Work' }],
    ];

    const first = fakeServer(pages);
    await runSync({
      mode: 'fetch-new',
      settings: settings({ vaultMarkers: ['Work'], receiveUnmarked: false }),
      vault,
      plugin,
      client: createE2oClient({ apiKey: 'k', http: first.http }),
    });
    expect(noteExists(vault, 'Notes/Art three.md')).toBe(false);

    // The user notices `Art (1)` in settings and adds the marker.
    const second = fakeServer(pages);
    const result = await runSync({
      mode: 'fetch-new',
      settings: settings({ vaultMarkers: ['Work', 'Art'], receiveUnmarked: false }),
      vault,
      plugin,
      client: createE2oClient({ apiKey: 'k', http: second.http }),
    });

    expect(result.synced).toBe(1);
    expect(noteExists(vault, 'Notes/Art three.md')).toBe(true);
    // No second copy of anything already imported, and no collision suffix.
    expect(noteExists(vault, 'Notes/Work four-1.md')).toBe(false);
    expect(second.detailCalls).toEqual([3]);

    // A third run has nothing left to release and stops on the first page.
    const third = fakeServer(pages);
    const after = await runSync({
      mode: 'fetch-new',
      settings: settings({ vaultMarkers: ['Work', 'Art'], receiveUnmarked: false }),
      vault,
      plugin,
      client: createE2oClient({ apiKey: 'k', http: third.http }),
    });
    expect(third.listCursors).toEqual([null]);
    expect(after.synced).toBe(0);
  });

  it('leaves notes from an earlier run exactly where they are when the markers narrow', async () => {
    const vault = new Vault();
    const plugin = new Plugin(new App(vault));
    const stream = [
      { id: 2, subject: 'Work two', vault: 'Work' },
      { id: 1, subject: 'Art one', vault: 'Art' },
    ];

    await runSync({
      mode: 'fetch-new',
      settings: settings({ vaultMarkers: ['Work', 'Art'], receiveUnmarked: false }),
      vault,
      plugin,
      client: createE2oClient({ apiKey: 'k', http: fakeServer([stream]).http }),
    });
    const before = noteText(vault, 'Notes/Art one.md');

    await runSync({
      mode: 'fetch-new',
      settings: settings({ vaultMarkers: ['Work'], receiveUnmarked: false }),
      vault,
      plugin,
      client: createE2oClient({ apiKey: 'k', http: fakeServer([stream]).http }),
    });

    expect(noteExists(vault, 'Notes/Art one.md')).toBe(true);
    expect(noteText(vault, 'Notes/Art one.md')).toBe(before);
  });

  it('tells the user how much was not for this vault, and which markers it turned away', async () => {
    const vault = new Vault();
    const plugin = new Plugin(new App(vault));
    // Email 5 is already in the ledger, so this run has a skip as well as
    // claims and declines.
    await plugin.saveData({
      'fetch-log': { '5': { fetchedAt: '2021-01-05T00:00:00.000Z', filename: 'Old.md' } },
    });

    const notices: string[] = [];
    const result = await runSync({
      mode: 'fetch-new',
      settings: settings({ vaultMarkers: ['Work'], receiveUnmarked: false }),
      vault,
      plugin,
      client: createE2oClient({
        apiKey: 'k',
        http: fakeServer([
          [
            { id: 9, subject: 'Work nine', vault: 'Work' },
            { id: 8, subject: 'Art eight', vault: 'Art' },
            { id: 7, subject: 'Art seven', vault: 'art' },
            { id: 6, subject: 'Typo six', vault: 'Wrok' },
            { id: 5, subject: 'Already had this one', vault: 'Work' },
          ],
        ]).http,
      }),
      report: createSyncReport({ showNotice: (msg) => notices.push(msg), debugEnabled: false }),
    });

    expect(result.declined).toBe(3);
    expect(result.declinedByMarker).toEqual([
      { marker: 'Art', count: 2 },
      { marker: 'Wrok', count: 1 },
    ]);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('1 added, 1 skipped, 3 not for this vault');
  });

  it('says nothing about declines in the notice when there were none', async () => {
    const vault = new Vault();
    const plugin = new Plugin(new App(vault));
    const notices: string[] = [];

    await runSync({
      mode: 'fetch-new',
      settings: settings(),
      vault,
      plugin,
      client: createE2oClient({
        apiKey: 'k',
        http: fakeServer([[{ id: 1, subject: 'Only one', vault: null }]]).http,
      }),
      report: createSyncReport({ showNotice: (msg) => notices.push(msg), debugEnabled: false }),
    });

    expect(notices[0]).toContain('1 added, 0 skipped, 0 errors');
    expect(notices[0]).not.toContain('not for this vault');
  });

  it('raises the starter-plan flag on an unmarked email still carrying its @@ token, and imports it as titled', async () => {
    const vault = new Vault();
    const plugin = new Plugin(new App(vault));

    const result = await runSync({
      mode: 'fetch-new',
      settings: settings(),
      vault,
      plugin,
      client: createE2oClient({
        apiKey: 'k',
        http: fakeServer([
          [
            { id: 2, subject: '@@Work Quarterly report', vault: null },
            { id: 1, subject: 'Ordinary subject', vault: null },
          ],
        ]).http,
      }),
    });

    expect(result.starterSignature).toBe(true);
    expect(result.synced).toBe(2);
    // The token is never re-read as a marker and never stripped from the title.
    expect(noteExists(vault, 'Notes/@@Work Quarterly report.md')).toBe(true);
    expect(noteText(vault, 'Notes/@@Work Quarterly report.md')).toContain(
      'email2obsidianVault: ""'
    );
  });

  it('leaves the starter-plan flag down on an ordinary stream', async () => {
    const vault = new Vault();
    const plugin = new Plugin(new App(vault));

    const result = await runSync({
      mode: 'fetch-new',
      settings: settings(),
      vault,
      plugin,
      client: createE2oClient({
        apiKey: 'k',
        http: fakeServer([[{ id: 1, subject: 'Ordinary', vault: 'Work' }]]).http,
      }),
    });

    expect(result.starterSignature).toBe(false);
  });
});

describe('runSync when the API key expires part way through', () => {
  const expired = () =>
    jsonResponse(401, {
      status: 401,
      message: 'This API key has expired. Create a new key on the Setup page.',
    });
  const summary = (id: number) => ({
    id,
    subject: `Email ${id}`,
    createdAt: '2021-01-01 00:00:00',
    hashtags: [],
    vault: null,
  });

  it.each(['fetch-new', 'fetch-all'] as const)(
    'ends a %s, keeping the notes it wrote on record',
    async (mode) => {
      const vault = new Vault();
      const plugin = new Plugin(new App(vault));
      // An older import this run never reaches.
      await plugin.saveData({
        'fetch-log': { '99': { fetchedAt: new Date().toISOString(), filename: 'Old.md' } },
      });
      const asked: number[] = [];
      const http = createFakeHttp([
        {
          pattern: /^\/api\/emails$/,
          handler: () =>
            jsonResponse(200, { emails: [1, 2, 3, 4, 5, 6].map(summary), hasMore: false }),
        },
        {
          pattern: /^\/api\/emails\/\d+$/,
          handler: (request) => {
            const id = Number(new URL(request.url).pathname.split('/').pop());
            asked.push(id);
            return id === 1
              ? jsonResponse(200, { ...summary(1), markdownBody: 'Body', attachments: [] })
              : expired();
          },
        },
      ]);
      const notices: unknown[] = [];

      const run = runSync({
        mode,
        settings: { apiKey: 'k', notesFolder: 'Notes' },
        vault,
        plugin,
        client: createE2oClient({ apiKey: 'k', http, warn: () => {} }),
        report: { ...silentSyncReport(), notice: (msg) => notices.push(msg) },
      });

      // Thrown, so the caller shows the expired-key message instead of a
      // summary counting errors.
      await expect(run).rejects.toMatchObject({ code: 'key-expired' });
      expect(notices).toEqual([]);
      expect(asked.length).toBeLessThan(6);
      const stored = (await plugin.loadData()) as { 'fetch-log': Record<string, unknown> };
      expect(Object.keys(stored['fetch-log'])).toEqual(['1', '99']);
    }
  );

  it('leaves an email whose attachment it could not download for the next run', async () => {
    const vault = new Vault();
    const plugin = new Plugin(new App(vault));
    const http = createFakeHttp([
      {
        pattern: /^\/api\/emails$/,
        handler: () => jsonResponse(200, { emails: [summary(1)], hasMore: false }),
      },
      {
        pattern: /^\/api\/emails\/1$/,
        handler: () =>
          jsonResponse(200, {
            ...summary(1),
            markdownBody: 'Body',
            attachments: [
              {
                id: 100,
                fileName: 'doc.txt',
                fileSize: 1,
                mimeType: 'text/plain',
                createdAt: '2021-01-01 00:00:00',
                contentDisposition: 'attachment',
              },
            ],
          }),
      },
      { pattern: /^\/api\/attachments\/100\/download$/, handler: expired },
    ]);

    await expect(
      runSync({
        mode: 'fetch-new',
        settings: { apiKey: 'k', notesFolder: 'Notes' },
        vault,
        plugin,
        client: createE2oClient({ apiKey: 'k', http, warn: () => {} }),
      })
    ).rejects.toMatchObject({ code: 'key-expired' });

    const stored = (await plugin.loadData()) as { 'fetch-log'?: Record<string, unknown> };
    expect(stored['fetch-log'] ?? {}).toEqual({});
    expect(noteExists(vault, 'Notes/Email 1.md')).toBe(false);
  });
});

describe('runSync when the service rate limits an attachment', () => {
  /** One email with one attachment, whose download answers with `status`. */
  function serverWithAttachmentStatus(status: number) {
    return createFakeHttp([
      {
        pattern: /^\/api\/emails$/,
        handler: () =>
          jsonResponse(200, {
            emails: [
              {
                id: 1,
                subject: 'Invoice',
                createdAt: '2021-01-01 00:00:00',
                hashtags: [],
                vault: null,
              },
            ],
            hasMore: false,
          }),
      },
      {
        pattern: /^\/api\/emails\/1$/,
        handler: () =>
          jsonResponse(200, {
            id: 1,
            subject: 'Invoice',
            createdAt: '2021-01-01 00:00:00',
            hashtags: [],
            vault: null,
            markdownBody: 'Body',
            attachments: [
              {
                id: 100,
                fileName: 'doc.txt',
                fileSize: 1,
                mimeType: 'text/plain',
                createdAt: '2021-01-01 00:00:00',
                contentDisposition: 'attachment',
              },
            ],
          }),
      },
      {
        pattern: /^\/api\/attachments\/100\/download$/,
        handler: () => jsonResponse(status, { status, message: 'Rate limited' }),
      },
    ]);
  }

  it('stops the run and leaves the email unlogged, rather than writing a broken note', async () => {
    const vault = new Vault();
    const plugin = new Plugin(new App(vault));
    const notices: string[] = [];

    const result = await runSync({
      mode: 'fetch-new',
      settings: { apiKey: 'k', notesFolder: 'Notes' },
      vault,
      plugin,
      client: createE2oClient({ apiKey: 'k', http: serverWithAttachmentStatus(429) }),
      report: createSyncReport({
        showNotice: (msg) => notices.push(msg),
        debugEnabled: false,
      }),
      sleep: async () => {},
    });

    // Counted as a rate limit, not as one email with one bad attachment.
    expect(result.synced).toBe(0);
    expect(notices[0]).toMatch(/rate limit/i);

    // Unlogged, so the next run fetches it again and gets the attachment...
    const stored = (await plugin.loadData()) as { 'fetch-log'?: Record<string, unknown> };
    expect(stored['fetch-log'] ?? {}).toEqual({});
    // ...and no empty note is left behind for it to trip over.
    expect(noteExists(vault, 'Notes/Invoice.md')).toBe(false);
  });

  it('still writes the note when the attachment fails for any other reason', async () => {
    const vault = new Vault();
    const plugin = new Plugin(new App(vault));

    const result = await runSync({
      mode: 'fetch-new',
      settings: { apiKey: 'k', notesFolder: 'Notes' },
      vault,
      plugin,
      client: createE2oClient({ apiKey: 'k', http: serverWithAttachmentStatus(500) }),
      sleep: async () => {},
    });

    expect(result.synced).toBe(1);
    expect(result.attachmentErrors).toHaveLength(1);
    expect(noteText(vault, 'Notes/Invoice.md')).toContain('email2obsidianID: 1');
  });
});

describe('runSync when the plugin is unloading', () => {
  it('starts no further email and commits what it already wrote', async () => {
    const vault = new Vault();
    const plugin = new Plugin(new App(vault));
    const server = fakeServer([
      [
        { id: 3, subject: 'Third' },
        { id: 2, subject: 'Second' },
        { id: 1, subject: 'First' },
      ],
    ]);

    let unloading = false;
    const result = await runSync({
      mode: 'fetch-new',
      settings: { apiKey: 'k', notesFolder: 'Notes' },
      vault,
      plugin,
      client: createE2oClient({ apiKey: 'k', http: server.http }),
      // Turned off the moment the first detail request goes out.
      isCancelled: () => {
        const wasCancelled = unloading;
        unloading = server.detailCalls.length > 0;
        return wasCancelled;
      },
    });

    // Whatever was in flight finished; nothing new was started.
    expect(server.detailCalls.length).toBeLessThan(3);
    expect(result.synced).toBe(server.detailCalls.length);

    // What it did write is logged, so a later run does not import it twice.
    const stored = (await plugin.loadData()) as { 'fetch-log'?: Record<string, unknown> };
    expect(Object.keys(stored['fetch-log'] ?? {})).toHaveLength(result.synced);
  });
});

describe('Vault Markers written two ways', () => {
  it('claims an email whose marker is spelled with a different Unicode accent', async () => {
    const vault = new Vault();
    const plugin = new Plugin(new App(vault));
    // The service returns the marker precomposed; the user typed it with a
    // combining accent, or the other way round, depending on the device.
    const server = fakeServer([[{ id: 1, subject: 'Une note', vault: 'Caf\u00e9' }]]);

    const result = await runSync({
      mode: 'fetch-new',
      settings: {
        apiKey: 'k',
        notesFolder: 'Notes',
        vaultMarkers: ['Cafe\u0301'],
        receiveUnmarked: false,
      },
      vault,
      plugin,
      client: createE2oClient({ apiKey: 'k', http: server.http }),
    });

    expect(result.synced).toBe(1);
    expect(result.declined).toBe(0);
  });
});

describe('repeated subjects across the attachment folders setting (issue 44)', () => {
  /** One sync of one email titled Invoice, against whatever the Obsidian Vault holds. */
  async function syncOne(vault: Vault, plugin: Plugin, id: number, useAttachmentFolders: boolean) {
    const server = fakeServer([[{ id, subject: 'Invoice', attachment: true }]]);
    return runSync({
      mode: 'fetch-new',
      settings: settings({ useAttachmentFolders }),
      vault,
      plugin,
      client: createE2oClient({ apiKey: 'k', http: server.http }),
    });
  }

  it('keeps every email when the setting is turned off after a folder was made', async () => {
    const vault = new Vault();
    const plugin = new Plugin(new App(vault));

    await syncOne(vault, plugin, 1, true);
    await syncOne(vault, plugin, 2, false);
    await syncOne(vault, plugin, 3, false);

    expect(noteText(vault, 'Notes/Invoice/Invoice.md')).toContain('email2obsidianID: 1');
    expect(noteText(vault, 'Notes/Invoice.md')).toContain('email2obsidianID: 2');
    expect(noteText(vault, 'Notes/Invoice-1.md')).toContain('email2obsidianID: 3');
  });
});
