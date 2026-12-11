import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGitHubSource } from '../src/sources/github.js';
import type { Query, QueryAngle } from '../src/types.js';

const q = (text: string, angle: QueryAngle = 'job'): Query => ({ text, angle });

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function repo(fullName: string, extra: Record<string, unknown> = {}) {
  const name = fullName.split('/')[1] as string;
  return {
    full_name: fullName,
    name,
    html_url: `https://github.com/${fullName}`,
    homepage: null,
    description: `${name} is an invented test repository.`,
    stargazers_count: 12,
    ...extra,
  };
}

type Stub = typeof fetch;
interface Call {
  url: URL;
  init: RequestInit | undefined;
  at: number;
}

function stubFetch(handler: (url: URL, call: number) => Response | Promise<Response>): { fetchImpl: Stub; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: Parameters<Stub>[0], init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    calls.push({ url, init, at: Date.now() });
    return handler(url, calls.length);
  }) as Stub;
  return { fetchImpl, calls };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

async function run<T>(promise: Promise<T>): Promise<T> {
  await vi.runAllTimersAsync();
  return promise;
}

const ok = (...items: unknown[]) => json({ total_count: items.length, items });

describe('createGitHubSource', () => {
  it('is a source with id github that is not main', () => {
    const source = createGitHubSource(undefined, stubFetch(() => ok()).fetchImpl);
    expect(source.id).toBe('github');
    expect(source.main).toBe(false);
  });

  it('uses the repository homepage as the hit url when one is set, else the repository address', async () => {
    const { fetchImpl } = stubFetch(() =>
      ok(repo('someone/spokebook', { homepage: 'https://spokebook.example/' }), repo('someone/chainlog')),
    );
    const result = await run(createGitHubSource(undefined, fetchImpl).search([q('bike repair booking')], 'gb'));
    expect(result.unavailable).toBeUndefined();
    expect(result.hits).toEqual([
      {
        title: 'someone/spokebook',
        url: 'https://spokebook.example/',
        snippet: 'spokebook is an invented test repository.',
        source: 'github',
        query: 'bike repair booking',
      },
      {
        title: 'someone/chainlog',
        url: 'https://github.com/someone/chainlog',
        snippet: 'chainlog is an invented test repository.',
        source: 'github',
        query: 'bike repair booking',
      },
    ]);
  });

  it('adds https:// to a homepage written without a scheme, and ignores one that is not a public web address', async () => {
    const { fetchImpl } = stubFetch(() =>
      ok(
        repo('a/bare', { homepage: 'bare.example/app' }),
        repo('a/script', { homepage: 'javascript:alert(1)' }),
        repo('a/local', { homepage: 'http://localhost:3000/' }),
        repo('a/private', { homepage: 'http://10.0.0.5/' }),
        repo('a/blank', { homepage: '   ' }),
        repo('a/junk', { homepage: 'not a url at all' }),
      ),
    );
    const result = await run(createGitHubSource(undefined, fetchImpl).search([q('x')], 'gb'));
    expect(result.hits.map((h) => h.url)).toEqual([
      'https://bare.example/app',
      'https://github.com/a/script',
      'https://github.com/a/local',
      'https://github.com/a/private',
      'https://github.com/a/blank',
      'https://github.com/a/junk',
    ]);
  });

  it('treats a homepage on a registry, docs or user-pages host as no homepage, so two such repos stay two candidates', async () => {
    const { fetchImpl } = stubFetch(() =>
      ok(
        repo('a/one', { homepage: 'https://pypi.org/project/one/' }),
        repo('a/two', { homepage: 'https://pypi.org/project/two' }),
        repo('b/x', { homepage: 'https://b.github.io/x' }),
        repo('c/y', { homepage: 'https://www.npmjs.com/package/y' }),
        repo('d/z', { homepage: 'https://crates.io/crates/z' }),
        repo('e/w', { homepage: 'https://pkg.go.dev/example.com/w' }),
        repo('f/v', { homepage: 'https://v.readthedocs.io/en/latest/' }),
        repo('g/u', { homepage: 'https://docs.rs/u' }),
        repo('h/t', { homepage: 'https://hub.docker.com/r/h/t' }),
        repo('i/real', { homepage: 'https://realproduct.example/' }),
      ),
    );
    const result = await run(createGitHubSource(undefined, fetchImpl).search([q('x')], 'gb'));
    expect(result.hits.map((h) => h.url)).toEqual([
      'https://github.com/a/one',
      'https://github.com/a/two',
      'https://github.com/b/x',
      'https://github.com/c/y',
      'https://github.com/d/z',
      'https://github.com/e/w',
      'https://github.com/f/v',
      'https://github.com/g/u',
      'https://github.com/h/t',
      'https://realproduct.example/',
    ]);
  });

  it('skips an item with no usable address and de-duplicates by address across queries, the first query keeping the credit', async () => {
    const { fetchImpl } = stubFetch(() => ok(repo('a/one'), { full_name: 'broken' }, 'not an object', repo('a/two')));
    const result = await run(createGitHubSource(undefined, fetchImpl).search([q('first'), q('second')], 'gb'));
    expect(result.hits.map((h) => [h.url, h.query])).toEqual([
      ['https://github.com/a/one', 'first'],
      ['https://github.com/a/two', 'first'],
    ]);
    expect(result.perQuery).toHaveLength(2);
    expect(result.perQuery[1]?.hits).toHaveLength(2);
  });

  it('sends only job, app-for, user-wording and broadened queries: the others are not repository searches', async () => {
    const { fetchImpl, calls } = stubFetch(() => ok());
    const queries: Query[] = [
      q('a job', 'job'),
      q('an audience', 'audience'),
      q('an alternative', 'alternative-to'),
      q('an app for', 'app-for'),
      q('a country', 'country'),
      q('the idea as written', 'user-wording'),
      q('shorter', 'broadened'),
    ];
    const result = await run(createGitHubSource(undefined, fetchImpl).search(queries, 'gb'));
    expect(calls.map((c) => c.url.searchParams.get('q'))).toEqual(['a job', 'an app for', 'the idea as written', 'shorter']);
    expect(result.calls).toBe(4);
    expect(result.perQuery.map((p) => p.query)).toEqual(['a job', 'an app for', 'the idea as written', 'shorter']);
  });

  it('makes no call and reports nothing unavailable when no query is a repository search', async () => {
    const { fetchImpl, calls } = stubFetch(() => ok());
    const result = await run(createGitHubSource(undefined, fetchImpl).search([q('who', 'audience'), q('where', 'country')], 'gb'));
    expect(calls).toHaveLength(0);
    expect(result).toEqual({ hits: [], calls: 0, perQuery: [] });
  });

  it('asks for repositories sorted by stars on api.github.com, with the headers GitHub asks for and no credential without a token', async () => {
    const { fetchImpl, calls } = stubFetch(() => ok());
    await run(createGitHubSource(undefined, fetchImpl).search([q('bike repair booking')], 'gb'));
    const call = calls[0] as Call;
    expect(call.url.origin + call.url.pathname).toBe('https://api.github.com/search/repositories');
    expect(call.url.searchParams.get('q')).toBe('bike repair booking');
    expect(call.url.searchParams.get('sort')).toBe('stars');
    expect(call.url.searchParams.get('per_page')).toBe('10');
    const headers = new Headers(call.init?.headers);
    expect(headers.get('accept')).toBe('application/vnd.github+json');
    expect(headers.get('x-github-api-version')).toBe('2022-11-28');
    expect(headers.get('user-agent')).toMatch(/^someone-built-it\//);
    expect(headers.has('authorization')).toBe(false);
    // A redirect could carry the request to another host.
    expect(call.init?.redirect).toBe('error');
  });

  it('sends the token as a bearer credential when one is given, and never puts it in a hit or a failure reason', async () => {
    const token = 'ghp_canary_token_0123456789';
    const good = stubFetch(() => ok(repo('a/one')));
    const result = await run(createGitHubSource(token, good.fetchImpl).search([q('x')], 'gb'));
    expect(new Headers(good.calls[0]?.init?.headers).get('authorization')).toBe(`Bearer ${token}`);
    expect(JSON.stringify(result)).not.toContain(token);

    const bad = stubFetch(() => {
      throw new Error(`socket closed while sending Authorization: Bearer ${token}`);
    });
    const failed = await run(createGitHubSource(token, bad.fetchImpl).search([q('x')], 'gb'));
    expect(failed.unavailable).toBeDefined();
    expect(JSON.stringify(failed)).not.toContain(token);
  });

  it('cuts a query to the 256 characters GitHub accepts', async () => {
    const { fetchImpl, calls } = stubFetch(() => ok());
    await run(createGitHubSource(undefined, fetchImpl).search([q('word '.repeat(80))], 'gb'));
    expect((calls[0]?.url.searchParams.get('q') ?? '').length).toBeLessThanOrEqual(256);
  });

  describe('rate limits and errors (Review Focus 1)', () => {
    it('reports the source unavailable on a 403 with x-ratelimit-remaining 0, stops, and names the reset time and the token', async () => {
      const { fetchImpl, calls } = stubFetch(() =>
        json({ message: 'API rate limit exceeded' }, 403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1796985600' }),
      );
      const result = await run(createGitHubSource(undefined, fetchImpl).search([q('one'), q('two'), q('three')], 'gb'));
      expect(result.hits).toEqual([]);
      expect(result.unavailable).toMatch(/^github: /);
      expect(result.unavailable).toContain('rate limit');
      expect(result.unavailable).toContain('2026-12-11T10:40:00.000Z');
      expect(result.unavailable).toContain('GITHUB_TOKEN');
      expect(calls).toHaveLength(1);
      expect(result.calls).toBe(1);
    });

    it('does not suggest a token to a caller who already has one', async () => {
      const { fetchImpl } = stubFetch(() => json({ message: 'rate limit' }, 429, { 'x-ratelimit-remaining': '0' }));
      const result = await run(createGitHubSource('tok', fetchImpl).search([q('one')], 'gb'));
      expect(result.unavailable).toContain('429');
      expect(result.unavailable).not.toContain('GITHUB_TOKEN');
    });

    it('treats a secondary rate limit (403 with retry-after) and a rejected token (401) as the end of the source', async () => {
      for (const res of [() => json({ message: 'secondary rate limit' }, 403, { 'retry-after': '60' }), () => json({ message: 'Bad credentials' }, 401)]) {
        const { fetchImpl, calls } = stubFetch(res);
        const result = await run(createGitHubSource('tok', fetchImpl).search([q('one'), q('two')], 'gb'));
        expect(result.unavailable).toMatch(/^github: /);
        expect(calls).toHaveLength(1);
      }
    });

    it('keeps the hits it has and stops sending when a reply says no requests remain', async () => {
      const { fetchImpl, calls } = stubFetch(() => json({ items: [repo('a/one')] }, 200, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1796985600' }));
      const result = await run(createGitHubSource(undefined, fetchImpl).search([q('one'), q('two')], 'gb'));
      expect(calls).toHaveLength(1);
      expect(result.hits.map((h) => h.url)).toEqual(['https://github.com/a/one']);
      expect(result.unavailable).toContain('github: 1 of 2 searches not run');
      expect(result.unavailable).toContain('rate limit');
    });

    it('carries on past one failed query (a 422 on a query GitHub cannot parse) and says how many failed', async () => {
      const { fetchImpl } = stubFetch((url) => (url.searchParams.get('q') === 'bad' ? json({ message: 'Validation Failed' }, 422) : ok(repo('a/one'))));
      const result = await run(createGitHubSource(undefined, fetchImpl).search([q('bad'), q('good')], 'gb'));
      expect(result.hits).toHaveLength(1);
      expect(result.unavailable).toBe('github: 1 of 2 searches failed (422)');
      expect(result.perQuery[0]?.error).toBe('422');
    });

    it('stops after three failures in a row, and reports a reply that is not JSON as a failure', async () => {
      const { fetchImpl, calls } = stubFetch(() => new Response('<html>oops</html>', { status: 200 }));
      const result = await run(createGitHubSource(undefined, fetchImpl).search([q('1'), q('2'), q('3'), q('4'), q('5')], 'gb'));
      expect(calls).toHaveLength(3);
      expect(result.unavailable).toContain('reply was not valid JSON');
    });

    it('says how many searches never ran when a fatal error stops the source part way', async () => {
      const queries = ['1', '2', '3', '4', '5', '6', '7', '8'].map((n) => q(n));
      const { fetchImpl, calls } = stubFetch((_url, call) => (call < 3 ? ok(repo(`a/r${call}`)) : json({ message: 'rate limit' }, 403, { 'x-ratelimit-remaining': '0' })));
      const result = await run(createGitHubSource('tok', fetchImpl).search(queries, 'gb'));
      expect(calls).toHaveLength(3);
      expect(result.unavailable).toBe('github: 1 of 8 searches failed, 5 not run (403 rate limit reached)');
    });

    it('says how many searches never ran when three failures in a row stop the source', async () => {
      const { fetchImpl } = stubFetch((_url, call) => (call === 1 ? ok(repo('a/one')) : json({ message: 'Validation Failed' }, 422)));
      const result = await run(createGitHubSource(undefined, fetchImpl).search(['1', '2', '3', '4', '5', '6'].map((n) => q(n)), 'gb'));
      expect(result.unavailable).toBe('github: 3 of 6 searches failed, 2 not run (422)');
    });

    it('names the searches that did not run even when no hit was found', async () => {
      const { fetchImpl } = stubFetch(() => json({ message: 'Bad credentials' }, 401));
      const result = await run(createGitHubSource('tok', fetchImpl).search([q('one'), q('two'), q('three')], 'gb'));
      expect(result.unavailable).toBe('github: 401 the GITHUB_TOKEN was rejected (2 of 3 searches not run)');
    });

    it('treats a reply over the size cap as a failed query, not something to buffer (declared and streamed)', async () => {
      const big = 'x'.repeat(2 * 1024 * 1024);
      const declared = new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'content-length': String(big.length) } });
      const streamed = new Response(JSON.stringify({ items: [], pad: big }), { status: 200 });
      for (const res of [declared, streamed]) {
        const { fetchImpl } = stubFetch(() => res);
        const result = await run(createGitHubSource(undefined, fetchImpl).search([q('one')], 'gb'));
        expect(result.hits).toEqual([]);
        expect(result.unavailable).toBe('github: reply was too large');
      }
    });

    it('reports a network error as unavailable instead of throwing', async () => {
      const { fetchImpl } = stubFetch(() => {
        throw new TypeError('fetch failed');
      });
      const result = await run(createGitHubSource(undefined, fetchImpl).search([q('one')], 'gb'));
      expect(result.unavailable).toBe('github: fetch failed');
    });
  });

  describe('spacing', () => {
    it('spaces calls 6.5 seconds apart without a token (limit: 10 a minute) and 2.5 seconds with one (limit: 30 a minute)', async () => {
      for (const [token, gap] of [[undefined, 6500], ['tok', 2500]] as const) {
        const { fetchImpl, calls } = stubFetch(() => ok());
        await run(createGitHubSource(token, fetchImpl).search([q('a'), q('b'), q('c'), q('d')], 'gb'));
        expect(calls).toHaveLength(4);
        for (let i = 1; i < calls.length; i++) expect((calls[i] as Call).at - (calls[i - 1] as Call).at).toBeGreaterThanOrEqual(gap);
        // At most `limit` calls fall in any 60 second window.
        const limit = token ? 30 : 10;
        expect(60_000 / gap).toBeLessThanOrEqual(limit);
      }
    });

    it('carries the spacing across search() calls (the broadened retry calls the source a second time)', async () => {
      const { fetchImpl, calls } = stubFetch(() => ok());
      const source = createGitHubSource(undefined, fetchImpl);
      await run(source.search([q('a')], 'gb'));
      await run(source.search([q('b')], 'gb'));
      expect((calls[1] as Call).at - (calls[0] as Call).at).toBeGreaterThanOrEqual(6500);
    });
  });

  it('with no fetch given, goes through the guarded fetch (a dispatcher is attached) and only to api.github.com', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => ok(repo('a/one')));
    try {
      const result = await run(createGitHubSource('tok').search([q('x')], 'gb'));
      expect(result.hits).toHaveLength(1);
      expect(spy).toHaveBeenCalledTimes(1);
      const [input, init] = spy.mock.calls[0] as [URL | string, (RequestInit & { dispatcher?: unknown }) | undefined];
      expect(new URL(String(input)).hostname).toBe('api.github.com');
      expect(init?.dispatcher).toBeDefined();
    } finally {
      spy.mockRestore();
    }
  });
});
