import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { BROWSER_MISSING_NOTE, createBrowserFetch } from '../src/sources/browser.js';
import type { FetchOptions, fetchPage } from '../src/sources/fetch.js';
import { REFUSAL_REASON } from '../src/sources/netguard.js';
import type { OpenedPage } from '../src/types.js';

// Nothing here loads playwright or opens a browser or the network: the module loader, the browser and the guarded
// fetch are all fakes.

const UA = 'someone-built-it/test (+https://example.invalid)';
const LONG = 'A page that only shows its words once the scripts have run, so the plain fetch saw nothing of it. '.repeat(4);

function page(over: Partial<OpenedPage> = {}): OpenedPage {
  return {
    url: 'https://spa.example/',
    finalUrl: 'https://spa.example/',
    status: 200,
    title: '',
    text: '',
    links: [],
    fetchedAt: '2026-12-11T10:00:00.000Z',
    fromCache: false,
    empty: true,
    // The plain fetch parsed an HTML body and found little text: the only kind of page worth a browser.
    thin: true,
    ...over,
  };
}

const goodPage = (over: Partial<OpenedPage> = {}): OpenedPage => page({ title: 'Plain', text: LONG, empty: false, thin: undefined, ...over });

interface Put {
  put: ReturnType<typeof vi.fn>;
}
function opts(): { options: FetchOptions; cache: Put } {
  const cache: Put = { put: vi.fn() };
  const options = { cache, userAgent: UA, timeoutMs: 5000, maxBytes: 100_000, robotsCache: new Map() } as unknown as FetchOptions;
  return { options, cache };
}

/** What the fake network answers, by address. */
type Reply = { status?: number; headers?: Record<string, string>; body?: string | Buffer; streamError?: boolean };
function html(body: string, status = 200): Reply {
  return { status, headers: { 'content-type': 'text/html; charset=utf-8' }, body };
}

interface Fulfilled {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}
type Outcome = { aborted: string } | { fulfilled: Fulfilled };

interface FakeRequest {
  url(): string;
  method(): string;
  resourceType(): string;
  isNavigationRequest(): boolean;
  headers(): Record<string, string>;
  frame(): { parentFrame(): unknown; page(): unknown };
}
type Handler = (route: { request(): FakeRequest; abort(code?: string): Promise<void>; fulfill(r: Fulfilled): Promise<void> }) => Promise<void>;

/** A stand-in for the playwright module. `goto` replays what a page does: the document request, then `subrequests`. */
function fakePlaywright(opts: {
  /** The text the "rendered" page has after goto, and the url it ends at (default: the last goto url). */
  content?: string;
  subrequests?: Array<{ url: string; method?: string; type?: string; navigation?: boolean; otherPage?: boolean }>;
  launchError?: Error;
  gotoError?: Error;
  /** goto and content() never settle, as a page that spins the main thread would. */
  hangGoto?: boolean;
  hangContent?: boolean;
}) {
  const log = {
    launches: 0,
    launchOptions: [] as unknown[],
    contexts: [] as Record<string, unknown>[],
    contextsClosed: 0,
    browserClosed: 0,
    gotos: [] as string[],
    outcomes: [] as Array<{ url: string; outcome: Outcome }>,
    webSocketRoutes: 0,
    closedSockets: 0,
    initScripts: [] as string[],
  };
  let handler: Handler | undefined;
  let current = 'about:blank';

  const mkRequest = (u: string, method = 'GET', type = 'document', navigation = true, other = false): FakeRequest => ({
    url: () => u,
    method: () => method,
    resourceType: () => type,
    isNavigationRequest: () => navigation,
    headers: () => ({ accept: 'text/html' }),
    frame: () => ({ parentFrame: () => null, page: () => (other ? {} : thePage) }),
  });
  const run = async (req: FakeRequest, route: { fulfillError?: Error; abortError?: Error } = {}): Promise<Outcome> => {
    let outcome: Outcome | undefined;
    await (handler as Handler)({
      request: () => req,
      abort: async (code = 'failed') => {
        outcome = { aborted: code };
        if (route.abortError) throw route.abortError;
      },
      fulfill: async (r) => {
        outcome = { fulfilled: r };
        if (route.fulfillError) throw route.fulfillError;
      },
    });
    const result = outcome ?? { aborted: 'handler did nothing' };
    log.outcomes.push({ url: req.url(), outcome: result });
    return result;
  };

  const thePage = {
    async goto(url: string): Promise<{ status(): number } | null> {
      log.gotos.push(url);
      if (opts.gotoError) throw opts.gotoError;
      if (opts.hangGoto) return new Promise(() => undefined);
      const nav = await run(mkRequest(url));
      if ('aborted' in nav) throw new Error(`net::ERR_${nav.aborted.toUpperCase()}`);
      current = url;
      for (const s of opts.subrequests ?? []) await run(mkRequest(s.url, s.method, s.type ?? 'script', s.navigation ?? false, s.otherPage ?? false));
      return { status: () => nav.fulfilled.status };
    },
    async content() {
      if (opts.hangContent) return new Promise<string>(() => undefined);
      return opts.content ?? `<html><head><title>Rendered</title></head><body><p>${LONG}</p><a href="/next">Next</a></body></html>`;
    },
    url: () => current,
    async waitForLoadState() {},
  };
  const context = {
    async route(_pattern: unknown, h: Handler) {
      handler = h;
    },
    async addInitScript(script: string) {
      log.initScripts.push(script);
    },
    async routeWebSocket(_pattern: unknown, h: (ws: { close(): void }) => void) {
      log.webSocketRoutes += 1;
      h({ close: () => (log.closedSockets += 1) });
    },
    async newPage() {
      return thePage;
    },
    async close() {
      log.contextsClosed += 1;
    },
  };
  const browser = {
    async newContext(o: Record<string, unknown>) {
      log.contexts.push(o);
      return context;
    },
    async close() {
      log.browserClosed += 1;
    },
  };
  const module = {
    chromium: {
      async launch(o: unknown) {
        log.launches += 1;
        log.launchOptions.push(o);
        if (opts.launchError) throw opts.launchError;
        return browser;
      },
    },
  };
  /** Runs the route handler as Playwright does for a request made after goto has returned, outside goto's own try. */
  const fire = (url: string, o: { type?: string; fulfillError?: Error; abortError?: Error } = {}): Promise<Outcome> =>
    run(mkRequest(url, 'GET', o.type ?? 'script', false), o);
  return { module, log, fire };
}

function fakeNetwork(replies: Record<string, Reply>) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init });
    const r = replies[url];
    if (!r) return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } });
    if (r.streamError) {
      // A body that starts and then fails, as a dropped connection or a fired timeout does.
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('partial'));
        },
        pull() {
          throw new Error('socket hang up');
        },
      });
      return new Response(stream, { status: r.status ?? 200, headers: r.headers ?? {} });
    }
    return new Response(typeof r.body === 'string' || r.body === undefined ? (r.body ?? '') : new Uint8Array(r.body), { status: r.status ?? 200, headers: r.headers ?? {} });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

let fallback: Mock<typeof fetchPage>;
beforeEach(() => {
  fallback = vi.fn<typeof fetchPage>();
});
afterEach(() => vi.restoreAllMocks());

describe('createBrowserFetch when playwright is not installed', () => {
  it('uses the plain fetch for every page and says so once under what could not be checked', async () => {
    fallback.mockResolvedValue(page());
    const fetchPage = createBrowserFetch(fallback, { loadPlaywright: async () => Promise.reject(new Error("Cannot find package 'playwright'")) });
    const { options } = opts();

    const first = await fetchPage('https://spa.example/', options);
    const second = await fetchPage('https://spa.example/other', options);

    expect(first).toEqual(page());
    expect(second).toEqual(page());
    expect(fallback).toHaveBeenCalledTimes(2);
    const notes = fetchPage.notes();
    expect(notes).toHaveLength(1);
    expect(notes[0]?.what).toBe(BROWSER_MISSING_NOTE);
    expect(BROWSER_MISSING_NOTE).toBe('--browser requested but playwright is not installed');
  });

  it('probe() notes the missing package even when no page needed the browser', async () => {
    fallback.mockResolvedValue(goodPage());
    const fetchPage = createBrowserFetch(fallback, { loadPlaywright: async () => Promise.reject(new Error('missing')) });
    await fetchPage.probe();
    await fetchPage('https://spa.example/', opts().options);
    // The user asked for --browser, so they are told it did nothing, however thin or full the pages were.
    const notes = fetchPage.notes();
    expect(notes).toHaveLength(1);
    expect(notes[0]?.what).toBe(BROWSER_MISSING_NOTE);
  });

  it('probe() treats a module without chromium as not installed, and never throws', async () => {
    const fetchPage = createBrowserFetch(fallback, { loadPlaywright: async () => ({}) });
    await expect(fetchPage.probe()).resolves.toBeUndefined();
    expect(fetchPage.notes().map((n) => n.what)).toEqual([BROWSER_MISSING_NOTE]);
  });

  it('probe() adds nothing and starts no browser when playwright can be loaded', async () => {
    const fake = fakePlaywright({});
    const fetchPage = createBrowserFetch(fallback, { loadPlaywright: async () => fake.module });
    await fetchPage.probe();
    expect(fetchPage.notes()).toEqual([]);
    expect(fake.log.launches).toBe(0);
  });

  it('close() is safe when nothing was ever opened', async () => {
    const fetchPage = createBrowserFetch(fallback, { loadPlaywright: async () => Promise.reject(new Error('missing')) });
    await expect(fetchPage.close()).resolves.toBeUndefined();
  });
});

describe('createBrowserFetch when the browser cannot be started', () => {
  it('falls back to the plain page and notes why, without throwing', async () => {
    fallback.mockResolvedValue(page());
    const fake = fakePlaywright({ launchError: new Error("Executable doesn't exist at /x/chromium. Run npx playwright install") });
    const fetchPage = createBrowserFetch(fallback, { loadPlaywright: async () => fake.module });
    const out = await fetchPage('https://spa.example/', opts().options);
    expect(out).toEqual(page());
    const notes = fetchPage.notes();
    expect(notes).toHaveLength(1);
    expect(notes[0]?.what).toBe('--browser requested but the browser could not be started');
    expect(notes[0]?.reason).toContain('playwright install');
    // Not retried on every page.
    await fetchPage('https://spa.example/2', opts().options);
    expect(fake.log.launches).toBe(1);
  });
});

describe('createBrowserFetch when playwright is available', () => {
  it('does not start a browser for a page the plain fetch read', async () => {
    fallback.mockResolvedValue(goodPage());
    const fake = fakePlaywright({});
    const fetchPage = createBrowserFetch(fallback, { loadPlaywright: async () => fake.module });
    const out = await fetchPage('https://spa.example/', opts().options);
    expect(out.text).toBe(LONG);
    expect(fake.log.launches).toBe(0);
  });

  it('retries an empty plain page once in the browser and returns what the browser rendered', async () => {
    fallback.mockResolvedValue(page());
    const net = fakeNetwork({ 'https://spa.example/': html('<html><body>shell</body></html>') });
    const fake = fakePlaywright({});
    const fetchPage = createBrowserFetch(fallback, { loadPlaywright: async () => fake.module, fetchImpl: net.fetchImpl });
    const { options, cache } = opts();

    const out = await fetchPage('https://spa.example/', options);

    expect(fallback).toHaveBeenCalledTimes(1);
    expect(fake.log.launches).toBe(1);
    expect(fake.log.gotos).toEqual(['https://spa.example/']);
    expect(out.empty).toBe(false);
    expect(out.title).toBe('Rendered');
    expect(out.text).toContain('only shows its words');
    expect(out.url).toBe('https://spa.example/');
    expect(out.finalUrl).toBe('https://spa.example/');
    expect(out.status).toBe(200);
    expect(out.links).toEqual(['https://spa.example/next']);
    expect(out.fromCache).toBe(false);
    // The better page replaces the thin one in the cache.
    expect(cache.put).toHaveBeenCalledWith(out);
    // The context is closed after the page, and the browser when asked.
    expect(fake.log.contextsClosed).toBe(1);
    await fetchPage.close();
    expect(fake.log.browserClosed).toBe(1);
    expect(fetchPage.notes()).toEqual([]);
  });

  it('starts one browser for many pages, and gives each page its own context', async () => {
    fallback.mockResolvedValue(page());
    const net = fakeNetwork({ 'https://spa.example/': html('x'), 'https://spa.example/b': html('x') });
    const fake = fakePlaywright({});
    const fetchPage = createBrowserFetch(fallback, { loadPlaywright: async () => fake.module, fetchImpl: net.fetchImpl });
    await fetchPage('https://spa.example/', opts().options);
    await fetchPage('https://spa.example/b', opts().options);
    expect(fake.log.launches).toBe(1);
    expect(fake.log.contexts).toHaveLength(2);
    expect(fake.log.contextsClosed).toBe(2);
  });

  it('runs headless, identifies itself, and blocks service workers and downloads', async () => {
    fallback.mockResolvedValue(page());
    const net = fakeNetwork({ 'https://spa.example/': html('x') });
    const fake = fakePlaywright({});
    const fetchPage = createBrowserFetch(fallback, { loadPlaywright: async () => fake.module, fetchImpl: net.fetchImpl });
    await fetchPage('https://spa.example/', opts().options);
    expect(fake.log.launchOptions[0]).toMatchObject({ headless: true });
    expect(fake.log.contexts[0]).toMatchObject({ userAgent: UA, serviceWorkers: 'block', acceptDownloads: false });
  });

  it.each([
    ['a robots.txt disallow', page({ status: -1 })],
    ['a refused private address', page({ status: 0, reason: REFUSAL_REASON })],
    ['a network error', page({ status: 0 })],
    ['a 404', page({ status: 404 })],
    ['a server error', page({ status: 500 })],
  ])('does not retry %s in the browser', async (_name, plain) => {
    fallback.mockResolvedValue(plain);
    const fake = fakePlaywright({});
    const fetchPage = createBrowserFetch(fallback, { loadPlaywright: async () => fake.module });
    const out = await fetchPage('https://spa.example/', opts().options);
    expect(out).toEqual(plain);
    expect(fake.log.launches).toBe(0);
  });

  it('keeps the plain page when the browser throws, or finds no more text', async () => {
    fallback.mockResolvedValue(page());
    const net = fakeNetwork({ 'https://spa.example/': html('x') });

    const broken = fakePlaywright({ gotoError: new Error('Timeout 5000ms exceeded') });
    const a = createBrowserFetch(fallback, { loadPlaywright: async () => broken.module, fetchImpl: net.fetchImpl });
    expect(await a('https://spa.example/', opts().options)).toEqual(page());
    expect(broken.log.contextsClosed).toBe(1);

    const blank = fakePlaywright({ content: '<html><body>Loading</body></html>' });
    const b = createBrowserFetch(fallback, { loadPlaywright: async () => blank.module, fetchImpl: net.fetchImpl });
    expect(await b('https://spa.example/', opts().options)).toEqual(page());
  });

  it('never retries a page more than once', async () => {
    fallback.mockResolvedValue(page());
    const net = fakeNetwork({ 'https://spa.example/': html('x') });
    const fake = fakePlaywright({ content: '<html><body>Loading</body></html>' });
    const fetchPage = createBrowserFetch(fallback, { loadPlaywright: async () => fake.module, fetchImpl: net.fetchImpl });
    await fetchPage('https://spa.example/', opts().options);
    expect(fake.log.gotos).toHaveLength(1);
  });
});

describe('createBrowserFetch only retries a page the plain fetch parsed as thin HTML', () => {
  it.each([
    ['a non-HTML type such as a PDF', page({ thin: undefined })],
    ['a body over the size limit', page({ thin: undefined, status: 200 })],
  ])('does not start a browser for %s', async (_name, plain) => {
    fallback.mockResolvedValue(plain);
    const fake = fakePlaywright({});
    const fetchPage = createBrowserFetch(fallback, { loadPlaywright: async () => fake.module });
    const out = await fetchPage('https://spa.example/doc.pdf', opts().options);
    expect(out).toEqual(plain);
    expect(fake.log.launches).toBe(0);
  });

  it('adds no missing-playwright note for such a page', async () => {
    fallback.mockResolvedValue(page({ thin: undefined }));
    const fetchPage = createBrowserFetch(fallback, { loadPlaywright: async () => Promise.reject(new Error('missing')) });
    await fetchPage('https://spa.example/doc.pdf', opts().options);
    expect(fetchPage.notes()).toEqual([]);
  });

  it('does retry a page marked thin', async () => {
    fallback.mockResolvedValue(page({ thin: true }));
    const net = fakeNetwork({ 'https://spa.example/': html('shell') });
    const fake = fakePlaywright({});
    const fetchPage = createBrowserFetch(fallback, { loadPlaywright: async () => fake.module, fetchImpl: net.fetchImpl });
    const out = await fetchPage('https://spa.example/', opts().options);
    expect(fake.log.launches).toBe(1);
    expect(out.empty).toBe(false);
    expect(out.thin).toBeUndefined();
  });
});

describe('createBrowserFetch route handler failures never escape', () => {
  async function rendered() {
    fallback.mockResolvedValue(page());
    const net = fakeNetwork({
      'https://spa.example/': html('shell'),
      'https://cdn.example/broken.js': { headers: { 'content-type': 'text/javascript' }, streamError: true },
      'https://cdn.example/ok.js': { headers: { 'content-type': 'text/javascript' }, body: 'ok' },
    });
    const fake = fakePlaywright({});
    const fetchPage = createBrowserFetch(fallback, { loadPlaywright: async () => fake.module, fetchImpl: net.fetchImpl });
    await fetchPage('https://spa.example/', opts().options);
    return fake;
  }

  it('aborts the request when its body stream fails after goto has returned', async () => {
    const fake = await rendered();
    // Playwright does not pass a handler's rejection to goto; it would surface as an unhandled rejection.
    await expect(fake.fire('https://cdn.example/broken.js')).resolves.toEqual({ aborted: 'failed' });
  });

  it('does not throw when fulfil fails because the context was closed meanwhile', async () => {
    const fake = await rendered();
    await expect(fake.fire('https://cdn.example/ok.js', { fulfillError: new Error('Target page, context or browser has been closed') })).resolves.toBeDefined();
  });

  it('does not throw when abort fails because the context was closed meanwhile', async () => {
    const fake = await rendered();
    await expect(fake.fire('http://10.0.0.5/x', { abortError: new Error('Target closed') })).resolves.toBeDefined();
    await expect(fake.fire('https://cdn.example/broken.js', { abortError: new Error('Target closed') })).resolves.toBeDefined();
  });
});

describe('createBrowserFetch bounds what a hostile page can do to the run', () => {
  const short = (): { options: FetchOptions } => {
    const { options } = opts();
    return { options: { ...options, timeoutMs: 40 } };
  };

  it('gives up on a page whose content() never answers, keeps the plain page and closes the context', async () => {
    fallback.mockResolvedValue(page());
    const net = fakeNetwork({ 'https://spa.example/': html('shell') });
    const fake = fakePlaywright({ hangContent: true });
    const fetchPage = createBrowserFetch(fallback, { loadPlaywright: async () => fake.module, fetchImpl: net.fetchImpl });
    expect(await fetchPage('https://spa.example/', short().options)).toEqual(page());
    expect(fake.log.contextsClosed).toBe(1);
  });

  it('gives up on a render that never finishes at all', async () => {
    fallback.mockResolvedValue(page());
    const net = fakeNetwork({ 'https://spa.example/': html('shell') });
    const fake = fakePlaywright({ hangGoto: true });
    const fetchPage = createBrowserFetch(fallback, { loadPlaywright: async () => fake.module, fetchImpl: net.fetchImpl });
    expect(await fetchPage('https://spa.example/', short().options)).toEqual(page());
  });

  it('keeps the plain page when the rendered DOM is over the size limit', async () => {
    fallback.mockResolvedValue(page());
    const net = fakeNetwork({ 'https://spa.example/': html('shell') });
    const huge = `<html><body><p>${'word '.repeat(40_000)}</p></body></html>`;
    const fake = fakePlaywright({ content: huge });
    const fetchPage = createBrowserFetch(fallback, { loadPlaywright: async () => fake.module, fetchImpl: net.fetchImpl });
    const { options } = opts(); // maxBytes 100_000
    expect(huge.length).toBeGreaterThan(options.maxBytes);
    expect(await fetchPage('https://spa.example/', options)).toEqual(page());
  });

  it('starts Chromium without the network paths the route cannot see, and removes the page APIs for them', async () => {
    fallback.mockResolvedValue(page());
    const net = fakeNetwork({ 'https://spa.example/': html('shell') });
    const fake = fakePlaywright({});
    const fetchPage = createBrowserFetch(fallback, { loadPlaywright: async () => fake.module, fetchImpl: net.fetchImpl });
    await fetchPage('https://spa.example/', opts().options);
    const launch = fake.log.launchOptions[0] as { args?: string[] };
    expect(launch.args).toEqual(expect.arrayContaining(['--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--dns-prefetch-disable']));
    expect(fake.log.initScripts).toHaveLength(1);
    for (const api of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'WebTransport']) expect(fake.log.initScripts[0]).toContain(api);
  });
});

describe('createBrowserFetch isolates Chromium from the network (fail closed)', () => {
  async function launched(subrequests: Array<{ url: string; method?: string; type?: string; navigation?: boolean }> = []) {
    fallback.mockResolvedValue(page());
    const net = fakeNetwork({ 'https://spa.example/': html('shell'), 'https://spa.example/w.js': html('self.postMessage(1)') });
    const fake = fakePlaywright({ subrequests });
    const fetchPage = createBrowserFetch(fallback, { loadPlaywright: async () => fake.module, fetchImpl: net.fetchImpl });
    await fetchPage('https://spa.example/', opts().options);
    const launch = fake.log.launchOptions[0] as { headless?: boolean; proxy?: { server: string; bypass?: string }; args?: string[] };
    return { fake, net, launch, args: launch.args ?? [] };
  }

  it('launches Chromium with a proxy at an unreachable address, so a request the route misses fails', async () => {
    const { launch } = await launched();
    // A name that cannot resolve, not an address: a process that happens to listen on 127.0.0.1:9 would receive the
    // page-chosen `CONNECT host:port` lines and could tunnel them (observed in real Chromium, docs/providers.md).
    expect(launch.proxy?.server).toBe('http://proxy.invalid:9');
    expect(launch.proxy?.server).not.toMatch(/\/\/[\d.[\]:]+(:\d+)?$/);
    // The proxy is not bypassed for any host: a bypass list in the launch option would let those hosts go direct.
    expect(launch.proxy?.bypass).toBeUndefined();
  });

  it('does not bypass the proxy for loopback, and has no argument that turns the proxy off or finds another', async () => {
    const { args } = await launched();
    expect(args).toContain('--proxy-bypass-list=<-loopback>');
    for (const arg of args) {
      expect(arg).not.toMatch(/^--(no-proxy-server|proxy-auto-detect|proxy-pac-url|proxy-server)\b/);
      expect(arg).not.toMatch(/^--proxy-bypass-list=(?!<-loopback>$)/);
    }
  });

  it('gives no context a proxy of its own, which would replace the launch proxy', async () => {
    const { fake } = await launched();
    expect(fake.log.contexts).toHaveLength(1);
    expect(fake.log.contexts[0]).not.toHaveProperty('proxy');
  });

  it('maps every host name to NOTFOUND, so a request the route misses never makes a DNS query or opens a socket', async () => {
    const { args } = await launched();
    expect(args).toContain('--host-resolver-rules=MAP * ~NOTFOUND');
    expect(args.filter((a) => a.startsWith('--host-resolver-rules'))).toHaveLength(1);
  });

  it('turns off QUIC, WebRTC non-proxied UDP and DNS prefetch', async () => {
    const { args } = await launched();
    expect(args).toEqual(expect.arrayContaining(['--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--dns-prefetch-disable']));
  });

  it('adds no --disable-features of its own (a second one would replace the list Playwright sets)', async () => {
    const { args } = await launched();
    expect(args.filter((a) => a.startsWith('--disable-features'))).toEqual([]);
  });

  describe('the init script', () => {
    // Real Chromium opened requests for the last three that the route never saw (docs/providers.md).
    const NAMES = ['Worker', 'SharedWorker', 'RTCPeerConnection', 'webkitRTCPeerConnection', 'WebTransport', 'WebSocketStream', 'fetchLater'];

    it('names every API that opens a socket or a thread outside the route', async () => {
      const { fake } = await launched();
      expect(fake.log.initScripts).toHaveLength(1);
      for (const name of NAMES) expect(fake.log.initScripts[0]).toContain(name);
    });

    it('leaves each of them unusable, and cannot be put back by the page', async () => {
      const { fake } = await launched();
      const window: Record<string, unknown> = {};
      for (const name of NAMES) window[name] = class {};
      window.fetch = () => 'kept';
      runInNewContext(fake.log.initScripts[0] as string, { window });
      for (const name of NAMES) {
        expect(window[name], name).toBeUndefined();
        expect(() => new (window[name] as new () => unknown)(), name).toThrow(TypeError);
        // A strict-mode assignment to a read-only property throws; a sloppy-mode page script would fail silently.
        try {
          window[name] = class {};
        } catch {
          // expected
        }
        expect(window[name], `${name} after reassignment`).toBeUndefined();
      }
      // Only the named APIs are touched.
      expect(window.fetch).toBeTypeOf('function');
    });

    it('leaves no audio worklet on any audio context, and the page cannot put it back', async () => {
      const { fake } = await launched();
      const BASES = ['BaseAudioContext', 'AudioContext', 'OfflineAudioContext'];
      const window: Record<string, { prototype: object }> = {};
      for (const base of BASES) {
        const ctor = class {};
        Object.defineProperty(ctor.prototype, 'audioWorklet', { get: () => ({ addModule: () => 'loaded' }), configurable: true });
        window[base] = ctor;
      }
      runInNewContext(fake.log.initScripts[0] as string, { window });
      for (const base of BASES) {
        const context = new (window[base] as unknown as new () => { audioWorklet?: { addModule(url: string): unknown } })();
        expect(context.audioWorklet, base).toBeUndefined();
        expect(() => context.audioWorklet!.addModule('https://x.example/a.js'), base).toThrow(TypeError);
        expect(() => Object.defineProperty(window[base]!.prototype, 'audioWorklet', { value: { addModule: () => 'loaded' } }), base).toThrow(TypeError);
        expect(context.audioWorklet, `${base} after redefinition`).toBeUndefined();
      }
    });

    it('does not fail on a window that lacks them', async () => {
      const { fake } = await launched();
      expect(() => runInNewContext(fake.log.initScripts[0] as string, { window: {} })).not.toThrow();
    });

    it('keeps scripts running, because pages are read after they have rendered', async () => {
      const { fake } = await launched();
      expect(fake.log.contexts[0]).toMatchObject({ javaScriptEnabled: true });
    });
  });

  it.each(['worker', 'sharedworker', 'serviceworker'])('aborts a request whose resource type is %s, and never sends it', async (type) => {
    const target = 'https://spa.example/w.js';
    const { fake, net } = await launched([{ url: target, type }]);
    expect(fake.log.outcomes.find((o) => o.url === target)?.outcome).toEqual({ aborted: 'blockedbyclient' });
    expect(net.calls.map((c) => c.url)).not.toContain(target);
  });

  it('still answers an ordinary script through the guarded fetch', async () => {
    const target = 'https://spa.example/w.js';
    const { fake, net } = await launched([{ url: target, type: 'script' }]);
    expect(fake.log.outcomes.find((o) => o.url === target)?.outcome).toHaveProperty('fulfilled');
    expect(net.calls.map((c) => c.url)).toContain(target);
  });
});

describe('createBrowserFetch network safety: every browser request goes through the guarded fetch', () => {
  const PRIVATE_TARGETS = [
    'http://169.254.169.254/latest/meta-data/',
    'http://localhost:8080/admin',
    'http://127.0.0.1/',
    'http://10.0.0.5/',
    'http://192.168.1.1/',
    'http://[::1]/',
    'http://printer.local/',
    'file:///etc/passwd',
    'ftp://files.example/x',
  ];

  async function openWith(subrequests: Array<{ url: string; method?: string; type?: string; navigation?: boolean; otherPage?: boolean }>, replies: Record<string, Reply> = {}) {
    fallback.mockResolvedValue(page());
    const net = fakeNetwork({ 'https://spa.example/': html('shell'), ...replies });
    const fake = fakePlaywright({ subrequests });
    const fetchPage = createBrowserFetch(fallback, { loadPlaywright: async () => fake.module, fetchImpl: net.fetchImpl });
    const out = await fetchPage('https://spa.example/', opts().options);
    return { out, net, fake };
  }

  it.each(PRIVATE_TARGETS)('aborts a script or fetch call to %s and never sends it', async (target) => {
    const { net, fake } = await openWith([{ url: target, type: 'fetch' }]);
    const outcome = fake.log.outcomes.find((o) => o.url === target)?.outcome;
    expect(outcome).toEqual({ aborted: 'blockedbyclient' });
    expect(net.calls.map((c) => c.url)).not.toContain(target);
  });

  it('refuses a private address given as the page itself, without calling the network', async () => {
    fallback.mockResolvedValue(page({ url: 'http://10.0.0.5/', finalUrl: 'http://10.0.0.5/' }));
    const net = fakeNetwork({});
    const fake = fakePlaywright({});
    const fetchPage = createBrowserFetch(fallback, { loadPlaywright: async () => fake.module, fetchImpl: net.fetchImpl });
    const out = await fetchPage('http://10.0.0.5/', opts().options);
    expect(out.empty).toBe(true);
    expect(out.status).toBe(0);
    expect(out.reason).toBe(REFUSAL_REASON);
    expect(net.calls).toEqual([]);
  });

  it('sends a public subresource through the injected guarded fetch, as a GET with the honest user agent and no redirect following', async () => {
    const { net, fake } = await openWith([{ url: 'https://cdn.example/app.js', type: 'script' }], {
      'https://cdn.example/app.js': { headers: { 'content-type': 'text/javascript', 'content-encoding': 'gzip', 'content-length': '99', 'set-cookie': 'a=b' }, body: 'console.log(1)' },
    });
    const call = net.calls.find((c) => c.url === 'https://cdn.example/app.js');
    expect(call?.init?.method ?? 'GET').toBe('GET');
    expect(call?.init?.redirect).toBe('manual');
    expect((call?.init?.headers as Record<string, string>)['User-Agent']).toBe(UA);
    const outcome = fake.log.outcomes.find((o) => o.url === 'https://cdn.example/app.js')?.outcome;
    expect(outcome).toMatchObject({ fulfilled: { status: 200 } });
    const fulfilled = (outcome as { fulfilled: Fulfilled }).fulfilled;
    expect(fulfilled.body.toString()).toBe('console.log(1)');
    // Decoded by the fetch already, so these would now be wrong; cookies from other sites are not kept.
    expect(Object.keys(fulfilled.headers).map((h) => h.toLowerCase())).not.toContain('content-encoding');
    expect(Object.keys(fulfilled.headers).map((h) => h.toLowerCase())).not.toContain('content-length');
    expect(Object.keys(fulfilled.headers).map((h) => h.toLowerCase())).not.toContain('set-cookie');
  });

  it('aborts anything that is not a GET, and images, media and fonts', async () => {
    const { net, fake } = await openWith([
      { url: 'https://api.example/submit', method: 'POST', type: 'fetch' },
      { url: 'https://cdn.example/logo.png', type: 'image' },
      { url: 'https://cdn.example/clip.mp4', type: 'media' },
      { url: 'https://cdn.example/f.woff2', type: 'font' },
    ]);
    for (const u of ['https://api.example/submit', 'https://cdn.example/logo.png', 'https://cdn.example/clip.mp4', 'https://cdn.example/f.woff2']) {
      expect(fake.log.outcomes.find((o) => o.url === u)?.outcome, u).toEqual({ aborted: 'blockedbyclient' });
      expect(net.calls.map((c) => c.url)).not.toContain(u);
    }
  });

  it('follows a subresource redirect itself, checking each hop, and aborts one that leads to a private address', async () => {
    const { net, fake } = await openWith(
      [
        { url: 'https://cdn.example/a.js' },
        { url: 'https://cdn.example/evil.js' },
      ],
      {
        'https://cdn.example/a.js': { status: 302, headers: { location: 'https://cdn2.example/a.js' } },
        'https://cdn2.example/a.js': { headers: { 'content-type': 'text/javascript' }, body: 'ok' },
        'https://cdn.example/evil.js': { status: 302, headers: { location: 'http://169.254.169.254/latest/' } },
      },
    );
    expect(fake.log.outcomes.find((o) => o.url === 'https://cdn.example/a.js')?.outcome).toMatchObject({ fulfilled: { status: 200 } });
    expect(fake.log.outcomes.find((o) => o.url === 'https://cdn.example/evil.js')?.outcome).toEqual({ aborted: 'blockedbyclient' });
    expect(net.calls.map((c) => c.url)).not.toContain('http://169.254.169.254/latest/');
  });

  it('aborts a subresource whose body is over the size limit', async () => {
    const { fake } = await openWith([{ url: 'https://cdn.example/huge.js' }], {
      'https://cdn.example/huge.js': { headers: { 'content-type': 'text/javascript' }, body: 'x'.repeat(200_000) },
    });
    expect(fake.log.outcomes.find((o) => o.url === 'https://cdn.example/huge.js')?.outcome).toEqual({ aborted: 'blockedbyclient' });
  });

  it('closes every web socket the page opens, so none reaches the network', async () => {
    const { fake } = await openWith([]);
    expect(fake.log.webSocketRoutes).toBe(1);
    expect(fake.log.closedSockets).toBe(1);
  });

  it('aborts a navigation in a popup, which is not the page being read', async () => {
    const { net, fake } = await openWith([{ url: 'https://popup.example/', type: 'document', navigation: true, otherPage: true }]);
    expect(fake.log.outcomes.find((o) => o.url === 'https://popup.example/')?.outcome).toEqual({ aborted: 'blockedbyclient' });
    expect(net.calls.map((c) => c.url)).not.toContain('https://popup.example/');
  });
});

describe('createBrowserFetch main-page redirects', () => {
  async function openRedirecting(replies: Record<string, Reply>, robots?: string) {
    fallback.mockResolvedValue(page());
    const net = fakeNetwork({
      'https://spa.example/': { status: 301, headers: { location: '/landing' } },
      'https://spa.example/landing': html('shell'),
      ...(robots === undefined ? {} : { 'https://spa.example/robots.txt': { headers: { 'content-type': 'text/plain' }, body: robots } }),
      ...replies,
    });
    const fake = fakePlaywright({});
    const fetchPage = createBrowserFetch(fallback, { loadPlaywright: async () => fake.module, fetchImpl: net.fetchImpl });
    const out = await fetchPage('https://spa.example/', opts().options);
    return { out, net, fake };
  }

  it('follows each hop itself and opens the page at its final address', async () => {
    const { out, fake } = await openRedirecting({});
    expect(fake.log.gotos).toEqual(['https://spa.example/', 'https://spa.example/landing']);
    expect(out.url).toBe('https://spa.example/');
    expect(out.finalUrl).toBe('https://spa.example/landing');
    expect(out.empty).toBe(false);
  });

  it('refuses a redirect to a private address and reports the page as refused', async () => {
    const { out, net } = await openRedirecting({ 'https://spa.example/': { status: 302, headers: { location: 'http://127.0.0.1:9222/json' } } });
    expect(out.empty).toBe(true);
    expect(out.status).toBe(0);
    expect(out.reason).toBe(REFUSAL_REASON);
    expect(net.calls.map((c) => c.url)).not.toContain('http://127.0.0.1:9222/json');
  });

  it('gives up on a redirect loop', async () => {
    const { out, fake } = await openRedirecting({
      'https://spa.example/': { status: 302, headers: { location: '/b' } },
      'https://spa.example/b': { status: 302, headers: { location: '/' } },
    });
    expect(out.empty).toBe(true);
    expect(fake.log.gotos.length).toBeLessThanOrEqual(6);
  });

  it('does not open a redirect target that robots.txt disallows', async () => {
    const { out } = await openRedirecting({}, 'User-agent: *\nDisallow: /landing\n');
    expect(out.empty).toBe(true);
    expect(out.status).toBe(-1);
  });

  it('does not render a document that is not HTML', async () => {
    const { out } = await openRedirecting({ 'https://spa.example/landing': { headers: { 'content-type': 'application/pdf' }, body: '%PDF' } });
    expect(out.empty).toBe(true);
  });
});
