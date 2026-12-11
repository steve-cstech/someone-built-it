import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PageCache } from '../src/sources/cache.js';
import { fetchPage } from '../src/sources/fetch.js';
import { createGuardedFetch, PrivateAddressError, REFUSAL_REASON, type Resolver } from '../src/sources/netguard.js';
import { createRobotsCache, isAllowed } from '../src/sources/robots.js';

const UA = 'someone-built-it/9.9.9 (+https://example.org/repo)';
const FILLER = 'This page describes a small product for people who track their running habits every single week. '.repeat(3);

interface Seen {
  url: string;
  redirect?: string;
}
type Route = (url: URL, init: RequestInit | undefined) => Response | Promise<Response>;

function stubFetch(routes: Record<string, Route | Response>, seen: Seen[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    seen.push({ url: url.href, redirect: init?.redirect });
    const route = routes[url.origin + url.pathname];
    if (!route) return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } });
    return typeof route === 'function' ? route(url, init) : route.clone();
  }) as typeof fetch;
}

function html(body: string): Response {
  return new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
}
function redirect(to: string, status = 302): Response {
  return new Response(null, { status, headers: { location: to } });
}
function robots(body: string): Response {
  return new Response(body, { status: 200, headers: { 'content-type': 'text/plain' } });
}

let cacheDir: string;
let cache: PageCache;
beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), 'sbi-ssrf-'));
  cache = new PageCache(cacheDir);
});
afterEach(() => {
  rmSync(cacheDir, { recursive: true, force: true });
});

function opts(fetchImpl: typeof fetch) {
  return { cache, userAgent: UA, timeoutMs: 2000, maxBytes: 1_000_000, fetchImpl };
}

describe('fetchPage refuses private destinations', () => {
  it.each([
    'http://127.0.0.1/admin',
    'http://10.1.2.3/',
    'http://192.168.0.1/',
    'http://172.16.5.5/',
    'http://169.254.169.254/latest/meta-data/',
    'http://100.64.0.9/',
    'http://0.0.0.0/',
    'http://224.0.0.1/',
    'http://[::1]/',
    'http://[fc00::1]/',
    'http://[fe80::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:a9fe:a9fe]/',
    'http://localhost:3000/',
    'http://api.localhost/',
    'http://nas.local/',
    'http://db.internal/',
    'http://2130706433/',
  ])('%s: empty, status 0, a reason, and nothing is requested', async (url) => {
    const seen: Seen[] = [];
    const page = await fetchPage(url, opts(stubFetch({}, seen)));
    expect(page.empty).toBe(true);
    expect(page.status).toBe(0);
    expect(page.reason).toBe(REFUSAL_REASON);
    expect(seen).toEqual([]);
  });

  it.each(['http://169.254.169.254/latest/meta-data/', 'http://10.0.0.1/', 'http://[::1]/', 'http://[::ffff:10.0.0.1]/', 'http://localhost/', 'http://192.168.1.1:8080/x'])(
    'a redirect hop to %s is refused and never followed',
    async (target) => {
      const seen: Seen[] = [];
      const impl = stubFetch({ 'https://a.com/robots.txt': robots(''), 'https://a.com/x': redirect(target), [new URL(target).origin + new URL(target).pathname]: html(FILLER) }, seen);
      const page = await fetchPage('https://a.com/x', opts(impl));
      expect(page.empty).toBe(true);
      expect(page.status).toBe(0);
      expect(page.reason).toBe(REFUSAL_REASON);
      expect(page.finalUrl).toBe(new URL(target).href);
      expect(seen.map((s) => s.url)).toEqual(['https://a.com/robots.txt', 'https://a.com/x']);
    },
  );

  it('refuses a redirect to a private address that comes after several public hops', async () => {
    const seen: Seen[] = [];
    const impl = stubFetch(
      {
        'https://a.com/robots.txt': robots(''),
        'https://b.com/robots.txt': robots(''),
        'https://a.com/1': redirect('https://b.com/2'),
        'https://b.com/2': redirect('http://10.0.0.7/internal'),
      },
      seen,
    );
    const page = await fetchPage('https://a.com/1', opts(impl));
    expect(page.status).toBe(0);
    expect(page.reason).toBe(REFUSAL_REASON);
    expect(seen.some((s) => s.url.includes('10.0.0.7'))).toBe(false);
  });

  it('a name that resolves to a private address is refused at connection time, and the refusal is reported (never thrown)', async () => {
    const impl = (async () => {
      throw new TypeError('fetch failed', { cause: new PrivateAddressError('10.0.0.5') });
    }) as unknown as typeof fetch;
    const page = await fetchPage('https://rebind.example/x', opts(impl));
    expect(page.empty).toBe(true);
    expect(page.status).toBe(0);
    expect(page.reason).toBe(REFUSAL_REASON);
  });

  it('does not cache a refusal', async () => {
    await fetchPage('http://127.0.0.1/', opts(stubFetch({})));
    expect(cache.get('http://127.0.0.1/')).toBeUndefined();
  });

  it('an ordinary network error has no refusal reason', async () => {
    // robots.txt answers 404 (no rules), so the network error is the page's own.
    const impl = (async (input: string | URL | Request) => {
      if (String(input).endsWith('/robots.txt')) return new Response('', { status: 404 });
      throw new TypeError('fetch failed', { cause: new Error('ECONNRESET') });
    }) as unknown as typeof fetch;
    const page = await fetchPage('https://a.com/x', opts(impl));
    expect(page.status).toBe(0);
    expect(page.reason).toBeUndefined();
  });

  it('a public page still loads', async () => {
    const impl = stubFetch({ 'https://a.com/robots.txt': robots(''), 'https://a.com/x': html(FILLER) });
    expect((await fetchPage('https://a.com/x', opts(impl))).status).toBe(200);
  });
});

describe('fetchPage with the real guarded fetch (loopback server, no outside network)', () => {
  let server: Server | undefined;
  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  it('refuses a name that resolves to loopback and never reaches the server, for the page and for robots.txt', async () => {
    const paths: string[] = [];
    server = createServer((req, res) => {
      paths.push(req.url ?? '');
      res.setHeader('content-type', 'text/html');
      res.end(`<html><body>${FILLER}</body></html>`);
    });
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const resolver: Resolver = async () => [{ address: '127.0.0.1', family: 4 }];
    const page = await fetchPage(`http://rebind.example:${port}/x`, opts(createGuardedFetch(resolver)));
    expect(page.status).toBe(0);
    expect(page.empty).toBe(true);
    expect(page.reason).toBe(REFUSAL_REASON);
    expect(paths).toEqual([]);
  });
});

describe('robots.txt fetch is guarded', () => {
  it('does not fetch robots.txt for a private address', async () => {
    const seen: Seen[] = [];
    expect(await isAllowed('http://10.0.0.1/x', UA, stubFetch({}, seen), createRobotsCache())).toBe(true);
    expect(seen).toEqual([]);
  });

  it('reads robots.txt with redirect: manual', async () => {
    const seen: Seen[] = [];
    await isAllowed('https://a.com/x', UA, stubFetch({ 'https://a.com/robots.txt': robots('') }, seen), createRobotsCache());
    expect(seen.map((s) => s.redirect)).toEqual(['manual']);
  });

  it.each(['http://169.254.169.254/robots.txt', 'http://10.0.0.1/robots.txt', 'http://[::1]/robots.txt', 'http://localhost/robots.txt'])(
    'does not follow a robots.txt redirect to %s',
    async (target) => {
      const seen: Seen[] = [];
      const impl = stubFetch({ 'https://a.com/robots.txt': redirect(target), [new URL(target).origin + '/robots.txt']: robots('User-agent: *\nDisallow: /') }, seen);
      // The private robots.txt is never read, so its rules cannot apply: the fetch failed, which counts as allowed.
      expect(await isAllowed('https://a.com/x', UA, impl, createRobotsCache())).toBe(true);
      expect(seen.map((s) => s.url)).toEqual(['https://a.com/robots.txt']);
    },
  );

  it('follows a redirect to another public host and applies its rules', async () => {
    const seen: Seen[] = [];
    const impl = stubFetch(
      { 'https://a.com/robots.txt': redirect('https://www.a.com/robots.txt', 301), 'https://www.a.com/robots.txt': robots('User-agent: *\nDisallow: /x') },
      seen,
    );
    expect(await isAllowed('https://a.com/x', UA, impl, createRobotsCache())).toBe(false);
    expect(seen.map((s) => s.redirect)).toEqual(['manual', 'manual']);
  });

  it('gives up on a robots.txt redirect loop (treated as allowed)', async () => {
    const impl = stubFetch({ 'https://a.com/robots.txt': redirect('https://a.com/robots.txt') });
    expect(await isAllowed('https://a.com/x', UA, impl, createRobotsCache())).toBe(true);
  });

  it('a robots fetch to a name that resolves privately counts as a failed fetch (allowed), without throwing', async () => {
    const impl = (async () => {
      throw new TypeError('fetch failed', { cause: new PrivateAddressError('10.0.0.5') });
    }) as unknown as typeof fetch;
    expect(await isAllowed('https://rebind.example/x', UA, impl, createRobotsCache())).toBe(true);
  });
});

/** A body that keeps producing `chunk` forever, counting what was pulled and whether the reader cancelled it. */
function endlessBody(first: string, chunkBytes = 64 * 1024) {
  const state = { pulled: 0, cancelled: false };
  const enc = new TextEncoder();
  let sentFirst = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sentFirst) {
        sentFirst = true;
        const head = enc.encode(first);
        state.pulled += head.byteLength;
        controller.enqueue(head);
        return;
      }
      state.pulled += chunkBytes;
      controller.enqueue(new Uint8Array(chunkBytes).fill(35)); // '#': a comment line, harmless to the parser
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { stream, state };
}

describe('robots.txt body is capped while streaming', () => {
  const CAP = 512 * 1024;

  it('stops reading and cancels the stream at the cap, and still applies the rules read before it', async () => {
    const { stream, state } = endlessBody('User-agent: *\nDisallow: /private\n');
    const impl = stubFetch({ 'https://a.com/robots.txt': () => new Response(stream, { status: 200, headers: { 'content-type': 'text/plain' } }) });
    // One cache, so the body is read once (the endless stream cannot be read twice).
    const cache = createRobotsCache();
    expect(await isAllowed('https://a.com/private/x', UA, impl, cache)).toBe(false);
    expect(await isAllowed('https://a.com/open', UA, impl, cache)).toBe(true);
    // Reads stop shortly after the cap. Without a counter this stream would never end.
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThan(2 * (CAP + 2 * 64 * 1024));
  });

  it('ignores rules that start after the cap', async () => {
    const filler = `# ${'x'.repeat(1000)}\n`.repeat(Math.ceil((CAP + 4096) / 1003));
    const body = `User-agent: *\nDisallow: /early\n${filler}Disallow: /late\n`;
    const impl = stubFetch({ 'https://a.com/robots.txt': robots(body) });
    const cache = createRobotsCache();
    expect(await isAllowed('https://a.com/early', UA, impl, cache)).toBe(false);
    expect(await isAllowed('https://a.com/late', UA, impl, cache)).toBe(true);
  });

  it('reads only the first 512 KiB of a robots.txt whose Content-Length is over the cap, and still applies the rules in it', async () => {
    const body = `User-agent: *\nDisallow: /secret\n${'#'.repeat(CAP + 100_000)}`;
    const res = () => new Response(body, { status: 200, headers: { 'content-type': 'text/plain', 'content-length': String(body.length) } });
    const impl = stubFetch({ 'https://a.com/robots.txt': res });
    const cache = createRobotsCache();
    // The same answer as the chunked path (no Content-Length): the declared size does not decide the outcome.
    expect(await isAllowed('https://a.com/secret', UA, impl, cache)).toBe(false);
    expect(await isAllowed('https://a.com/open', UA, impl, cache)).toBe(true);
    const chunked = stubFetch({ 'https://a.com/robots.txt': () => new Response(new Blob([body]).stream(), { status: 200, headers: { 'content-type': 'text/plain' } }) });
    expect(await isAllowed('https://a.com/secret', UA, chunked, createRobotsCache())).toBe(false);
  });

  it('ignores a rule that sits past the cap even when Content-Length declares the whole file', async () => {
    const filler = `# ${'x'.repeat(1000)}\n`.repeat(Math.ceil((CAP + 4096) / 1003));
    const body = `User-agent: *\nDisallow: /early\n${filler}Disallow: /late\n`;
    const res = new Response(body, { status: 200, headers: { 'content-type': 'text/plain', 'content-length': String(body.length) } });
    const cache = createRobotsCache();
    const impl = stubFetch({ 'https://a.com/robots.txt': res });
    expect(await isAllowed('https://a.com/early', UA, impl, cache)).toBe(false);
    expect(await isAllowed('https://a.com/late', UA, impl, cache)).toBe(true);
  });

  it('stops reading a stream whose Content-Length is over the cap at the cap', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('User-agent: *\nDisallow: /\n'));
      },
      pull(controller) {
        controller.enqueue(new Uint8Array(64 * 1024).fill(35));
      },
    });
    const res = new Response(stream, { status: 200, headers: { 'content-type': 'text/plain', 'content-length': String(CAP * 10) } });
    expect(await isAllowed('https://a.com/x', UA, stubFetch({ 'https://a.com/robots.txt': () => res }), createRobotsCache())).toBe(false);
  });

  it('accepts a Content-Length exactly at the cap', async () => {
    const head = 'User-agent: *\nDisallow: /x\n';
    const body = head + '#'.repeat(CAP - head.length);
    expect(new TextEncoder().encode(body).byteLength).toBe(CAP);
    const res = new Response(body, { status: 200, headers: { 'content-type': 'text/plain', 'content-length': String(CAP) } });
    expect(await isAllowed('https://a.com/x', UA, stubFetch({ 'https://a.com/robots.txt': res }), createRobotsCache())).toBe(false);
  });
});
