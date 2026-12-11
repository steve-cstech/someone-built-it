import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { USER_AGENT } from '../src/config.js';
import { packagePath } from '../src/paths.js';
import { PageCache } from '../src/sources/cache.js';
import { fetchPage } from '../src/sources/fetch.js';
import { createRobotsCache, isAllowed } from '../src/sources/robots.js';

const UA = 'someone-built-it/9.9.9 (+https://example.org/repo)';

interface Seen {
  url: string;
  headers: Record<string, string>;
  redirect?: string;
}

type Route = (url: URL, init: RequestInit | undefined) => Response | Promise<Response>;

/** A stub fetch: routes by "origin+pathname"; anything unrouted is a 404. Never touches the network. */
function stubFetch(routes: Record<string, Route | Response>, seen: Seen[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    seen.push({ url: url.href, headers: (init?.headers ?? {}) as Record<string, string>, redirect: init?.redirect });
    const route = routes[url.origin + url.pathname];
    if (!route) return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } });
    return typeof route === 'function' ? route(url, init) : route.clone();
  }) as typeof fetch;
}

function html(body: string, init: ResponseInit = {}): Response {
  return new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, ...init });
}

const FILLER = 'This page describes a small product for people who track their running habits every single week. '.repeat(3);

let cacheDir: string;
let cache: PageCache;
beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), 'sbi-fetch-'));
  cache = new PageCache(cacheDir);
});
afterEach(() => {
  rmSync(cacheDir, { recursive: true, force: true });
});

function opts(fetchImpl: typeof fetch, extra: Partial<Parameters<typeof fetchPage>[1]> = {}) {
  return { cache, userAgent: UA, timeoutMs: 2000, maxBytes: 1_000_000, fetchImpl, ...extra };
}

describe('fetchPage: loading an HTML page', () => {
  it('returns title, visible text and absolute links', async () => {
    const page = html(`<!doctype html><html><head><title>  Run   Habits </title>
      <style>.x{color:red}</style><script>var secret = "not visible";</script></head>
      <body><h1>Run Habits</h1><p>First paragraph.</p><p>Second   paragraph
      with   spaces.</p><script>alert(1)</script>
      <a href="/pricing">Pricing</a> <a href="https://other.com/x?y=1">Other</a>
      <a href="mailto:hi@a.com">Mail</a> <a href="javascript:void(0)">JS</a> <a href="/pricing">Again</a>
      <p>${FILLER}</p></body></html>`);
    const result = await fetchPage('https://a.com/x', opts(stubFetch({ 'https://a.com/robots.txt': new Response('', { status: 404 }), 'https://a.com/x': page })));
    expect(result.status).toBe(200);
    expect(result.empty).toBe(false);
    expect(result.fromCache).toBe(false);
    expect(result.url).toBe('https://a.com/x');
    expect(result.finalUrl).toBe('https://a.com/x');
    expect(result.title).toBe('Run Habits');
    expect(result.text).toContain('Run Habits First paragraph. Second paragraph with spaces.');
    expect(result.text).not.toContain('alert');
    expect(result.text).not.toContain('not visible');
    expect(result.text).not.toContain('color:red');
    expect(result.text).not.toMatch(/\s{2,}/);
    expect(result.links).toEqual(['https://a.com/pricing', 'https://other.com/x?y=1']);
    expect(new Date(result.fetchedAt).toString()).not.toBe('Invalid Date');
  });

  it('resolves links against the final address after a redirect and against a base tag', async () => {
    const seen: Seen[] = [];
    const impl = stubFetch(
      {
        'https://a.com/robots.txt': new Response('', { status: 404 }),
        'https://b.com/robots.txt': new Response('', { status: 404 }),
        'https://a.com/old': new Response(null, { status: 301, headers: { location: 'https://b.com/docs/new' } }),
        'https://b.com/docs/new': html(`<html><body><a href="pricing">P</a><p>${FILLER}</p></body></html>`),
      },
      seen,
    );
    const result = await fetchPage('https://a.com/old', opts(impl));
    expect(result.url).toBe('https://a.com/old');
    expect(result.finalUrl).toBe('https://b.com/docs/new');
    expect(result.links).toEqual(['https://b.com/docs/pricing']);
    const pageCalls = seen.filter((s) => !s.url.endsWith('/robots.txt'));
    expect(pageCalls).toHaveLength(2);
    expect(pageCalls.every((s) => s.redirect === 'manual')).toBe(true);

    const withBase = html(`<html><head><base href="https://cdn.example/app/"></head><body><a href="go">G</a><p>${FILLER}</p></body></html>`);
    const r2 = await fetchPage('https://c.com/', opts(stubFetch({ 'https://c.com/': withBase })));
    expect(r2.links).toEqual(['https://cdn.example/app/go']);
  });

  it('sends the honest user agent and asks for html', async () => {
    const seen: Seen[] = [];
    await fetchPage('https://a.com/x', opts(stubFetch({ 'https://a.com/x': html(FILLER) }, seen)));
    const pageCall = seen.find((s) => s.url === 'https://a.com/x')!;
    expect(pageCall.headers['User-Agent']).toBe(UA);
    expect(pageCall.headers['Accept']).toContain('text/html');
  });

  it('marks a page with under 200 characters of text as empty but keeps the text', async () => {
    const result = await fetchPage('https://a.com/spa', opts(stubFetch({ 'https://a.com/spa': html('<html><title>App</title><body><div id="root">Loading</div></body></html>') })));
    expect(result.status).toBe(200);
    expect(result.empty).toBe(true);
    expect(result.text).toBe('Loading');
    expect(result.title).toBe('App');
  });

  it('marks only a parsed HTML body with little text as thin (the one kind of page a browser could improve)', async () => {
    const thin = await fetchPage('https://a.com/spa', opts(stubFetch({ 'https://a.com/spa': html('<html><body><div id="root">Loading</div></body></html>') })));
    expect(thin).toMatchObject({ empty: true, thin: true });
    const full = await fetchPage('https://a.com/full', opts(stubFetch({ 'https://a.com/full': html(`<html><body>${FILLER}</body></html>`) })));
    expect(full.thin).toBeUndefined();
    const pdf = new Response('%PDF-1.7 x', { status: 200, headers: { 'content-type': 'application/pdf' } });
    expect((await fetchPage('https://a.com/a.pdf', opts(stubFetch({ 'https://a.com/a.pdf': pdf })))).thin).toBeUndefined();
    const big = html(`<html><body>${'word '.repeat(5000)}</body></html>`);
    expect((await fetchPage('https://a.com/big', opts(stubFetch({ 'https://a.com/big': big }), { maxBytes: 10_000 }))).thin).toBeUndefined();
    expect((await fetchPage('https://a.com/gone', opts(stubFetch({})))).thin).toBeUndefined();
  });

  it('keeps the thin mark when the page comes back from the cache', async () => {
    const impl = stubFetch({ 'https://a.com/spa2': html('<html><body><div id="root">Loading</div></body></html>') });
    await fetchPage('https://a.com/spa2', opts(impl));
    const again = await fetchPage('https://a.com/spa2', opts(impl));
    expect(again).toMatchObject({ fromCache: true, thin: true });
  });

  it('serves a second call for the same address from the cache without fetching again', async () => {
    const seen: Seen[] = [];
    const impl = stubFetch({ 'https://a.com/x': html(`<html><body>${FILLER}</body></html>`) }, seen);
    const first = await fetchPage('https://a.com/x', opts(impl));
    const callsAfterFirst = seen.length;
    const second = await fetchPage('https://www.a.com/x/', opts(impl));
    expect(seen).toHaveLength(callsAfterFirst);
    expect(first.fromCache).toBe(false);
    expect(second.fromCache).toBe(true);
    expect(second.text).toBe(first.text);
  });
});

describe('fetchPage: pages that cannot be used never throw (Review Focus 3)', () => {
  it('returns empty with the status for a 404', async () => {
    const result = await fetchPage('https://a.com/gone', opts(stubFetch({})));
    expect(result).toMatchObject({ empty: true, status: 404, text: '', links: [] });
  });

  it('returns empty for a 500 and does not cache it', async () => {
    let n = 0;
    const impl = stubFetch({
      'https://a.com/flaky': () => (++n === 1 ? new Response('boom', { status: 500, headers: { 'content-type': 'text/html' } }) : html(FILLER)),
    });
    const first = await fetchPage('https://a.com/flaky', opts(impl));
    expect(first).toMatchObject({ empty: true, status: 500 });
    const second = await fetchPage('https://a.com/flaky', opts(impl));
    expect(second).toMatchObject({ empty: false, status: 200, fromCache: false });
  });

  it('returns empty for a PDF', async () => {
    const pdf = new Response('%PDF-1.7 ' + 'x'.repeat(500), { status: 200, headers: { 'content-type': 'application/pdf' } });
    const result = await fetchPage('https://a.com/brochure.pdf', opts(stubFetch({ 'https://a.com/brochure.pdf': pdf })));
    expect(result).toMatchObject({ empty: true, status: 200, text: '', links: [] });
  });

  it('returns empty for an image and for a missing content type', async () => {
    const png = new Response('PNG', { status: 200, headers: { 'content-type': 'image/png' } });
    const bare = new Response(FILLER, { status: 200 });
    bare.headers.delete('content-type');
    const impl = stubFetch({ 'https://a.com/i.png': png, 'https://a.com/bare': bare });
    expect((await fetchPage('https://a.com/i.png', opts(impl))).empty).toBe(true);
    expect((await fetchPage('https://a.com/bare', opts(impl))).empty).toBe(true);
  });

  it('returns empty when the body is over maxBytes, streamed or declared', async () => {
    const big = html(`<html><body>${'word '.repeat(5000)}</body></html>`);
    const declared = html('<html><body>x</body></html>', { headers: { 'content-type': 'text/html', 'content-length': '99999999' } });
    const impl = stubFetch({ 'https://a.com/big': big, 'https://a.com/declared': declared });
    const r1 = await fetchPage('https://a.com/big', opts(impl, { maxBytes: 10_000 }));
    expect(r1).toMatchObject({ empty: true, status: 200, text: '' });
    const r2 = await fetchPage('https://a.com/declared', opts(impl, { maxBytes: 10_000 }));
    expect(r2).toMatchObject({ empty: true, status: 200, text: '' });
  });

  it('returns status 0 for a network error', async () => {
    // robots.txt answers 404 (no rules), so the network error is the page's own.
    const impl = (async (input: string | URL | Request) => {
      if (String(input).endsWith('/robots.txt')) return new Response('', { status: 404 });
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    expect(await fetchPage('https://a.com/x', opts(impl))).toMatchObject({ empty: true, status: 0 });
  });

  it('returns status 0 for a timeout', async () => {
    const impl = ((input: unknown, init?: RequestInit) =>
      new Promise((resolve, reject) => {
        // robots.txt answers 404 (no rules), so the timeout is the page's own.
        if (String(input).endsWith('/robots.txt')) return resolve(new Response('', { status: 404 }));
        // Like real fetch: an already-aborted signal rejects at once.
        if (init?.signal?.aborted) reject(init.signal.reason);
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
      })) as unknown as typeof fetch;
    const started = Date.now();
    const result = await fetchPage('https://a.com/slow', opts(impl, { timeoutMs: 30 }));
    expect(result).toMatchObject({ empty: true, status: 0 });
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('returns status 0 for a redirect loop', async () => {
    const impl = stubFetch({
      'https://a.com/robots.txt': new Response('', { status: 404 }),
      'https://a.com/a': new Response(null, { status: 302, headers: { location: '/b' } }),
      'https://a.com/b': new Response(null, { status: 302, headers: { location: '/a' } }),
    });
    expect(await fetchPage('https://a.com/a', opts(impl))).toMatchObject({ empty: true, status: 0 });
  });

  it('returns status 0 for an address that is not http or https, without fetching', async () => {
    const seen: Seen[] = [];
    const impl = stubFetch({}, seen);
    for (const url of ['ftp://a.com/file', 'mailto:hi@a.com', 'not a url', '']) {
      expect(await fetchPage(url, opts(impl))).toMatchObject({ empty: true, status: 0 });
    }
    expect(seen).toHaveLength(0);
  });

  it('does not throw when the cache directory cannot be written', async () => {
    const blocked = new PageCache(join(cacheDir, 'file-not-dir', 'x'));
    // Make the parent a file so mkdir fails.
    writeFileSync(join(cacheDir, 'file-not-dir'), 'x');
    const result = await fetchPage('https://a.com/x', { ...opts(stubFetch({ 'https://a.com/x': html(FILLER) })), cache: blocked });
    expect(result).toMatchObject({ empty: false, status: 200 });
  });
});

describe('fetchPage: robots.txt', () => {
  const robots = (body: string) => new Response(body, { status: 200, headers: { 'content-type': 'text/plain' } });

  it('returns status -1 for a disallowed page and never fetches it', async () => {
    const seen: Seen[] = [];
    const impl = stubFetch(
      { 'https://a.com/robots.txt': robots('User-agent: *\nDisallow: /private'), 'https://a.com/private/page': html(FILLER) },
      seen,
    );
    const result = await fetchPage('https://a.com/private/page', opts(impl));
    expect(result).toMatchObject({ empty: true, status: -1, text: '', links: [] });
    expect(seen.map((s) => s.url)).toEqual(['https://a.com/robots.txt']);
  });

  it('does not cache a robots block', async () => {
    const seen: Seen[] = [];
    const impl = stubFetch({ 'https://a.com/robots.txt': robots('User-agent: *\nDisallow: /'), 'https://a.com/x': html(FILLER) }, seen);
    await fetchPage('https://a.com/x', opts(impl));
    expect(cache.get('https://a.com/x')).toBeUndefined();
  });

  it('obeys a group written for this tool by name', async () => {
    const impl = stubFetch({
      'https://a.com/robots.txt': robots('User-agent: someone-built-it\nDisallow: /\n\nUser-agent: *\nAllow: /'),
      'https://a.com/x': html(FILLER),
    });
    expect(await fetchPage('https://a.com/x', opts(impl))).toMatchObject({ status: -1, empty: true });
  });

  it('allows a page when robots.txt is missing (4xx: no rules, RFC 9309 2.3.1.3)', async () => {
    const missing = stubFetch({ 'https://a.com/x': html(FILLER) });
    expect((await fetchPage('https://a.com/x', opts(missing))).status).toBe(200);

    const gone = stubFetch({ 'https://d.com/robots.txt': new Response('x', { status: 410 }), 'https://d.com/x': html(FILLER) });
    expect((await fetchPage('https://d.com/x', opts(gone))).status).toBe(200);
  });

  it('does not open a page when robots.txt answers 5xx or cannot be reached (RFC 9309 2.3.1.4: assume complete disallow)', async () => {
    const UNREADABLE = 'not opened: robots.txt could not be read (server error or unreachable), so the site counts as disallowed';
    const seen: Seen[] = [];
    const serverError = stubFetch({ 'https://b.com/robots.txt': new Response('x', { status: 503 }), 'https://b.com/x': html(FILLER) }, seen);
    expect(await fetchPage('https://b.com/x', opts(serverError))).toMatchObject({ status: -1, empty: true, reason: UNREADABLE });
    expect(seen.map((s) => s.url)).toEqual(['https://b.com/robots.txt']);

    const broken = (async (input: string | URL | Request) => {
      if (String(input).endsWith('/robots.txt')) throw new TypeError('socket hang up');
      return html(FILLER);
    }) as unknown as typeof fetch;
    expect(await fetchPage('https://c.com/x', opts(broken))).toMatchObject({ status: -1, empty: true, reason: UNREADABLE });
  });

  it('fetches robots.txt once per host for the run', async () => {
    const seen: Seen[] = [];
    const impl = stubFetch(
      { 'https://a.com/robots.txt': robots('User-agent: *\nDisallow: /nope'), 'https://a.com/1': html(FILLER), 'https://a.com/2': html(FILLER) },
      seen,
    );
    await fetchPage('https://a.com/1', opts(impl));
    await fetchPage('https://a.com/2', opts(impl));
    await fetchPage('https://a.com/nope', opts(impl));
    expect(seen.filter((s) => s.url.endsWith('/robots.txt'))).toHaveLength(1);
  });

  it('shares one robots fetch between concurrent requests to the same host', async () => {
    const seen: Seen[] = [];
    const impl = stubFetch(
      { 'https://a.com/robots.txt': robots(''), 'https://a.com/1': html(FILLER), 'https://a.com/2': html(FILLER), 'https://a.com/3': html(FILLER) },
      seen,
    );
    await Promise.all(['1', '2', '3'].map((p) => fetchPage(`https://a.com/${p}`, opts(impl))));
    expect(seen.filter((s) => s.url.endsWith('/robots.txt'))).toHaveLength(1);
  });

  it('checks robots.txt again for a redirect to another host', async () => {
    const impl = stubFetch({
      'https://a.com/robots.txt': robots(''),
      'https://b.com/robots.txt': robots('User-agent: *\nDisallow: /'),
      'https://a.com/go': new Response(null, { status: 302, headers: { location: 'https://b.com/landing' } }),
      'https://b.com/landing': html(FILLER),
    });
    const result = await fetchPage('https://a.com/go', opts(impl));
    expect(result).toMatchObject({ empty: true, status: -1 });
    expect(result.finalUrl).toBe('https://b.com/landing');
  });
});

describe('isAllowed', () => {
  it('reads robots.txt from the origin of the address with the user agent', async () => {
    const seen: Seen[] = [];
    const impl = stubFetch({ 'https://a.com/robots.txt': new Response('User-agent: *\nDisallow: /admin', { status: 200 }) }, seen);
    const robotsCache = createRobotsCache();
    expect(await isAllowed('https://a.com/admin/x?y=1', UA, impl, robotsCache)).toBe(false);
    expect(await isAllowed('https://a.com/pricing', UA, impl, robotsCache)).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe('https://a.com/robots.txt');
    expect(seen[0]!.headers['User-Agent']).toBe(UA);
  });

  it('keeps separate answers per host and per port', async () => {
    const impl = stubFetch({
      'https://a.com/robots.txt': new Response('User-agent: *\nDisallow: /', { status: 200 }),
      'https://b.com/robots.txt': new Response('User-agent: *\nAllow: /', { status: 200 }),
    });
    expect(await isAllowed('https://a.com/x', UA, impl)).toBe(false);
    expect(await isAllowed('https://b.com/x', UA, impl)).toBe(true);
  });

  it('treats an address it cannot parse as not allowed', async () => {
    expect(await isAllowed('not a url', UA, stubFetch({}))).toBe(false);
  });
});

describe('USER_AGENT', () => {
  it('names the tool, its version and its homepage, read from package.json', () => {
    const pkg = JSON.parse(readFileSync(packagePath('package.json'), 'utf8')) as { version: string; homepage: string };
    expect(USER_AGENT).toBe(`someone-built-it/${pkg.version} (+${pkg.homepage})`);
    expect(USER_AGENT).toMatch(/^someone-built-it\/\d+\.\d+\.\d+ \(\+https?:\/\/\S+\)$/);
  });
});
