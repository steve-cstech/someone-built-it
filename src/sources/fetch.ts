import { load } from 'cheerio';
import type { OpenedPage } from '../types.js';
import type { PageCache } from './cache.js';
import { fetchRefusal, guardedFetch, isRefusal, REFUSAL_REASON } from './netguard.js';
import { createRobotsCache, ROBOTS_TIMEOUT_MS, robotsVerdict, type RobotsCache } from './robots.js';

export interface FetchOptions {
  cache: PageCache;
  userAgent: string;
  /** One budget for the whole fetch: every redirect hop and the body. */
  timeoutMs: number;
  maxBytes: number;
  fetchImpl?: typeof fetch;
  /** One per run, so each host's robots.txt is read once. Defaults to one per PageCache. */
  robotsCache?: RobotsCache;
}

const MAX_REDIRECTS = 5;
export const MIN_TEXT_CHARS = 200;
export const HTML_TYPES = /^(text\/html|application\/xhtml\+xml)\b/i;
const BLOCK_TAGS =
  'address,article,aside,blockquote,br,dd,details,div,dl,dt,fieldset,figcaption,figure,footer,form,h1,h2,h3,h4,h5,h6,header,hr,li,main,nav,ol,p,pre,section,summary,table,td,th,tr,ul';

const defaultRobotsCaches = new WeakMap<PageCache, RobotsCache>();

export function failedPage(url: string, finalUrl: string, status: number): OpenedPage {
  return { url, finalUrl, status, title: '', text: '', links: [], fetchedAt: new Date().toISOString(), fromCache: false, empty: true };
}

/** The reason for a page not opened because its site's robots.txt answered 5xx or could not be reached. */
export const ROBOTS_UNREADABLE_REASON =
  'not opened: robots.txt could not be read (server error or unreachable), so the site counts as disallowed';

/** A page this tool refused to request: status 0, with the reason that goes under "What I could not check". */
export function refusedPage(url: string, finalUrl: string): OpenedPage {
  return { ...failedPage(url, finalUrl, 0), reason: REFUSAL_REASON };
}

function isWebUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

function discard(response: Response): void {
  response.body?.cancel().catch(() => undefined);
}

/** Reads the body as text, giving up (undefined) once it is over `maxBytes`. */
export async function readBody(response: Response, maxBytes: number): Promise<string | undefined> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    discard(response);
    return undefined;
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      // Not awaited: some streams only settle a cancel once their other readers are done.
      reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  const bytes = Buffer.concat(chunks);
  const charset = /charset\s*=\s*["']?([\w.:-]+)/i.exec(response.headers.get('content-type') ?? '')?.[1];
  try {
    return new TextDecoder(charset ?? 'utf-8').decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** The parts of a parsed DOM node that `separateNumbersFromWords` reads. */
interface DomNode {
  type: string;
  name?: string;
  data?: string;
  children?: DomNode[];
}

/** Superscripts and subscripts sit against their neighbours on purpose: "3<sup>rd</sup>", "H<sub>2</sub>O". */
const RAISED_TAGS = new Set(['sup', 'sub']);

/**
 * Whether joining two neighbouring text pieces with nothing would glue a number to a word ("$0" + "forever") or a word
 * to an amount ("or" + "$34.99"). A word must be two letters or more, so a unit such as "12" + "K" stays one count.
 */
function gluesNumberAndWord(left: string, right: string): boolean {
  return (/\d$/u.test(left) && /^\p{L}{2}/u.test(right)) || (/\p{L}$/u.test(left) && /^[\p{Sc}\d]/u.test(right));
}

/**
 * Pages often set a price and its period in neighbouring inline tags with no space, leaving the gap to CSS:
 * `<span>$0</span><span class="ml-2">forever</span>`. Plain text then reads "$0forever". This puts a space at a tag
 * boundary only where a number and a word would otherwise be glued, so a word split across tags ("Hive<b>Log</b>")
 * and a number split across tags ("£4<span>.95</span>") stay whole.
 */
function separateNumbersFromWords(roots: DomNode[]): void {
  let previous: { data: string; raised: boolean } | undefined;
  const visit = (node: DomNode, raised: boolean): void => {
    if (node.type === 'text') {
      const data = node.data ?? '';
      if (data === '') return;
      if (previous && !previous.raised && !raised && gluesNumberAndWord(previous.data, data)) node.data = ` ${data}`;
      previous = { data, raised };
      return;
    }
    const inside = raised || RAISED_TAGS.has(node.name ?? '');
    for (const child of node.children ?? []) visit(child, inside);
  };
  for (const root of roots) visit(root, false);
}

export function parseHtml(html: string, finalUrl: string): { title: string; text: string; links: string[] } {
  const $ = load(html);
  const title = collapse($('title').first().text());

  let base = finalUrl;
  const baseHref = $('base[href]').first().attr('href');
  if (baseHref) {
    try {
      base = new URL(baseHref, finalUrl).href;
    } catch {
      // A bad <base> is ignored, as browsers do.
    }
  }
  const links = new Set<string>();
  $('a[href]').each((_, el) => {
    const href = ($(el).attr('href') ?? '').trim();
    if (!href) return;
    try {
      const resolved = new URL(href, base);
      // mailto:, tel: and javascript: are not pages.
      if (resolved.protocol === 'http:' || resolved.protocol === 'https:') links.add(resolved.href);
    } catch {
      // An unparseable href is skipped.
    }
  });

  $('script, style, noscript, template, head').remove();
  separateNumbersFromWords(($('body').length ? $('body').get() : $.root().get()) as unknown as DomNode[]);
  // text() joins neighbouring blocks with nothing, which would glue "a</p><p>b" into "ab".
  $(BLOCK_TAGS).each((_, el) => {
    $(el).before(' ').after(' ');
  });
  const text = collapse($('body').length ? $('body').text() : $.root().text());
  return { title, text, links: [...links] };
}

async function loadPage(url: string, opts: FetchOptions, fetchImpl: typeof fetch, robotsCache: RobotsCache): Promise<OpenedPage> {
  const signal = AbortSignal.timeout(opts.timeoutMs);
  let current = url;
  let response: Response | undefined;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!isWebUrl(current)) return failedPage(url, current, 0);
    // Every hop is checked before anything is sent (a literal private address, a local name). A name that resolves
    // to a private address is refused later, at connection time, by the guarded fetch.
    if (fetchRefusal(current)) return refusedPage(url, current);
    const robots = await robotsVerdict(current, opts.userAgent, fetchImpl, robotsCache, Math.min(opts.timeoutMs, ROBOTS_TIMEOUT_MS));
    if (robots === 'unreadable') return { ...failedPage(url, current, -1), reason: ROBOTS_UNREADABLE_REASON };
    if (robots === 'disallowed') return failedPage(url, current, -1);
    let res: Response;
    try {
      res = await fetchImpl(current, {
        headers: { 'User-Agent': opts.userAgent, Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1' },
        redirect: 'manual',
        signal,
      });
    } catch (err) {
      if (isRefusal(err)) return refusedPage(url, current);
      throw err;
    }
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      discard(res);
      current = new URL(location, current).href;
      continue;
    }
    response = res;
    break;
  }
  // Too many redirects, a loop: treated like a network failure.
  if (!response) return failedPage(url, current, 0);

  if (response.status < 200 || response.status >= 300) {
    discard(response);
    return failedPage(url, current, response.status);
  }
  if (!HTML_TYPES.test(response.headers.get('content-type') ?? '')) {
    discard(response);
    return failedPage(url, current, response.status);
  }
  const body = await readBody(response, opts.maxBytes);
  if (body === undefined) return failedPage(url, current, response.status);

  const { title, text, links } = parseHtml(body, current);
  const thin = text.length < MIN_TEXT_CHARS;
  return {
    url,
    finalUrl: current,
    status: response.status,
    title,
    text,
    links,
    fetchedAt: new Date().toISOString(),
    fromCache: false,
    empty: thin,
    ...(thin ? { thin: true } : {}),
  };
}

/**
 * Opens one page. Never throws: every failure comes back as an OpenedPage with `empty: true` and a status
 * (HTTP status, 0 for a network error, timeout, redirect loop, bad address or a refused private address (then `reason` says
 * so), -1 for a robots.txt disallow, or a robots.txt that answered 5xx or could not be reached).
 * Only 2xx answers are cached, so a transient failure or a robots block is tried again next time.
 */
export async function fetchPage(url: string, opts: FetchOptions): Promise<OpenedPage> {
  const cached = opts.cache.get(url);
  if (cached) return cached;

  const fetchImpl = opts.fetchImpl ?? guardedFetch();
  let robotsCache = opts.robotsCache ?? defaultRobotsCaches.get(opts.cache);
  if (!robotsCache) {
    robotsCache = createRobotsCache();
    defaultRobotsCaches.set(opts.cache, robotsCache);
  }

  let page: OpenedPage;
  try {
    page = await loadPage(url, opts, fetchImpl, robotsCache);
  } catch {
    return failedPage(url, url, 0);
  }
  if (page.status >= 200 && page.status < 300) {
    try {
      opts.cache.put(page);
    } catch {
      // The cache is an optimisation; a full disk must not lose a page that loaded.
    }
  }
  return page;
}
