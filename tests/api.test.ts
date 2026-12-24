import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { createE2oClient, ApiError, type HttpResponse } from '../src/api';
import { createFakeHttp, jsonResponse, textResponse, binaryResponse } from './fake-http';

/**
 * Every other test here injects an http adapter, which leaves the default —
 * Obsidian's `requestUrl` — untested. Stand in for it so what the client asks
 * of it is visible.
 */
const requestUrlMock = vi.hoisted(() => vi.fn());
vi.mock('obsidian', () => ({ requestUrl: requestUrlMock }));

const API_KEY = 'test-key';

describe('createE2oClient / listEmails', () => {
  it('happy path: normalizes the emails page', async () => {
    const http = createFakeHttp([
      {
        pattern: /^\/api\/emails$/,
        handler: () =>
          jsonResponse(200, {
            emails: [
              {
                id: 42,
                subject: 'Weekly review',
                createdAt: '2026-09-09 08:14:02',
                hashtags: ['todo', 'work'],
                vault: 'Work',
              },
            ],
            hasMore: true,
            nextCursor: 'MjAyNi0wOS0wOSAwODoxNDowMnw0Mg',
            tags: ['todo', 'work'],
          }),
      },
    ]);
    const client = createE2oClient({ apiKey: API_KEY, http });

    const result = await client.listEmails();

    expect(result).toEqual({
      emails: [
        {
          id: 42,
          subject: 'Weekly review',
          createdAt: '2026-09-09T08:14:02',
          hashtags: ['todo', 'work'],
          vaultMarker: 'Work',
        },
      ],
      hasMore: true,
      nextCursor: 'MjAyNi0wOS0wOSAwODoxNDowMnw0Mg',
      tags: ['todo', 'work'],
    });
  });

  it('sends the x-api-key header', async () => {
    const routes = createFakeHttp([
      {
        pattern: /^\/api\/emails$/,
        handler: () => jsonResponse(200, { emails: [], hasMore: false }),
      },
    ]);
    const http = vi.fn(routes);
    const client = createE2oClient({ apiKey: API_KEY, http });

    await client.listEmails();

    expect(http).toHaveBeenCalledTimes(1);
    expect(http.mock.calls[0][0].headers).toMatchObject({ 'x-api-key': API_KEY });
  });

  it('rejects a non-JSON body as bad-response', async () => {
    const http = createFakeHttp([
      { pattern: /^\/api\/emails$/, handler: () => textResponse(200, 'not json') },
    ]);
    const client = createE2oClient({ apiKey: API_KEY, http });

    const error = await client.listEmails().catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe('bad-response');
  });

  it('rejects a payload missing hasMore as bad-response', async () => {
    const http = createFakeHttp([
      {
        pattern: /^\/api\/emails$/,
        handler: () => jsonResponse(200, { emails: [] }),
      },
    ]);
    const client = createE2oClient({ apiKey: API_KEY, http });

    const error = await client.listEmails().catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe('bad-response');
  });
});

describe('createE2oClient / getEmail', () => {
  function detailRoute(overrides: Record<string, unknown> = {}) {
    return {
      pattern: /^\/api\/emails\/\d+$/,
      handler: () =>
        jsonResponse(200, {
          id: 42,
          emailId: 'resend_abc123',
          subject: 'Weekly review',
          hashtags: ['todo'],
          vault: '  Work ',
          markdownBody: '# Notes',
          createdAt: '2026-09-09 08:14:02',
          expiresAt: '2026-09-12 08:14:02',
          attachments: [],
          ...overrides,
        }),
    };
  }

  it('happy path: normalizes every wire quirk', async () => {
    const http = createFakeHttp([detailRoute()]);
    const client = createE2oClient({ apiKey: API_KEY, http });

    const detail = await client.getEmail(42);

    expect(detail).toEqual({
      id: 42,
      emailId: 'resend_abc123',
      subject: 'Weekly review',
      hashtags: ['todo'],
      vaultMarker: 'Work',
      markdownBody: '# Notes',
      createdAt: '2026-09-09T08:14:02',
      expiresAt: '2026-09-12T08:14:02',
      attachments: [],
    });
  });

  it('derives isInline from contentDisposition: inline / attachment / null', async () => {
    const http = createFakeHttp([
      detailRoute({
        attachments: [
          { id: 1, fileName: 'a.png', fileSize: 1, mimeType: 'image/png', createdAt: '2026-09-09 08:14:02', contentDisposition: 'inline' },
          { id: 2, fileName: 'b.pdf', fileSize: 2, mimeType: 'application/pdf', createdAt: '2026-09-09 08:14:02', contentDisposition: 'attachment' },
          { id: 3, fileName: 'c.pdf', fileSize: 3, mimeType: 'application/pdf', createdAt: '2026-09-09 08:14:02', contentDisposition: null },
        ],
      }),
    ]);
    const client = createE2oClient({ apiKey: API_KEY, http });

    const detail = await client.getEmail(42);

    expect(detail.attachments.map((a) => [a.id, a.isInline])).toEqual([
      [1, true],
      [2, false],
      [3, false],
    ]);
  });

  it('reads contentId without angle brackets, and null when missing or empty', async () => {
    const base = { fileName: 'a.png', fileSize: 1, mimeType: 'image/png', createdAt: '2026-09-09 08:14:02', contentDisposition: 'inline' };
    const http = createFakeHttp([
      detailRoute({
        attachments: [
          { id: 1, ...base, contentId: '<part1@home>' },
          { id: 2, ...base, contentId: 'part2@home' },
          { id: 3, ...base, contentId: '' },
          { id: 4, ...base, contentId: null },
          { id: 5, ...base },
        ],
      }),
    ]);
    const client = createE2oClient({ apiKey: API_KEY, http });

    const detail = await client.getEmail(42);

    expect(detail.attachments.map((a) => a.contentId)).toEqual([
      'part1@home',
      'part2@home',
      null,
      null,
      null,
    ]);
  });

  describe('createdAt', () => {
    // The wire value is a zoneless SQL timestamp that is really UTC; the client
    // converts it to the device's local time, as it does sentAt.
    const originalTz = process.env.TZ;
    afterEach(() => {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    });

    async function createdAtFor(wire: unknown, zone: string) {
      process.env.TZ = zone;
      const http = createFakeHttp([detailRoute({ createdAt: wire })]);
      return (await createE2oClient({ apiKey: API_KEY, http }).getEmail(42)).createdAt;
    }

    it.each([
      ['UTC', '2026-09-09T08:14:02'],
      ['Europe/London', '2026-09-09T09:14:02'],
      ['America/New_York', '2026-09-09T04:14:02'],
      ['Asia/Kolkata', '2026-09-09T13:44:02'],
    ])('reads the SQL timestamp as UTC and converts it to local time in %s', async (zone, expected) => {
      expect(await createdAtFor('2026-09-09 08:14:02', zone)).toBe(expected);
    });

    it('rolls the date back when local time is before midnight UTC', async () => {
      expect(await createdAtFor('2026-01-01 03:00:00', 'America/Los_Angeles')).toBe('2025-12-31T19:00:00');
    });

    it('agrees with sentAt for the same instant', async () => {
      process.env.TZ = 'Europe/Paris';
      const http = createFakeHttp([
        detailRoute({ createdAt: '2026-11-13 09:15:00', sentAt: '2026-11-13T09:15:00.000Z' }),
      ]);
      const detail = await createE2oClient({ apiKey: API_KEY, http }).getEmail(42);

      expect(detail.createdAt).toBe(detail.sentAt);
      expect(detail.createdAt).toBe('2026-11-13T10:15:00');
    });

    it('passes an unparsable value through trimmed', async () => {
      expect(await createdAtFor('  not a date ', 'UTC')).toBe('not a date');
    });
  });

  it.each([
    ['  Work ', 'Work'],
    ['', null],
    [null, null],
  ])('normalizes vault %j to vaultMarker %j', async (wireVault, expected) => {
    const http = createFakeHttp([detailRoute({ vault: wireVault })]);
    const client = createE2oClient({ apiKey: API_KEY, http });

    const detail = await client.getEmail(42);

    expect(detail.vaultMarker).toBe(expected);
  });

  it('treats a missing vault field the same as null', async () => {
    const http = createFakeHttp([
      detailRoute({ vault: undefined }),
    ]);
    const client = createE2oClient({ apiKey: API_KEY, http });

    const detail = await client.getEmail(42);

    expect(detail.vaultMarker).toBeNull();
  });

  it('REGRESSION: hashtags:null on the wire no longer breaks the email (old bug)', async () => {
    const http = createFakeHttp([detailRoute({ hashtags: null })]);
    const client = createE2oClient({ apiKey: API_KEY, http });

    const detail = await client.getEmail(42);

    expect(detail.hashtags).toEqual([]);
  });

  it('rejects a non-JSON body as bad-response', async () => {
    const http = createFakeHttp([
      { pattern: /^\/api\/emails\/\d+$/, handler: () => textResponse(200, '<html>nope</html>') },
    ]);
    const client = createE2oClient({ apiKey: API_KEY, http });

    const error = await client.getEmail(42).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe('bad-response');
  });

  it('rejects a payload missing markdownBody as bad-response', async () => {
    const http = createFakeHttp([
      {
        pattern: /^\/api\/emails\/\d+$/,
        handler: () =>
          jsonResponse(200, {
            id: 42,
            subject: 'Weekly review',
            attachments: [],
            // markdownBody deliberately missing
          }),
      },
    ]);
    const client = createE2oClient({ apiKey: API_KEY, http });

    const error = await client.getEmail(42).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe('bad-response');
  });

  describe('Original Sender and sent date', () => {
    // A zoneless date-time is read by Obsidian as local time, so the client
    // converts the wire's UTC instant against the device's zone. Pin the zone
    // per test so the expected values are fixed.
    const originalTz = process.env.TZ;
    afterEach(() => {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    });

    async function detailWith(overrides: Record<string, unknown>) {
      const http = createFakeHttp([detailRoute(overrides)]);
      return createE2oClient({ apiKey: API_KEY, http }).getEmail(42);
    }

    it('carries originalFrom as originalSender and sentAt as a local timestamp', async () => {
      process.env.TZ = 'UTC';

      const detail = await detailWith({
        from: 'Forwarder <me@example.com>',
        originalFrom: '  Jane Doe <jane@example.com> ',
        sentAt: '2026-11-13T09:15:00.000Z',
      });

      expect(detail.originalSender).toBe('Jane Doe <jane@example.com>');
      expect(detail.sentAt).toBe('2026-11-13T09:15:00');
    });

    it('never takes the sender from the wire from field', async () => {
      // On a forward `from` is the forwarder; the wrong person is worse than
      // no person.
      const detail = await detailWith({ from: 'Forwarder <me@example.com>', originalFrom: null });

      expect(detail).not.toHaveProperty('originalSender');
    });

    it.each([
      ['Asia/Kolkata', '2026-11-13T14:45:00'],
      ['America/New_York', '2026-11-13T04:15:00'],
      ['Pacific/Auckland', '2026-11-13T22:15:00'],
    ])('converts sentAt to local time in %s', async (zone, expected) => {
      process.env.TZ = zone;

      const detail = await detailWith({ sentAt: '2026-11-13T09:15:00.000Z' });

      expect(detail.sentAt).toBe(expected);
    });

    it('converts an instant given with an offset rather than Z', async () => {
      process.env.TZ = 'UTC';

      const detail = await detailWith({ sentAt: '2026-11-13T10:15:00+01:00' });

      expect(detail.sentAt).toBe('2026-11-13T09:15:00');
    });

    it('rolls the date over when the local time crosses midnight', async () => {
      process.env.TZ = 'America/Los_Angeles';

      const detail = await detailWith({ sentAt: '2026-01-01T03:00:59.999Z' });

      expect(detail.sentAt).toBe('2025-12-31T19:00:59');
    });

    it('leaves both out when the fields are null', async () => {
      const detail = await detailWith({ from: null, originalFrom: null, sentAt: null });

      expect(detail).not.toHaveProperty('originalSender');
      expect(detail).not.toHaveProperty('sentAt');
    });

    it('leaves both out when the fields are absent, and changes nothing else', async () => {
      // The shape every response has until the service change is deployed.
      const detail = await detailWith({});

      expect(detail).not.toHaveProperty('originalSender');
      expect(detail).not.toHaveProperty('sentAt');
      expect(Object.keys(detail).sort()).toEqual(
        ['attachments', 'createdAt', 'emailId', 'expiresAt', 'hashtags', 'id',
          'markdownBody', 'subject', 'vaultMarker'].sort()
      );
    });

    it.each([
      ['a blank sender', { originalFrom: '   ' }, 'originalSender'],
      ['a non-string sender', { originalFrom: 42 }, 'originalSender'],
      ['an unparsable date', { sentAt: 'last Tuesday' }, 'sentAt'],
      ['a blank date', { sentAt: '' }, 'sentAt'],
      ['a non-string date', { sentAt: 1763025300000 }, 'sentAt'],
      // Date.parse would read each of these as some date or other.
      ['a weekday and a number', { sentAt: 'Tuesday 5' }, 'sentAt'],
      ['a bare number', { sentAt: '12' }, 'sentAt'],
      ['a bare year', { sentAt: '2026' }, 'sentAt'],
      ['a date with no time', { sentAt: '2026-11-13' }, 'sentAt'],
      ['a date-time with no zone', { sentAt: '2026-11-13T09:15:00' }, 'sentAt'],
      ['an impossible date', { sentAt: '2026-13-45T09:15:00Z' }, 'sentAt'],
    ])('leaves the field out for %s', async (_label, overrides, key) => {
      const detail = await detailWith(overrides);

      expect(detail).not.toHaveProperty(key);
    });
  });
});

describe('createE2oClient / status mapping', () => {
  const cases: Array<[number, ApiError['code']]> = [
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [429, 'rate-limited'],
    [500, 'server-error'],
    [418, 'http-error'],
  ];

  it.each(cases)('maps HTTP %i to ApiError code %s', async (status, code) => {
    const http = createFakeHttp([
      {
        pattern: /^\/api\/emails$/,
        handler: () => jsonResponse(status, { status, message: 'nope' }),
      },
    ]);
    const client = createE2oClient({ apiKey: API_KEY, http });

    const error = await client.listEmails().catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe(code);
    expect((error as ApiError).status).toBe(status);
  });

  it('tells an expired key apart from a wrong one', async () => {
    const http = vi.fn(async () =>
      jsonResponse(401, {
        status: 401,
        message: 'This API key has expired. Create a new key on the Setup page.',
      })
    );
    const warn = vi.fn();
    const client = createE2oClient({ apiKey: API_KEY, http, warn });

    const error = await client.listEmails().catch((e) => e);

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe('key-expired');
    expect((error as ApiError).status).toBe(401);
    expect((error as ApiError).message).toContain('https://email2obsidian.com/setup');
    expect(warn).toHaveBeenCalledWith((error as ApiError).message);
    expect(http).toHaveBeenCalledTimes(1);
  });

  it('keeps telling the user a wrong key did not work', async () => {
    const http = vi.fn(async () =>
      jsonResponse(401, { status: 401, message: 'Invalid API key. Please try again.' })
    );
    const client = createE2oClient({ apiKey: API_KEY, http, warn: () => {} });

    const error = await client.listEmails().catch((e) => e);

    expect((error as ApiError).message).toBe(
      'GET /api/emails unauthorized (401): Your API key didn’t work. Please double-check it. (Unauthorised 401).'
    );
  });

  it.each([
    ['the wrong-key message', 401, '{"status":401,"message":"Invalid API key. Please try again."}', 'unauthorized'],
    ['a body that is not JSON', 401, '<html>expired</html>', 'unauthorized'],
    ['an empty body', 401, '', 'unauthorized'],
    ['a null body', 401, 'null', 'unauthorized'],
    ['a message that is not text', 401, '{"message":{"expired":true}}', 'unauthorized'],
    ['another status that mentions expiry', 403, '{"message":"expired"}', 'forbidden'],
  ])('does not read %s as an expired key', async (_label, status, text, code) => {
    const http = vi.fn(async () => ({ ...jsonResponse(status, {}), text }));
    const client = createE2oClient({ apiKey: API_KEY, http, warn: () => {} });

    const error = await client.listEmails().catch((e) => e);

    expect((error as ApiError).code).toBe(code);
  });

  it('maps a thrown adapter error to network', async () => {
    const http = vi.fn(async () => {
      throw new Error('DNS lookup failed');
    });
    const client = createE2oClient({ apiKey: API_KEY, http });

    const error = await client.listEmails().catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe('network');
  });
});

describe('createE2oClient / downloadAttachment', () => {
  function bytes(text: string): ArrayBuffer {
    return new TextEncoder().encode(text).buffer;
  }

  it('extracts a quoted filename from content-disposition', async () => {
    const http = createFakeHttp([
      {
        pattern: /^\/api\/attachments\/\d+\/download$/,
        handler: () =>
          binaryResponse(200, bytes('data'), {
            'content-disposition': 'attachment; filename="report.pdf"',
            'content-type': 'application/pdf',
          }),
      },
    ]);
    const client = createE2oClient({ apiKey: API_KEY, http });

    const download = await client.downloadAttachment(7);

    expect(download.fileName).toBe('report.pdf');
  });

  it('extracts an unquoted filename from content-disposition', async () => {
    const http = createFakeHttp([
      {
        pattern: /^\/api\/attachments\/\d+\/download$/,
        handler: () =>
          binaryResponse(200, bytes('data'), {
            'content-disposition': 'attachment; filename=report.pdf',
          }),
      },
    ]);
    const client = createE2oClient({ apiKey: API_KEY, http });

    const download = await client.downloadAttachment(7);

    expect(download.fileName).toBe('report.pdf');
  });

  it('falls back to attachment-<id> when there is no usable filename', async () => {
    const http = createFakeHttp([
      {
        pattern: /^\/api\/attachments\/\d+\/download$/,
        handler: () => binaryResponse(200, bytes('data'), {}),
      },
    ]);
    const client = createE2oClient({ apiKey: API_KEY, http });

    const download = await client.downloadAttachment(7);

    expect(download.fileName).toBe('attachment-7');
  });

  it('prefers expectedFileName over the content-disposition filename', async () => {
    const http = createFakeHttp([
      {
        pattern: /^\/api\/attachments\/\d+\/download$/,
        handler: () =>
          binaryResponse(200, bytes('data'), {
            'content-disposition': 'attachment; filename="report.pdf"',
          }),
      },
    ]);
    const client = createE2oClient({ apiKey: API_KEY, http });

    const download = await client.downloadAttachment(7, 'custom-name.pdf');

    expect(download.fileName).toBe('custom-name.pdf');
  });

  it('reads mime type and content length case-insensitively', async () => {
    const http = createFakeHttp([
      {
        pattern: /^\/api\/attachments\/\d+\/download$/,
        handler: () =>
          binaryResponse(200, bytes('hello'), {
            'Content-Type': 'image/png',
            'Content-Length': '1234',
          }),
      },
    ]);
    const client = createE2oClient({ apiKey: API_KEY, http });

    const download = await client.downloadAttachment(7);

    expect(download.mimeType).toBe('image/png');
    expect(download.contentLength).toBe(1234);
  });
});

describe('createE2oClient / default Obsidian transport', () => {
  beforeEach(() => {
    requestUrlMock.mockReset();
  });

  /**
   * The real `requestUrl` rejects on a status of 400 or above unless it is
   * told not to. Reproducing that here is the whole point: a stand-in that
   * politely returns error responses is what let this defect through.
   */
  const obsidianBehaviour =
    (response: HttpResponse) =>
    (param: { throw?: boolean }): Promise<HttpResponse> =>
      response.status >= 400 && param.throw !== false
        ? Promise.reject(new Error(`Request failed, status ${response.status}`))
        : Promise.resolve(response);

  it('tells requestUrl not to throw, so an error status arrives as a response', async () => {
    requestUrlMock.mockImplementation(
      obsidianBehaviour(jsonResponse(429, { message: 'slow down' }))
    );
    const client = createE2oClient({ apiKey: API_KEY, warn: () => {} });

    const error = await client.listEmails().catch((e) => e);

    expect(requestUrlMock).toHaveBeenCalledWith(
      expect.objectContaining({ throw: false })
    );
    // Without it `requestUrl` rejects on any status of 400 or above, and every
    // 401, 429 and 5xx reaches the caller as a bare `network` failure with no
    // status — the friendly messages and the rate-limit discipline that read
    // the status could never run.
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe('rate-limited');
    expect((error as ApiError).status).toBe(429);
  });

  it('still sends the url, method and api key the client was built with', async () => {
    requestUrlMock.mockImplementation(
      obsidianBehaviour(jsonResponse(200, { emails: [], hasMore: false }))
    );
    const client = createE2oClient({ apiKey: API_KEY, warn: () => {} });

    await client.listEmails({ sort: 'date-desc' });

    expect(requestUrlMock).toHaveBeenCalledWith({
      url: 'https://email2obsidian.com/api/emails?limit=100&sort=date-desc',
      method: 'GET',
      headers: { 'x-api-key': API_KEY },
      throw: false,
    });
  });
});

describe('createE2oClient / paging and retries', () => {
  const okPage = () => jsonResponse(200, { emails: [], hasMore: false });

  it('asks for the largest page the service allows', async () => {
    const urls: string[] = [];
    const http = vi.fn(async (request: { url: string }) => {
      urls.push(request.url);
      return okPage();
    });

    // Six times fewer round trips over a full fetch than the service's
    // default of 10, and six times fewer chances to be rate limited.
    await createE2oClient({ apiKey: API_KEY, http }).listEmails();

    expect(new URL(urls[0]).searchParams.get('limit')).toBe('100');
  });

  it('lets a caller ask for a different page size', async () => {
    const urls: string[] = [];
    const http = vi.fn(async (request: { url: string }) => {
      urls.push(request.url);
      return okPage();
    });

    await createE2oClient({ apiKey: API_KEY, http }).listEmails({ limit: 5 });

    expect(new URL(urls[0]).searchParams.get('limit')).toBe('5');
  });

  it.each([
    ['a rate limit', 429],
    ['a server error', 503],
  ])('retries once after %s and returns the second answer', async (_label, status) => {
    const waits: number[] = [];
    const http = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(status, { message: 'busy' }))
      .mockResolvedValueOnce(jsonResponse(200, { emails: [], hasMore: false }));

    const result = await createE2oClient({
      apiKey: API_KEY,
      http,
      warn: () => {},
      sleep: async (ms) => {
        waits.push(ms);
      },
    }).listEmails();

    expect(http).toHaveBeenCalledTimes(2);
    expect(waits).toEqual([1000]);
    expect(result.emails).toEqual([]);
  });

  it('waits as long as the service asks, when it asks for something short', async () => {
    const waits: number[] = [];
    const http = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(429, { message: 'busy' }, { 'Retry-After': '2' })
      )
      .mockResolvedValueOnce(jsonResponse(200, { emails: [], hasMore: false }));

    await createE2oClient({
      apiKey: API_KEY,
      http,
      warn: () => {},
      sleep: async (ms) => {
        waits.push(ms);
      },
    }).listEmails();

    expect(waits).toEqual([2000]);
  });

  it('does not sit out a long Retry-After; it reports the rate limit instead', async () => {
    const waits: number[] = [];
    const http = vi.fn(async () =>
      jsonResponse(429, { message: 'busy' }, { 'Retry-After': '600' })
    );

    const error = await createE2oClient({
      apiKey: API_KEY,
      http,
      warn: () => {},
      sleep: async (ms) => {
        waits.push(ms);
      },
    })
      .listEmails()
      .catch((e) => e);

    expect(waits).toEqual([]);
    expect(http).toHaveBeenCalledTimes(1);
    expect((error as ApiError).code).toBe('rate-limited');
  });

  it('retries a dropped connection once, then gives up', async () => {
    const http = vi.fn(async () => {
      throw new Error('net::ERR_CONNECTION_RESET');
    });

    const error = await createE2oClient({
      apiKey: API_KEY,
      http,
      warn: () => {},
      sleep: async () => {},
    })
      .listEmails()
      .catch((e) => e);

    expect(http).toHaveBeenCalledTimes(2);
    expect((error as ApiError).code).toBe('network');
  });

  it('does not retry a failure that would fail the same way again', async () => {
    const http = vi.fn(async () => jsonResponse(401, { message: 'nope' }));

    const error = await createE2oClient({ apiKey: API_KEY, http, warn: () => {} })
      .listEmails()
      .catch((e) => e);

    expect(http).toHaveBeenCalledTimes(1);
    expect((error as ApiError).code).toBe('unauthorized');
  });
});
