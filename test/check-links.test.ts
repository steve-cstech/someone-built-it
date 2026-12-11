import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { applyLinkChecks, checkLinks, createStatusFetch, defaultFetch, rivalUrl } from '../benchmark/check-links.js';
import type { DraftCase } from '../benchmark/cases.js';

const cases: DraftCase[] = [
  {
    id: 'A',
    idea: 'An idea',
    audience: 'Someone',
    country: 'gb',
    evidence: [],
    known_rivals: [
      { name: 'Good', url: 'https://good.example', source: 'spreadsheet' },
      { name: 'Gone', url: 'https://gone.example/x', source: 'spreadsheet' },
      { name: 'Boom', url: 'https://boom.example', source: 'later-research' },
      { name: 'Moved', url: 'https://moved.example', source: 'later-research' },
    ],
  },
  {
    id: 'B',
    idea: 'Another',
    audience: 'Others',
    country: 'gb',
    evidence: [],
    known_rivals: [{ name: 'Store only', appStoreId: '123456', source: 'held-back-search' }],
  },
];

const stub = async (url: string): Promise<{ status: number }> => {
  if (url.startsWith('https://good.example')) return { status: 200 };
  if (url.startsWith('https://moved.example')) return { status: 301 };
  if (url.startsWith('https://gone.example')) return { status: 404 };
  if (url.includes('id123456')) return { status: 200 };
  throw new Error('network down');
};

describe('checkLinks', () => {
  it('treats 2xx and 3xx as ok, 4xx as not ok, and a thrown error as status 0', async () => {
    const results = await checkLinks(cases, stub);
    const by = Object.fromEntries(results.map((r) => [r.rival, r]));
    expect(by.Good).toMatchObject({ case: 'A', status: 200, ok: true, url: 'https://good.example' });
    expect(by.Moved).toMatchObject({ status: 301, ok: true });
    expect(by.Gone).toMatchObject({ status: 404, ok: false });
    expect(by.Boom).toMatchObject({ status: 0, ok: false });
    expect(results).toHaveLength(5);
  });

  it('checks an App Store only rival by its store address', async () => {
    expect(rivalUrl({ name: 'x', appStoreId: '123456', source: 'spreadsheet' })).toBe('https://apps.apple.com/app/id123456');
    const results = await checkLinks(cases, stub);
    expect(results.find((r) => r.rival === 'Store only')).toMatchObject({ case: 'B', ok: true });
  });

  it('reports a rival with no address as not ok without fetching', async () => {
    const calls: string[] = [];
    const results = await checkLinks(
      [{ ...cases[1], known_rivals: [{ name: 'Nameless', source: 'spreadsheet' }] }],
      async (u) => {
        calls.push(u);
        return { status: 200 };
      },
    );
    expect(results).toEqual([{ case: 'B', rival: 'Nameless', url: '', status: 0, ok: false }]);
    expect(calls).toEqual([]);
  });
});

describe('applyLinkChecks', () => {
  it("sets today's checked_on on ok rivals, leaves failed ones without one, and dates every case", async () => {
    const results = await checkLinks(cases, stub);
    const out = applyLinkChecks(cases, results, '2026-12-10');
    const a = out.find((c) => c.id === 'A')!;
    expect(a.checked_on).toBe('2026-12-10');
    expect(a.known_rivals.find((r) => r.name === 'Good')?.checked_on).toBe('2026-12-10');
    expect(a.known_rivals.find((r) => r.name === 'Moved')?.checked_on).toBe('2026-12-10');
    expect(a.known_rivals.find((r) => r.name === 'Gone')?.checked_on).toBeUndefined();
    expect(a.known_rivals.find((r) => r.name === 'Boom')?.checked_on).toBeUndefined();
    expect(out.find((c) => c.id === 'B')!.known_rivals[0].checked_on).toBe('2026-12-10');
  });

  it('removes an old checked_on when the link now fails', () => {
    const old: DraftCase[] = [
      {
        ...cases[0],
        known_rivals: [{ name: 'Gone', url: 'https://gone.example/x', source: 'spreadsheet', checked_on: '2026-01-01' }],
      },
    ];
    const out = applyLinkChecks(old, [{ case: 'A', rival: 'Gone', url: 'https://gone.example/x', status: 404, ok: false }], '2026-12-10');
    expect(out[0].known_rivals[0].checked_on).toBeUndefined();
  });

  it('does not change the input', async () => {
    const results = await checkLinks(cases, stub);
    applyLinkChecks(cases, results, '2026-12-10');
    expect(cases[0].known_rivals[0].checked_on).toBeUndefined();
  });
});

describe('link check network safety', () => {
  it('does not request a private or local address, and reports status 0', async () => {
    const seen: string[] = [];
    const impl = (async (input: string | URL | Request) => {
      seen.push(String(input));
      return new Response('x', { status: 200 });
    }) as typeof fetch;
    const status = createStatusFetch(impl);
    for (const url of ['http://127.0.0.1/x', 'http://169.254.169.254/', 'http://10.0.0.1/', 'http://localhost/', 'http://[::1]/', 'file:///etc/passwd']) {
      expect(await status(url), url).toEqual({ status: 0 });
    }
    expect(seen).toEqual([]);
  });

  it('still reports the status of a public address, and does not follow a redirect', async () => {
    const seen: (string | undefined)[] = [];
    const impl = (async (_input: string | URL | Request, init?: RequestInit) => {
      seen.push(init?.redirect);
      return new Response(null, { status: 301, headers: { location: 'http://127.0.0.1/' } });
    }) as typeof fetch;
    expect(await createStatusFetch(impl)('https://moved.example/')).toEqual({ status: 301 });
    expect(seen).toEqual(['manual']);
  });

  it('the default fetch never connects to a loopback server', async () => {
    const logged: string[] = [];
    const server = createServer((req, res) => {
      logged.push(req.url ?? '');
      res.end('ok');
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    try {
      const port = (server.address() as AddressInfo).port;
      expect(await defaultFetch(`http://127.0.0.1:${port}/direct`)).toEqual({ status: 0 });
      expect(logged).toEqual([]);
    } finally {
      await new Promise<void>((ok) => server.close(() => ok()));
    }
  });
});
