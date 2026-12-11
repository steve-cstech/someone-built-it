import { mapLimit } from '../limit.js';
import { isTrackingParam, normaliseDomain, normaliseName, normaliseUrl, rivalKey, storeIds } from '../match.js';
import { hostRefusal } from '../sources/netguard.js';
import type { TrailWriter } from '../trail/writer.js';
import type { Candidate, OpenedPage, SearchHit, Unchecked } from '../types.js';

/** At most this many pages in flight, and at least this long between two requests to one host (spec: quick targets about 2 minutes). */
export const OPEN_CONCURRENCY = 6;
export const MIN_HOST_GAP_MS = 1000;

const PRODUCT_PATHS: ReadonlySet<string> = new Set(['', '/pricing', '/features', '/plans']);
const TITLE_SEPARATORS = /\s+[-–—|·•]\s+|\s*[|–—]\s*|:\s+/;

/** The address as the search provider gave it, minus tracking parameters and the fragment. */
function cleanUrl(url: string): string {
  try {
    const u = new URL(url);
    for (const name of [...u.searchParams.keys()]) if (isTrackingParam(name)) u.searchParams.delete(name);
    u.hash = '';
    return u.href;
  } catch {
    return url;
  }
}

/** True for a site's root or its /pricing, /features or /plans page: where a product describes itself. */
function isProductLike(url: string): boolean {
  try {
    return PRODUCT_PATHS.has(new URL(normaliseUrl(url)).pathname.replace(/\/+$/, ''));
  } catch {
    return false;
  }
}

function titleSegments(title: string): string[] {
  return title
    .split(TITLE_SEPARATORS)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * The product name from a page title. For a product's own domain, the segment that matches the domain, else the
 * first segment, else the domain. For a shared host (GitHub, Reddit, Google Play, YouTube) the host's name is
 * never the product, so the first segment of the title is used (for a GitHub repo, `owner/repo`).
 */
function nameFor(hits: SearchHit[], chosen: SearchHit, key: string): string {
  if (key.startsWith('appstore:')) {
    const store = hits.find((h) => h.source === 'appstore' && h.title.trim());
    if (store) return store.title.trim();
  }
  const host = normaliseDomain(chosen.url);
  const label = normaliseName(host.split('.')[0] ?? '');
  const ordered = [chosen, ...hits.filter((h) => h !== chosen)];
  let firstSegment: string | undefined;
  for (const h of ordered) {
    const segments = titleSegments(h.title);
    firstSegment ??= segments[0];
    if (!key.startsWith('domain:') || label.length < 3) continue;
    const match = segments.find((s) => {
      const n = normaliseName(s);
      return n.includes(label) || (n.length >= 3 && label.includes(n));
    });
    if (match) return match;
  }
  return firstSegment ?? host;
}

function rank(key: string, chosenUrl: string): number {
  if (key.startsWith('appstore:')) return 1;
  if (key.startsWith('domain:')) return isProductLike(chosenUrl) ? 2 : 3;
  return 4;
}

/** Adds a refused address to `unchecked`, once per name and address. */
export function addRefused(unchecked: Unchecked[], name: string, url: string, refusal: string): void {
  const what = `${name} (${url})`;
  if (!unchecked.some((u) => u.what === what)) unchecked.push({ what, reason: `not opened: ${refusal}` });
}

/**
 * One candidate per product. Hits are keyed with `rivalKey`, so `www.`, a trailing slash, `utm_*` and
 * http against https collapse (Review Focus 2) while a shared host (Reddit, YouTube, news) never merges
 * different pages. Hits that are not public http(s) hosts (localhost, *.local, *.internal, IP literals, other
 * schemes) are dropped, trailed and, when `unchecked` is given, added to it with the reason (the report lists them
 * under "What I could not check"). With `options.perPage` every distinct page (by `normaliseUrl`) is its own candidate
 * and keeps the address the search gave. Order: App Store candidates alternate with web candidates on a product's own
 * domain (product-like pages first, then the others), so App Store hits cannot use up the page cap before any web-only
 * product is opened (found on the first real run, 11 Dec 2026); shared-host hits come last. First-seen order within a group.
 */
export function toCandidates(
  hits: SearchHit[],
  trail?: TrailWriter,
  unchecked?: Unchecked[],
  options: { perPage?: boolean } = {},
): Candidate[] {
  const groups = new Map<string, SearchHit[]>();
  for (const hit of hits) {
    // Only public web hosts are candidates. The fetch step refuses private addresses again at connection time.
    const refusal = hostRefusal(hit.url);
    if (refusal) {
      trail?.decision('candidates', hit.url, { key: hit.title, outcome: 'dropped', reason: refusal });
      if (unchecked) addRefused(unchecked, hit.title, hit.url, refusal);
      continue;
    }
    // perPage: the page a search returned is the page to read (a founder's post on a multi-post host), so one
    // candidate per distinct address, and never the host's root in its place.
    const key = options.perPage ? `page:${normaliseUrl(hit.url)}` : rivalKey({ url: hit.url, name: hit.title, appStoreId: hit.appStoreId });
    const group = groups.get(key);
    if (group) group.push(hit);
    else groups.set(key, [hit]);
  }

  const ranked = [...groups.entries()].map(([key, group], order) => {
    const first = group[0] as SearchHit;
    const chosen = key.startsWith('domain:')
      ? (group.find((h) => isProductLike(h.url)) ?? first)
      : (group.find((h) => h.source === 'appstore') ?? first);
    const url = cleanUrl(chosen.url);
    const appStoreId = group.find((h) => h.appStoreId)?.appStoreId ?? group.map((h) => storeIds(h.url).appStoreId).find(Boolean);
    const candidate: Candidate = {
      key,
      name: nameFor(group, chosen, key),
      url,
      firstFoundIn: { source: first.source, query: first.query },
      ...(appStoreId ? { appStoreId } : {}),
    };
    return { candidate, rank: rank(key, url), order };
  });

  ranked.sort((a, b) => a.rank - b.rank || a.order - b.order);
  const store = ranked.filter((r) => r.rank === 1).map((r) => r.candidate);
  const webSites = ranked.filter((r) => r.rank === 2 || r.rank === 3).map((r) => r.candidate);
  const shared = ranked.filter((r) => r.rank === 4).map((r) => r.candidate);
  const alternated: Candidate[] = [];
  for (let i = 0; i < Math.max(store.length, webSites.length); i++) {
    if (i < store.length) alternated.push(store[i] as Candidate);
    if (i < webSites.length) alternated.push(webSites[i] as Candidate);
  }
  return [...alternated, ...shared];
}

/**
 * Whether products named on this page should become candidates. Not on an App Store or Google Play page: the links
 * there are the store suggesting other apps, mostly unrelated (the first real run found 412 that way).
 */
export function discoveryAllowed(pageUrl: string): boolean {
  const ids = storeIds(pageUrl);
  return !ids.appStoreId && !ids.playId;
}

export interface OpenOptions {
  /** The run's cap on fetch attempts. */
  maxPages: number;
  /** Fetch attempts already made this run, which count against the cap. */
  fetchAttemptsSoFar: number;
  fetch: (url: string) => Promise<OpenedPage>;
  trail: TrailWriter;
}

export interface OpenResult {
  opened: { candidate: Candidate; page: OpenedPage }[];
  unchecked: Unchecked[];
  fetchAttempts: number;
  cappedAt?: number;
}

function describe(candidate: Candidate): string {
  return `${candidate.name} (${candidate.url})`;
}

function failedReason(page: OpenedPage): string {
  if (page.reason) return page.reason;
  return page.status === -1 ? 'not opened: robots.txt disallows it' : `page returned empty or failed to load (status ${page.status})`;
}

function failedPage(url: string): OpenedPage {
  return { url, finalUrl: url, status: 0, title: '', text: '', links: [], fetchedAt: new Date().toISOString(), fromCache: false, empty: true };
}

/**
 * Opens the candidates in priority order, up to the cap. The ones to open are chosen before any fetch starts,
 * so which pages are opened never depends on which request finishes first. A page that is empty, failed or
 * blocked by robots.txt is `unchecked`, never `opened`, so it cannot back a row in the report.
 */
export async function openCandidates(candidates: Candidate[], opts: OpenOptions): Promise<OpenResult> {
  const budget = Math.max(0, opts.maxPages - opts.fetchAttemptsSoFar);
  const chosen = candidates.slice(0, budget);
  const skipped = candidates.slice(budget);

  const unchecked: Unchecked[] = [];
  const opened: OpenResult['opened'] = [];

  const pages = await mapLimit(
    chosen,
    async (candidate) => {
      let page: OpenedPage;
      try {
        page = await opts.fetch(candidate.url);
      } catch {
        // fetchPage never throws; a replacement fetch that does is treated as a network failure.
        page = failedPage(candidate.url);
      }
      opts.trail.page(page);
      return page;
    },
    { concurrency: OPEN_CONCURRENCY, hostOf: (c) => normaliseDomain(c.url), minHostGapMs: MIN_HOST_GAP_MS },
  );

  chosen.forEach((candidate, i) => {
    const page = pages[i] as OpenedPage;
    const base = { key: candidate.key, status: page.status, fromCache: page.fromCache };
    if (page.empty) {
      const reason = failedReason(page);
      unchecked.push({ what: describe(candidate), reason });
      opts.trail.decision('open', candidate.url, { ...base, outcome: 'unchecked', reason });
    } else {
      opened.push({ candidate, page });
      opts.trail.decision('open', candidate.url, { ...base, outcome: 'opened' });
    }
  });

  for (const candidate of skipped) {
    const reason = 'not opened: --max-pages cap reached';
    unchecked.push({ what: describe(candidate), reason });
    opts.trail.decision('open', candidate.url, { key: candidate.key, outcome: 'unchecked', reason });
  }

  return {
    opened,
    unchecked,
    fetchAttempts: chosen.length,
    ...(skipped.length > 0 ? { cappedAt: opts.maxPages } : {}),
  };
}
