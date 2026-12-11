import type { OpenedPage, Unchecked } from '../types.js';
import { failedPage, fetchPage, HTML_TYPES, MIN_TEXT_CHARS, parseHtml, refusedPage, type FetchOptions } from './fetch.js';
import { fetchRefusal, guardedFetch } from './netguard.js';
import { isAllowed, ROBOTS_TIMEOUT_MS } from './robots.js';

/**
 * The optional headless browser (`--browser`). A page whose plain fetch loaded (2xx) but held almost no text is
 * usually built by scripts; it is opened once in Chromium through Playwright and the rendered page is read instead.
 *
 * Network safety. Playwright is an optional dependency and is loaded only when a page needs it. A browser makes its own
 * requests (scripts, XHR, redirects, DNS), so none of its networking is used. Every request the page makes is
 * intercepted (`context.route`) and answered by this module through the guarded fetch from `netguard.ts`:
 *   - the address is checked first (`fetchRefusal`: only http and https, no local name, no private or reserved IP
 *     literal), and the guarded fetch then checks the address a name resolves to at connection time, so a name that
 *     resolves to a private address, including a DNS rebinding answer, never gets a socket;
 *   - redirects are followed here, one hop at a time, each hop checked. (Playwright treats a request and its
 *     redirects as one unit, so letting the browser follow a redirect would skip the check.) For the page itself a
 *     redirect is not passed to the browser either: the request is aborted and the next address is opened with a new
 *     `goto`, so the browser's own address always matches what was checked;
 *   - only GET is answered; images, media and fonts are not fetched; each body is capped at `maxBytes`; a page may
 *     make at most MAX_REQUESTS requests;
 *   - the page's own address is checked against robots.txt, on every redirect hop too;
 *   - service workers are blocked (they would answer requests out of sight of the route), downloads are off, popups
 *     are refused, and every web socket is closed unconnected.
 * Not covered: nothing the browser does without a request the route sees. That is believed to be only `data:` and
 * `blob:` addresses, which make no network request. Subresource requests are not checked against robots.txt (as for any browser).
 * The cookie jar is per page and empty. None of this has been run against a real browser in this build (no network or
 * browser is used in tests); see docs/providers.md.
 */

export const BROWSER_MISSING_NOTE = '--browser requested but playwright is not installed';
const BROWSER_NOT_STARTED_NOTE = '--browser requested but the browser could not be started';
const BROWSER_OLD_NOTE = '--browser requested but the installed playwright is too old';
const NOTE_REASON = 'pages that need scripts to show their text were read as the plain fetch saw them';

const MODULE_NAME = 'playwright';
const MAX_REDIRECT_HOPS = 5;
/** Requests one page may make before the rest are refused. */
const MAX_REQUESTS = 80;
const IDLE_WAIT_MS = 3000;
const BLOCKED_TYPES: ReadonlySet<string> = new Set(['image', 'media', 'font']);
/** Dropped from a reply handed to the browser: the body is already decoded, and other sites' cookies are not kept. */
const DROPPED_HEADERS: ReadonlySet<string> = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'set-cookie', 'set-cookie2']);

// The part of Playwright this module uses, written out so the package is not needed to type-check or to test.
interface PwFrame {
  parentFrame(): unknown;
  page(): unknown;
}
interface PwRequest {
  url(): string;
  method(): string;
  resourceType(): string;
  isNavigationRequest(): boolean;
  headers(): Record<string, string>;
  frame(): PwFrame;
}
interface PwRoute {
  request(): PwRequest;
  abort(errorCode?: string): Promise<void>;
  fulfill(response: { status: number; headers: Record<string, string>; body: Buffer }): Promise<void>;
}
interface PwPage {
  goto(url: string, options: { waitUntil: 'load'; timeout: number }): Promise<{ status(): number } | null>;
  content(): Promise<string>;
  url(): string;
  waitForLoadState(state: 'networkidle', options: { timeout: number }): Promise<void>;
}
interface PwContext {
  route(url: string, handler: (route: PwRoute) => Promise<void>): Promise<void>;
  routeWebSocket?(url: RegExp, handler: (ws: { close(): void }) => void): Promise<void>;
  newPage(): Promise<PwPage>;
  close(): Promise<void>;
}
interface PwBrowser {
  newContext(options: Record<string, unknown>): Promise<PwContext>;
  close(): Promise<void>;
}
interface PwModule {
  chromium?: { launch(options: { headless: boolean }): Promise<PwBrowser> };
  default?: PwModule;
}

export interface BrowserDeps {
  /** Loads the playwright module. Defaults to a dynamic `import('playwright')`. Tests pass a fake. */
  loadPlaywright?: () => Promise<unknown>;
  /** Answers every request the browser makes. Defaults to the guarded fetch. */
  fetchImpl?: typeof fetch;
}

/** `fetchPage` that retries an empty page in a browser. `notes()` is for the report, `close()` ends the browser. */
export type BrowserFetch = typeof fetchPage & {
  /** What could not be done as asked (playwright missing, browser not started), for "What I could not check". */
  notes(): Unchecked[];
  close(): Promise<void>;
};

function short(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/\s+/g, ' ').trim().slice(0, 200) || 'unknown error';
}

/** The body as bytes, or undefined once it is over `maxBytes`. */
async function readBytes(response: Response, maxBytes: number): Promise<Buffer | undefined> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

interface NavState {
  /** The next address of the page itself, when its request was answered with a redirect. */
  redirect?: string;
  robotsBlocked: boolean;
  requests: number;
}

export function createBrowserFetch(fallback: typeof fetchPage, deps: BrowserDeps = {}): BrowserFetch {
  const loadPlaywright = deps.loadPlaywright ?? (() => import(MODULE_NAME));
  const notes: Unchecked[] = [];
  let starting: Promise<PwBrowser | undefined> | undefined;
  let unsafe = false;

  function note(what: string, reason: string): void {
    if (!notes.some((n) => n.what === what)) notes.push({ what, reason });
  }

  function start(): Promise<PwBrowser | undefined> {
    starting ??= (async () => {
      let loaded: PwModule;
      try {
        loaded = (await loadPlaywright()) as PwModule;
      } catch {
        note(BROWSER_MISSING_NOTE, NOTE_REASON);
        return undefined;
      }
      const chromium = loaded?.chromium ?? loaded?.default?.chromium;
      if (!chromium) {
        note(BROWSER_MISSING_NOTE, NOTE_REASON);
        return undefined;
      }
      try {
        return await chromium.launch({ headless: true });
      } catch (err) {
        note(BROWSER_NOT_STARTED_NOTE, short(err));
        return undefined;
      }
    })();
    return starting;
  }

  async function render(browser: PwBrowser, url: string, options: FetchOptions): Promise<OpenedPage | undefined> {
    const fetchImpl = deps.fetchImpl ?? guardedFetch();
    const context = await browser.newContext({
      userAgent: options.userAgent,
      // A service worker would answer requests out of sight of the route below.
      serviceWorkers: 'block',
      acceptDownloads: false,
      javaScriptEnabled: true,
    });
    try {
      if (typeof context.routeWebSocket !== 'function') {
        // Without it a page could open a web socket to a private address. Added in Playwright 1.48.
        unsafe = true;
        note(BROWSER_OLD_NOTE, 'playwright 1.48 or later is needed so web sockets can be blocked');
        return undefined;
      }
      const state: NavState = { robotsBlocked: false, requests: 0 };
      const page = await context.newPage();

      await context.routeWebSocket(/.*/, (ws) => ws.close());
      await context.route('**/*', async (route) => {
        const request = route.request();
        const target = request.url();
        const block = (): Promise<void> => route.abort('blockedbyclient');
        state.requests += 1;
        if (state.requests > MAX_REQUESTS) return block();
        if (request.method() !== 'GET' || BLOCKED_TYPES.has(request.resourceType())) return block();
        if (fetchRefusal(target)) return block();
        const navigation = request.isNavigationRequest();
        const frame = request.frame();
        // A popup or an unrelated page's navigation is not the page being read.
        if (navigation && frame.page() !== page) return block();
        const mainFrame = navigation && frame.parentFrame() === null;
        if (mainFrame && !(await isAllowed(target, options.userAgent, fetchImpl, options.robotsCache, Math.min(options.timeoutMs, ROBOTS_TIMEOUT_MS)))) {
          state.robotsBlocked = true;
          return block();
        }

        const headers: Record<string, string> = { 'User-Agent': options.userAgent };
        const sent = request.headers();
        for (const name of ['accept', 'accept-language']) if (sent[name]) headers[name] = sent[name];
        const signal = AbortSignal.timeout(options.timeoutMs);

        let current = target;
        let response: Response | undefined;
        for (let hop = 0; hop <= MAX_REDIRECT_HOPS && !response; hop += 1) {
          let res: Response;
          try {
            res = await fetchImpl(current, { headers, redirect: 'manual', signal });
          } catch {
            return route.abort('failed');
          }
          const location = res.headers.get('location');
          if (res.status < 300 || res.status >= 400 || !location) {
            response = res;
            break;
          }
          res.body?.cancel().catch(() => undefined);
          let next: string;
          try {
            next = new URL(location, current).href;
          } catch {
            return route.abort('failed');
          }
          if (mainFrame) {
            // The page's own address changes: the browser is not told. The caller opens the next address afresh.
            state.redirect = next;
            return route.abort('aborted');
          }
          if (fetchRefusal(next)) return block();
          current = next;
        }
        if (!response) return route.abort('failed');

        if (mainFrame && !HTML_TYPES.test(response.headers.get('content-type') ?? '')) {
          response.body?.cancel().catch(() => undefined);
          return block();
        }
        const body = await readBytes(response, options.maxBytes);
        if (!body) return block();
        const out: Record<string, string> = {};
        response.headers.forEach((value, name) => {
          if (!DROPPED_HEADERS.has(name.toLowerCase())) out[name] = value;
        });
        return route.fulfill({ status: response.status, headers: out, body });
      });

      let current = url;
      let loaded: { status(): number } | null = null;
      for (let hop = 0; ; hop += 1) {
        if (hop > MAX_REDIRECT_HOPS) return undefined;
        if (fetchRefusal(current)) return refusedPage(url, current);
        state.redirect = undefined;
        try {
          loaded = await page.goto(current, { waitUntil: 'load', timeout: options.timeoutMs });
        } catch {
          if (state.redirect) {
            current = state.redirect;
            continue;
          }
          return state.robotsBlocked ? failedPage(url, current, -1) : undefined;
        }
        break;
      }
      const status = loaded?.status() ?? 0;
      if (status < 200 || status >= 300) return undefined;
      try {
        await page.waitForLoadState('networkidle', { timeout: Math.min(IDLE_WAIT_MS, options.timeoutMs) });
      } catch {
        // A page that never goes quiet (polling, analytics) is read as it stands.
      }
      const finalUrl = page.url();
      if (fetchRefusal(finalUrl)) return undefined;
      const parsed = parseHtml(await page.content(), finalUrl);
      return { url, finalUrl, status, ...parsed, fetchedAt: new Date().toISOString(), fromCache: false, empty: parsed.text.length < MIN_TEXT_CHARS };
    } finally {
      await context.close().catch(() => undefined);
    }
  }

  const browserFetch: typeof fetchPage = async (url, options) => {
    const plain = await fallback(url, options);
    // Only a page that loaded and was thin is worth a browser. A robots.txt block, a refused address, a network
    // error and an error status must stay as they are.
    if (!plain.empty || plain.status < 200 || plain.status >= 300 || unsafe) return plain;
    const browser = await start();
    if (!browser || unsafe) return plain;
    let rendered: OpenedPage | undefined;
    try {
      rendered = await render(browser, url, options);
    } catch {
      return plain;
    }
    if (!rendered) return plain;
    if (rendered.empty) {
      // A refusal or a robots.txt block found while following the page is the answer; a thin page is not better.
      return rendered.status === 0 || rendered.status === -1 ? rendered : plain;
    }
    try {
      options.cache.put(rendered);
    } catch {
      // The cache is an optimisation.
    }
    return rendered;
  };

  return Object.assign(browserFetch, {
    notes: (): Unchecked[] => notes.map((n) => ({ ...n })),
    async close(): Promise<void> {
      const browser = await starting?.catch(() => undefined);
      await browser?.close().catch(() => undefined);
    },
  });
}
