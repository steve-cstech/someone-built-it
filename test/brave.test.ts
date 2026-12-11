import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { BRAVE_USD_PER_CALL, createBraveProvider } from '../src/providers/brave.js';
import { SearchProviderError } from '../src/providers/search.js';
import type { Config } from '../src/config.js';

const KEY = 'test-brave-key-123';
const cfg = { braveKey: KEY } as Config;

interface Seen {
  url: URL;
  headers: Record<string, string>;
}

function stub(status: number, body: unknown, seen: Seen[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: new URL(String(input)), headers: init?.headers as Record<string, string> });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      statusText: status === 429 ? 'Too Many Requests' : 'Stub',
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
}

describe('createBraveProvider', () => {
  it('sends the key header, upper-case country, search_lang, count and q', async () => {
    const seen: Seen[] = [];
    const provider = createBraveProvider(cfg, stub(200, { web: { results: [] } }, seen));
    await provider.search('habit tracker for runners', { country: 'gb', count: 8 });
    expect(seen).toHaveLength(1);
    const { url, headers } = seen[0]!;
    expect(url.origin + url.pathname).toBe('https://api.search.brave.com/res/v1/web/search');
    expect(url.searchParams.get('q')).toBe('habit tracker for runners');
    expect(url.searchParams.get('country')).toBe('GB');
    expect(url.searchParams.get('search_lang')).toBe('en');
    expect(url.searchParams.get('count')).toBe('8');
    expect(url.searchParams.get('text_decorations')).toBe('false');
    expect(headers['X-Subscription-Token']).toBe(KEY);
    expect(headers['Accept']).toBe('application/json');
  });

  it('maps results to SearchHit with source web and the query text', async () => {
    const body = {
      web: {
        results: [
          { title: 'Runlog', url: 'https://runlog.example/', description: 'Track every run.' },
          { title: 'No description', url: 'https://b.example/page' },
        ],
      },
    };
    const provider = createBraveProvider(cfg, stub(200, body));
    const hits = await provider.search('q one', { country: 'gb', count: 5 });
    expect(hits).toEqual([
      { title: 'Runlog', url: 'https://runlog.example/', snippet: 'Track every run.', source: 'web', query: 'q one' },
      { title: 'No description', url: 'https://b.example/page', snippet: '', source: 'web', query: 'q one' },
    ]);
  });

  it('returns no hits when the reply has no web section, and skips malformed rows', async () => {
    const none = createBraveProvider(cfg, stub(200, { query: { original: 'x' } }));
    expect(await none.search('x', { country: 'gb', count: 5 })).toEqual([]);
    const odd = createBraveProvider(cfg, stub(200, { web: { results: [{ title: 'no url' }, { url: 'https://ok.example/', title: 'ok' }] } }));
    const hits = await odd.search('x', { country: 'gb', count: 5 });
    expect(hits.map((h) => h.url)).toEqual(['https://ok.example/']);
  });

  it('throws a retryable SearchProviderError on 429', async () => {
    const provider = createBraveProvider(cfg, stub(429, { error: { code: 'RATE_LIMITED' } }));
    const err = await provider.search('x', { country: 'gb', count: 5 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SearchProviderError);
    expect((err as SearchProviderError).status).toBe(429);
    expect((err as SearchProviderError).retryable).toBe(true);
    expect((err as SearchProviderError).message).toContain('429');
  });

  it('treats a monthly quota 429 as not retryable', async () => {
    const provider = createBraveProvider(cfg, stub(429, { error: { code: 'QUOTA_LIMITED' } }));
    const err = (await provider.search('x', { country: 'gb', count: 5 }).catch((e: unknown) => e)) as SearchProviderError;
    expect(err.status).toBe(429);
    expect(err.retryable).toBe(false);
    expect(err.fatal).toBe(true);
  });

  it('marks a rate-limit 429 and a 5xx not fatal', async () => {
    for (const status of [429, 503]) {
      const provider = createBraveProvider(cfg, stub(status, { error: { code: 'RATE_LIMITED' } }));
      const err = (await provider.search('x', { country: 'gb', count: 5 }).catch((e: unknown) => e)) as SearchProviderError;
      expect(err.fatal).toBe(false);
    }
  });

  it('marks 401, 402 and 403 fatal but a 400 or 422 for one query not fatal', async () => {
    for (const [status, fatal] of [[401, true], [402, true], [403, true], [400, false], [422, false]] as const) {
      const provider = createBraveProvider(cfg, stub(status, 'nope'));
      const err = (await provider.search('x', { country: 'gb', count: 5 }).catch((e: unknown) => e)) as SearchProviderError;
      expect(err.status).toBe(status);
      expect(err.retryable).toBe(false);
      expect(err.fatal).toBe(fatal);
    }
  });

  it('reports a timeout while reading the body as a retryable timeout, not as bad JSON', async () => {
    const stalled = (async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      },
    })) as unknown as typeof fetch;
    const provider = createBraveProvider(cfg, stalled);
    const err = (await provider.search('x', { country: 'gb', count: 5 }).catch((e: unknown) => e)) as SearchProviderError;
    expect(err).toBeInstanceOf(SearchProviderError);
    expect(err.status).toBe(0);
    expect(err.retryable).toBe(true);
    expect(err.fatal).toBe(false);
    expect(err.message).toContain('timed out');
  });

  it('marks 5xx retryable and 401 and 402 not retryable', async () => {
    for (const [status, retryable] of [[503, true], [401, false], [402, false]] as const) {
      const provider = createBraveProvider(cfg, stub(status, 'nope'));
      const err = (await provider.search('x', { country: 'gb', count: 5 }).catch((e: unknown) => e)) as SearchProviderError;
      expect(err.status).toBe(status);
      expect(err.retryable).toBe(retryable);
    }
  });

  it('turns a network failure into a retryable status 0 error that never carries the key', async () => {
    const failing = (async () => {
      throw new Error(`connect failed for header ${KEY}`);
    }) as unknown as typeof fetch;
    const provider = createBraveProvider(cfg, failing);
    const err = (await provider.search('x', { country: 'gb', count: 5 }).catch((e: unknown) => e)) as SearchProviderError;
    expect(err).toBeInstanceOf(SearchProviderError);
    expect(err.status).toBe(0);
    expect(err.retryable).toBe(true);
    expect(err.message).not.toContain(KEY);
  });

  it('turns a reply that is not JSON into a SearchProviderError', async () => {
    const provider = createBraveProvider(cfg, stub(200, '<html>oops</html>'));
    const err = await provider.search('x', { country: 'gb', count: 5 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SearchProviderError);
  });

  it('exposes its name and a per-call price from the dated entry in docs/providers.md', () => {
    const provider = createBraveProvider(cfg, stub(200, {}));
    expect(provider.name).toBe('brave');
    expect(provider.usdPerCall).toBe(BRAVE_USD_PER_CALL);
    expect(BRAVE_USD_PER_CALL).toBe(0.005);
  });

  it('refuses to be built without a key', () => {
    expect(() => createBraveProvider({ braveKey: '' } as Config, stub(200, {}))).toThrow(/BRAVE_SEARCH_API_KEY/);
  });
});

describe('createBraveProvider and redirects', () => {
  it('asks for redirect: error, so a redirect can never carry the key header to another host', async () => {
    let init: RequestInit | undefined;
    const fetchImpl = (async (_input: unknown, i?: RequestInit) => {
      init = i;
      return new Response(JSON.stringify({ web: { results: [] } }), { status: 200 });
    }) as typeof fetch;
    await createBraveProvider(cfg, fetchImpl).search('q', { country: 'gb', count: 1 });
    expect(init?.redirect).toBe('error');
  });

  it('does not follow a 302 (real fetch against a local server): the second host is never called and the search fails', async () => {
    const hits: string[] = [];
    const server: Server = createServer((req, res) => {
      hits.push(`${req.url} token=${String(req.headers['x-subscription-token'])}`);
      if (req.url?.startsWith('/search')) res.writeHead(302, { location: '/elsewhere' }).end();
      else res.writeHead(200, { 'content-type': 'application/json' }).end('{"web":{"results":[]}}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      // Only the address is swapped; the options Brave's client passes are used as they are by the real fetch.
      const toLocal = ((_input: unknown, init?: RequestInit) => fetch(`${base}/search`, init)) as typeof fetch;
      await expect(createBraveProvider(cfg, toLocal).search('q', { country: 'gb', count: 1 })).rejects.toBeInstanceOf(SearchProviderError);
      expect(hits).toEqual([`/search token=${KEY}`]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
