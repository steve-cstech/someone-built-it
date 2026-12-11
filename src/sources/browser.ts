import type { OpenedPage, Unchecked } from '../types.js';
import { failedPage, fetchPage, HTML_TYPES, MIN_TEXT_CHARS, parseHtml, refusedPage, type FetchOptions } from './fetch.js';
import { fetchRefusal, guardedFetch } from './netguard.js';
import { isAllowed, ROBOTS_TIMEOUT_MS } from './robots.js';

/**
 * The optional headless browser (`--browser`). A page whose plain fetch loaded an HTML body (2xx) but held almost no
 * text (`thin`, set by fetch.ts) is usually built by scripts; it is opened once in Chromium through Playwright and the
 * rendered page is read instead. A PDF, an oversize body or a failed fetch is not retried.
 *
 * Network safety. Playwright is an optional dependency and is loaded only when a page needs it. The aim: Chromium
 * never reaches the network itself; every byte it receives comes through the route handler below, which fetches
 * through the guarded fetch from `netguard.ts`. The route is not the whole of that: it covers what the CDP Fetch domain
 * sees, and three page APIs were observed to go around it (below). The launch switches are the control for those.
 *
 * What is covered:
 *   - Every request the CDP Fetch domain reports is intercepted (`context.route`) and answered by this module through
 *     the guarded fetch: the address is checked first (`fetchRefusal`: only http and https, no local name, no private or
 *     reserved IP literal), and the guarded fetch checks the address a name resolves to at connection time, so a name
 *     that resolves to a private address, including a DNS rebinding answer, never gets a socket. This is not "every
 *     request the page makes": see "Not seen by the route".
 *   - Redirects are followed here, one hop at a time, each hop checked. (Playwright treats a request and its redirects
 *     as one unit.) For the page itself a redirect is not passed to the browser: the request is aborted and the next
 *     address is opened with a new `goto`, so the browser's own address always matches what was checked.
 *   - Fail closed, with no listener needed. Chromium is launched with `--host-resolver-rules=MAP * ~NOTFOUND`, so no
 *     host name resolves, and with a proxy at `proxy.invalid` (`UNREACHABLE_PROXY`, a name that cannot resolve) and
 *     `--proxy-bypass-list=<-loopback>`. A request the route does not take fails at the resolver: no DNS query and no
 *     socket, loopback and IP literals included. Observed in a real Chromium (see below). The proxy is deliberately not
 *     `127.0.0.1:9`: with that address, Chromium connected to it and sent the page-chosen `CONNECT host:port`, which a
 *     listener on that port would have received. No context sets a proxy of its own, which would replace this one.
 *   - Closed paths the route cannot see, by launch switch: QUIC (`--disable-quic`) and WebRTC UDP that is not proxied
 *     (`--force-webrtc-ip-handling-policy=disable_non_proxied_udp`).
 *   - Page APIs removed in every frame by the init script: Worker, SharedWorker, RTCPeerConnection,
 *     webkitRTCPeerConnection, WebTransport, WebSocketStream, fetchLater, and `audioWorklet` on the audio context
 *     classes. Service workers are blocked (`serviceWorkers: 'block'`), and the route aborts any request whose resource
 *     type is a worker script.
 *   - Only GET is answered; images, media and fonts are not fetched; each body is capped at `maxBytes`; a page may make
 *     at most MAX_REQUESTS requests; the page's own address is checked against robots.txt, on every redirect hop too;
 *     downloads are off, popups are refused, and each `WebSocket` is closed unconnected by `routeWebSocket`, which
 *     replaces `window.WebSocket` inside the page only (it does not cover `WebSocketStream`).
 *
 * Not seen by the route. Observed 2026-12-11 with Playwright 1.59.1 and Chromium headless shell 1208 (NetLog,
 * docs/providers.md): `WebSocketStream(url)`, `fetchLater(url, { activateAfter: 0 })` and
 * `AudioContext.audioWorklet.addModule(url)` each made Chromium open a request that the route handler never saw. Two
 * layers stop them: the init script removes the APIs, and the resolver rule above makes whatever remains fail before
 * a socket. test/browser-real.test.ts checks both against a real Chromium (it is skipped where there is none). Other
 * browser-initiated requests that CDP Fetch does not report would be in the same position: only the resolver rule,
 * not the route, stands between them and the network. This list was found by probing a few APIs, not by a full audit.
 *
 * What is not covered, or not confirmed:
 *   - The switches were observed in one Playwright and one Chromium build only (above); other versions in the accepted
 *     range (`^1.48.0`) are UNVERIFIED. The unit tests in test/browser.test.ts use a fake Playwright and show only what
 *     this module asks for.
 *   - `--dns-prefetch-disable` is UNVERIFIED: it was not found in current Chromium sources, and Chromium ignores a
 *     switch it does not know. `NetworkPrediction` is not passed as a `--disable-features` name: it is a profile
 *     preference in current Chromium, not a feature name that could be confirmed. A second `--disable-features` is not
 *     added either, since it could replace the list Playwright sets. Resource hints (`preconnect`, `dns-prefetch`) are
 *     covered only by the resolver rule; no hint was probed, so that is UNVERIFIED.
 *   - The worker-script abort matches resource types `worker`, `sharedworker` and `serviceworker`; Playwright's
 *     documented resource types do not include them, so it may never fire (unverified). The init script and
 *     `serviceWorkers: 'block'` are the working measures.
 *   - The init script removes the APIs it names. A page in a frame it does not reach was not tested (UNVERIFIED), and
 *     the resolver rule is then the only control.
 *   - A page script can still read what the route fulfilled, and `data:` and `blob:` addresses make no network request.
 *   - Subresource requests are not checked against robots.txt (as for any browser). The cookie jar is per page and
 *     empty. See docs/providers.md.
 *
 * Bounds. A hostile page must not stall or crash the run: the route handler never throws (a failure aborts the request,
 * and a closed context is tolerated), `page.content()` and the whole render have deadlines, and a rendered DOM over
 * `maxBytes` is refused.
 */

export const BROWSER_MISSING_NOTE = '--browser requested but playwright is not installed';
const BROWSER_NOT_STARTED_NOTE = '--browser requested but the browser could not be started';
const BROWSER_OLD_NOTE = '--browser requested but the installed playwright is too old';
const NOTE_REASON = 'pages that need scripts to show their text can only be read as the plain fetch sees them';

const MODULE_NAME = 'playwright';
const MAX_REDIRECT_HOPS = 5;
/** Requests one page may make before the rest are refused. */
const MAX_REQUESTS = 80;
const IDLE_WAIT_MS = 3000;
/** One render may take this many times the fetch timeout (plus the idle wait) in all, however many hops it follows. */
const RENDER_DEADLINE_FACTOR = 4;
/**
 * Launch proxy, at a host name that cannot resolve. Chromium sends every request it makes itself here, and it fails.
 * Requests the route fulfils or aborts are decided before the network stack (Playwright enables the CDP Fetch domain at
 * the request stage), so they never reach it. It is a name and not an address on purpose. Observed 2026-12-11 in
 * Playwright 1.59.1 with Chromium headless shell 1208 (docs/providers.md): `WebSocketStream`, `fetchLater` and
 * `AudioWorklet.addModule` make requests that never reach the route, and with the proxy at `127.0.0.1:9` the browser
 * connected there and sent the page's chosen `CONNECT host:port`. With nothing listening that fails closed, but a
 * process that did listen would receive them. With `--host-resolver-rules=MAP * ~NOTFOUND` (below) no name resolves,
 * the proxy's included, so no socket is opened and no DNS query is made, whatever runs on this machine.
 */
export const UNREACHABLE_PROXY = 'http://proxy.invalid:9';
/**
 * Switches that close network paths the route cannot see. Confirmed in Chromium sources 2026-12-11: `--disable-quic`
 * (components/network_session_configurator/common/network_switch_list.h) and `--force-webrtc-ip-handling-policy` with
 * the value `disable_non_proxied_udp` (content/public/common/content_switches.cc, third_party/blink/common/
 * peerconnection/webrtc_ip_handling_policy.cc). `--host-resolver-rules=MAP * ~NOTFOUND` is the backstop that does not
 * depend on a listener: observed in a NetLog (docs/providers.md) to leave no TCP connect and no resolver job for the
 * page-chosen hosts. UNVERIFIED: `--dns-prefetch-disable` was not found in current Chromium sources. The loopback
 * bypass entry makes loopback use the proxy too. Do not add `--disable-features` here: Playwright sets its own, and an
 * argument given later could replace its list.
 */
export const LAUNCH_ARGS = [
  '--host-resolver-rules=MAP * ~NOTFOUND',
  '--proxy-bypass-list=<-loopback>',
  '--disable-quic',
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--dns-prefetch-disable',
];
/**
 * APIs that open sockets or threads outside the route. Removed from every frame, before the page's own scripts.
 * `WebSocketStream` and `fetchLater` were observed to open requests the route never saw; so was
 * `audioWorklet.addModule` (see AUDIO_CONTEXTS).
 */
const REMOVED_APIS = ['Worker', 'SharedWorker', 'RTCPeerConnection', 'webkitRTCPeerConnection', 'WebTransport', 'WebSocketStream', 'fetchLater'];
/** The classes whose `audioWorklet` property loads a module from a page-chosen address, outside the route. */
const AUDIO_CONTEXTS = ['BaseAudioContext', 'AudioContext', 'OfflineAudioContext'];
/** Run in every frame before the page's own scripts. The properties are read-only, so a page cannot put an API back. */
export const INIT_SCRIPT = `for (const name of ${JSON.stringify(REMOVED_APIS)}) {
  try { Object.defineProperty(window, name, { value: undefined, configurable: false, writable: false }); } catch (e) {}
}
for (const name of ${JSON.stringify(AUDIO_CONTEXTS)}) {
  try { Object.defineProperty(window[name].prototype, 'audioWorklet', { value: undefined, configurable: false, writable: false }); } catch (e) {}
}`;
/** Resource types of a worker script. Unverified that Playwright ever reports these (see the header comment). */
const WORKER_TYPES: ReadonlySet<string> = new Set(['worker', 'sharedworker', 'serviceworker']);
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
  addInitScript(script: string): Promise<void>;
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
  chromium?: { launch(options: { headless: boolean; proxy: { server: string }; args: string[] }): Promise<PwBrowser> };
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
  /**
   * Loads the playwright module now (it does not start a browser), so a missing package is noted even if no page turns
   * out to need the browser. Never throws. Call it once before the run.
   */
  probe(): Promise<void>;
  /** What could not be done as asked (playwright missing, browser not started), for "What I could not check". */
  notes(): Unchecked[];
  close(): Promise<void>;
};

function short(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/\s+/g, ' ').trim().slice(0, 200) || 'unknown error';
}

/** The result of `work`, or undefined once `ms` have passed (the work is then left to finish or fail unseen). */
function withDeadline<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  // Promise.race subscribes to `work`, so a rejection after the deadline is handled, not unhandled.
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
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
  let loading: Promise<NonNullable<PwModule['chromium']> | undefined> | undefined;
  let starting: Promise<PwBrowser | undefined> | undefined;
  let unsafe = false;

  function note(what: string, reason: string): void {
    if (!notes.some((n) => n.what === what)) notes.push({ what, reason });
  }

  /** The chromium launcher, or undefined (with a note) when playwright cannot be loaded. Never throws. */
  function load(): Promise<NonNullable<PwModule['chromium']> | undefined> {
    loading ??= (async () => {
      let loaded: PwModule;
      try {
        loaded = (await loadPlaywright()) as PwModule;
      } catch {
        note(BROWSER_MISSING_NOTE, NOTE_REASON);
        return undefined;
      }
      const chromium = loaded?.chromium ?? loaded?.default?.chromium;
      if (!chromium) note(BROWSER_MISSING_NOTE, NOTE_REASON);
      return chromium;
    })();
    return loading;
  }

  function start(): Promise<PwBrowser | undefined> {
    starting ??= (async () => {
      const chromium = await load();
      if (!chromium) return undefined;
      try {
        return await chromium.launch({ headless: true, proxy: { server: UNREACHABLE_PROXY }, args: LAUNCH_ARGS });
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
      await context.addInitScript(INIT_SCRIPT);
      const page = await context.newPage();

      await context.routeWebSocket(/.*/, (ws) => ws.close());
      const answer = async (route: PwRoute): Promise<void> => {
        const request = route.request();
        const target = request.url();
        const block = (): Promise<void> => route.abort('blockedbyclient');
        state.requests += 1;
        if (state.requests > MAX_REQUESTS) return block();
        const type = request.resourceType();
        if (request.method() !== 'GET' || BLOCKED_TYPES.has(type) || WORKER_TYPES.has(type)) return block();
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
      };
      // Playwright does not hand a handler's rejection to goto, so one that escaped here would be an unhandled
      // rejection and end the process. Whatever goes wrong (a body stream that fails, a context closed under a request
      // in flight), the request is aborted, and an abort that fails too is ignored.
      await context.route('**/*', async (route) => {
        try {
          await answer(route);
        } catch {
          await route.abort('failed').catch(() => undefined);
        }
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
      // content() has no timeout of its own and needs the renderer to answer; a page that spins the main thread, or builds
      // a huge DOM, must cost this fetch no more than its deadline and the size limit the plain fetch has too.
      const rendered = await withDeadline(page.content(), options.timeoutMs);
      if (rendered === undefined || Buffer.byteLength(rendered) > options.maxBytes) return undefined;
      const parsed = parseHtml(rendered, finalUrl);
      return { url, finalUrl, status, ...parsed, fetchedAt: new Date().toISOString(), fromCache: false, empty: parsed.text.length < MIN_TEXT_CHARS };
    } finally {
      await context.close().catch(() => undefined);
    }
  }

  const browserFetch: typeof fetchPage = async (url, options) => {
    const plain = await fallback(url, options);
    // Only a page whose HTML loaded and held little text is worth a browser. A PDF, an oversize body, a robots.txt
    // block, a refused address, a network error and an error status must stay as they are.
    if (!plain.thin || plain.status < 200 || plain.status >= 300 || unsafe) return plain;
    const browser = await start();
    if (!browser || unsafe) return plain;
    let rendered: OpenedPage | undefined;
    try {
      rendered = await withDeadline(render(browser, url, options), options.timeoutMs * RENDER_DEADLINE_FACTOR + Math.min(IDLE_WAIT_MS, options.timeoutMs));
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
    async probe(): Promise<void> {
      await load();
    },
    notes: (): Unchecked[] => notes.map((n) => ({ ...n })),
    async close(): Promise<void> {
      const browser = await starting?.catch(() => undefined);
      await browser?.close().catch(() => undefined);
    },
  });
}
