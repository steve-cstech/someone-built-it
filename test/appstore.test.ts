import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAppStoreSource } from '../src/sources/appstore.js';
import type { Query } from '../src/types.js';

const q = (text: string): Query => ({ text, angle: 'job' });

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'text/javascript; charset=utf-8' } });
}

function app(id: number, name: string, extra: Record<string, unknown> = {}) {
  return {
    trackId: id,
    trackName: name,
    trackViewUrl: `https://apps.apple.com/gb/app/${name.toLowerCase().replace(/\s+/g, '-')}/id${id}?uo=4`,
    description: `${name} is an invented test app.`,
    ...extra,
  };
}

type Stub = typeof fetch;

function stubFetch(handler: (url: URL, call: number) => Response | Promise<Response>): { fetchImpl: Stub; urls: URL[]; times: number[] } {
  const urls: URL[] = [];
  const times: number[] = [];
  const fetchImpl = (async (input: Parameters<Stub>[0]) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    urls.push(url);
    times.push(Date.now());
    return handler(url, urls.length);
  }) as Stub;
  return { fetchImpl, urls, times };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

/** Runs a search to completion while fake time advances. */
async function run<T>(promise: Promise<T>): Promise<T> {
  await vi.runAllTimersAsync();
  return promise;
}

describe('createAppStoreSource', () => {
  it('is a main source with id appstore', () => {
    const source = createAppStoreSource(stubFetch(() => json({ resultCount: 0, results: [] })).fetchImpl);
    expect(source.id).toBe('appstore');
    expect(source.main).toBe(true);
  });

  it('maps a result to a hit with appStoreId from trackId and url from trackViewUrl', async () => {
    const { fetchImpl } = stubFetch(() => json({ resultCount: 1, results: [app(1234567, 'Pet Sitter Pal')] }));
    const result = await run(createAppStoreSource(fetchImpl).search([q('pet sitting app')], 'gb'));
    expect(result.unavailable).toBeUndefined();
    expect(result.hits).toEqual([
      {
        title: 'Pet Sitter Pal',
        url: 'https://apps.apple.com/gb/app/pet-sitter-pal/id1234567?uo=4',
        snippet: 'Pet Sitter Pal is an invented test app.',
        source: 'appstore',
        query: 'pet sitting app',
        appStoreId: '1234567',
      },
    ]);
    expect(result.calls).toBe(1);
  });

  it('sends term, country, media, entity and limit to the search endpoint', async () => {
    const { fetchImpl, urls } = stubFetch(() => json({ resultCount: 0, results: [] }));
    await run(createAppStoreSource(fetchImpl).search([q('plant watering reminder')], 'gb'));
    expect(urls).toHaveLength(1);
    const url = urls[0]!;
    expect(url.origin + url.pathname).toBe('https://itunes.apple.com/search');
    expect(url.searchParams.get('term')).toBe('plant watering reminder');
    expect(url.searchParams.get('country')).toBe('GB');
    expect(url.searchParams.get('media')).toBe('software');
    expect(url.searchParams.get('entity')).toBe('software');
    expect(Number(url.searchParams.get('limit'))).toBeGreaterThan(0);
    expect(Number(url.searchParams.get('limit'))).toBeLessThanOrEqual(200);
  });

  it('skips results without a trackId or a store page address and ignores other fields it does not need', async () => {
    const { fetchImpl } = stubFetch(() =>
      json({
        resultCount: 3,
        results: [{ trackName: 'No Id', trackViewUrl: 'https://apps.apple.com/gb/app/x/id1' }, { trackId: 5, trackName: 'No Url' }, app(7, 'Good One', { price: 0 })],
      }),
    );
    const result = await run(createAppStoreSource(fetchImpl).search([q('a')], 'gb'));
    expect(result.hits.map((h) => h.appStoreId)).toEqual(['7']);
  });

  it('keeps the first query as the credit when two queries return the same app', async () => {
    const { fetchImpl } = stubFetch((url) =>
      json({ resultCount: 2, results: url.searchParams.get('term') === 'one' ? [app(1, 'Alpha'), app(2, 'Beta')] : [app(2, 'Beta'), app(3, 'Gamma')] }),
    );
    const result = await run(createAppStoreSource(fetchImpl).search([q('one'), q('two')], 'gb'));
    expect(result.hits.map((h) => [h.appStoreId, h.query])).toEqual([['1', 'one'], ['2', 'one'], ['3', 'two']]);
    expect(result.perQuery.map((p) => [p.query, p.hits.length])).toEqual([['one', 2], ['two', 2]]);
  });

  it('truncates a long description and flattens whitespace in the snippet', async () => {
    const description = `Line one.\n\n${'word '.repeat(200)}`;
    const { fetchImpl } = stubFetch(() => json({ resultCount: 1, results: [app(9, 'Wordy', { description })] }));
    const result = await run(createAppStoreSource(fetchImpl).search([q('a')], 'gb'));
    const snippet = result.hits[0]!.snippet;
    expect(snippet.length).toBeLessThanOrEqual(400);
    expect(snippet).not.toMatch(/\s{2}|\n/);
    expect(snippet.startsWith('Line one. word')).toBe(true);
  });

  it('returns no hits and no unavailable for an empty query list, without any call', async () => {
    const { fetchImpl, urls } = stubFetch(() => json({}));
    const result = await createAppStoreSource(fetchImpl).search([], 'gb');
    expect(result).toEqual({ hits: [], calls: 0, perQuery: [] });
    expect(urls).toHaveLength(0);
  });

  it('a query with zero results is not an error', async () => {
    const { fetchImpl } = stubFetch(() => json({ resultCount: 0, results: [] }));
    const result = await run(createAppStoreSource(fetchImpl).search([q('zzz')], 'gb'));
    expect(result.hits).toEqual([]);
    expect(result.unavailable).toBeUndefined();
  });

  // Review Focus 1
  it.each([403, 429])('a %i reply returns unavailable and no hits, without throwing, and stops spending calls', async (status) => {
    const { fetchImpl, urls } = stubFetch(() => new Response('throttled', { status }));
    const result = await run(createAppStoreSource(fetchImpl).search([q('a'), q('b'), q('c')], 'gb'));
    expect(result.hits).toEqual([]);
    expect(result.unavailable).toMatch(new RegExp(`^appstore: .*${status}`));
    expect(urls).toHaveLength(1);
    expect(result.calls).toBe(1);
  });

  // Review Focus 1
  it('a 5xx reply is unavailable too, and a later query that works still yields its hits', async () => {
    const { fetchImpl } = stubFetch((url, call) => (call === 1 ? new Response('down', { status: 503 }) : json({ resultCount: 1, results: [app(4, 'Delta')] })));
    const result = await run(createAppStoreSource(fetchImpl).search([q('a'), q('b')], 'gb'));
    expect(result.hits.map((h) => h.appStoreId)).toEqual(['4']);
    expect(result.unavailable).toMatch(/^appstore: 1 of 2 searches failed \(.*503/);
  });

  it('stops after three failures in a row', async () => {
    const { fetchImpl, urls } = stubFetch(() => new Response('down', { status: 500 }));
    const result = await run(createAppStoreSource(fetchImpl).search([q('a'), q('b'), q('c'), q('d'), q('e')], 'gb'));
    expect(urls).toHaveLength(3);
    expect(result.unavailable).toMatch(/^appstore: .*500/);
  });

  it('a network error or invalid JSON is reported as unavailable, never thrown', async () => {
    const boom = stubFetch(() => {
      throw new TypeError('fetch failed');
    });
    const a = await run(createAppStoreSource(boom.fetchImpl).search([q('a')], 'gb'));
    expect(a.hits).toEqual([]);
    expect(a.unavailable).toBe('appstore: fetch failed');

    const junk = stubFetch(() => new Response('<html>not json</html>', { status: 200 }));
    const b = await run(createAppStoreSource(junk.fetchImpl).search([q('a')], 'gb'));
    expect(b.hits).toEqual([]);
    expect(b.unavailable).toMatch(/^appstore: .*not valid JSON/);
  });

  it('a JSON reply without a results array is unavailable, not an empty success', async () => {
    const { fetchImpl } = stubFetch(() => json({ errorMessage: 'Invalid value(s) for key(s): [country]' }));
    const result = await run(createAppStoreSource(fetchImpl).search([q('a')], 'xx'));
    expect(result.hits).toEqual([]);
    expect(result.unavailable).toMatch(/^appstore: /);
  });

  it('never puts more than 20 calls in any 60 second window (the documented rate limit)', async () => {
    const { fetchImpl, times } = stubFetch(() => json({ resultCount: 0, results: [] }));
    const queries = Array.from({ length: 45 }, (_, i) => q(`query ${i}`));
    const result = await run(createAppStoreSource(fetchImpl).search(queries, 'gb'));
    expect(result.calls).toBe(45);
    expect(times).toHaveLength(45);
    for (const start of times) {
      const inWindow = times.filter((t) => t >= start && t < start + 60_000).length;
      expect(inWindow).toBeLessThanOrEqual(20);
    }
  });

  it('does not wait before the first call', async () => {
    const { fetchImpl, times } = stubFetch(() => json({ resultCount: 0, results: [] }));
    const started = Date.now();
    await run(createAppStoreSource(fetchImpl).search([q('a')], 'gb'));
    expect(times[0]! - started).toBe(0);
  });

  it('keeps the spacing across two search() calls on the same source', async () => {
    const { fetchImpl, times } = stubFetch(() => json({ resultCount: 0, results: [] }));
    const source = createAppStoreSource(fetchImpl);
    await run(source.search([q('a')], 'gb'));
    await run(source.search([q('b')], 'gb'));
    expect(times).toHaveLength(2);
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(3000);
  });
});

describe('createAppStoreSource and redirects', () => {
  it('asks for redirect: error, so a redirect to another host is not followed', async () => {
    const inits: Array<RequestInit | undefined> = [];
    const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
      inits.push(init);
      return json({ resultCount: 0, results: [] });
    }) as Stub;
    await run(createAppStoreSource(fetchImpl).search([q('pet sitting app')], 'gb'));
    expect(inits).toHaveLength(1);
    expect(inits[0]?.redirect).toBe('error');
  });

  it('does not follow a 302 (real fetch against a local server): the second host is never called and nothing is returned', async () => {
    vi.useRealTimers();
    const hits: string[] = [];
    const server: Server = createServer((req, res) => {
      hits.push(req.url ?? '');
      if (req.url?.startsWith('/search')) res.writeHead(302, { location: '/elsewhere' }).end();
      else res.writeHead(200, { 'content-type': 'application/json' }).end('{"resultCount":0,"results":[]}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const toLocal = ((_input: unknown, init?: RequestInit) => fetch(`${base}/search`, init)) as Stub;
      const result = await createAppStoreSource(toLocal).search([q('pet sitting app')], 'gb');
      expect(result.hits).toEqual([]);
      expect(hits).toEqual(['/search']);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
