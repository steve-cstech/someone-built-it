import type { Country, Query, SearchHit } from '../types.js';
import type { Source, SourceResult } from './source.js';

const SEARCH_URL = 'https://itunes.apple.com/search';
const RESULTS_PER_QUERY = 10;
const SNIPPET_MAX = 300;
const REQUEST_TIMEOUT_MS = 15_000;
// Apple documents "approximately 20 calls per minute (subject to change)" (docs/providers.md).
// One call every 3 seconds keeps every 60 second window at 20 calls or fewer.
const MIN_GAP_MS = 3000;
// A throttled or down service fails every call; stop paying that wait.
const MAX_CONSECUTIVE_FAILURES = 3;

class AppStoreError extends Error {
  constructor(
    message: string,
    /** True when every later call would fail too (throttled or refused), so the source stops. */
    readonly fatal: boolean,
  ) {
    super(message);
  }
}

function reason(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/\s+/g, ' ').trim().slice(0, 200) || 'unknown error';
}

function snippetOf(description: unknown): string {
  if (typeof description !== 'string') return '';
  const flat = description.replace(/\s+/g, ' ').trim();
  return flat.length <= SNIPPET_MAX ? flat : `${flat.slice(0, SNIPPET_MAX - 1).trimEnd()}…`;
}

function toHit(raw: unknown, query: string): SearchHit | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  const id = typeof r['trackId'] === 'number' || typeof r['trackId'] === 'string' ? String(r['trackId']) : '';
  const url = r['trackViewUrl'];
  if (!id || typeof url !== 'string' || !url) return undefined;
  const name = r['trackName'];
  return {
    title: typeof name === 'string' && name ? name : id,
    url,
    snippet: snippetOf(r['description']),
    source: 'appstore',
    query,
    appStoreId: id,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The App Store source: Apple's public search endpoint (the iTunes Search API), software only.
 * Calls are spaced to stay under the documented limit, and the spacing carries across search() calls.
 */
export function createAppStoreSource(fetchImpl: typeof fetch = fetch): Source {
  let lastCallAt: number | undefined;

  async function callOnce(term: string, country: Country): Promise<unknown[]> {
    if (lastCallAt !== undefined) {
      const wait = lastCallAt + MIN_GAP_MS - Date.now();
      if (wait > 0) await sleep(wait);
    }
    lastCallAt = Date.now();

    const url = new URL(SEARCH_URL);
    url.searchParams.set('term', term);
    url.searchParams.set('country', country.toUpperCase());
    url.searchParams.set('media', 'software');
    url.searchParams.set('entity', 'software');
    url.searchParams.set('limit', String(RESULTS_PER_QUERY));

    let res: Response;
    try {
      // redirect: 'error': the guarded fetch checks one address per call, so a redirect must not be followed inside it.
      res = await fetchImpl(url, { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (err) {
      throw new AppStoreError(reason(err), false);
    }
    if (!res.ok) {
      throw new AppStoreError(`${res.status} ${res.statusText}`.trim(), res.status === 403 || res.status === 429);
    }
    let body: unknown;
    try {
      body = JSON.parse(await res.text());
    } catch {
      throw new AppStoreError('reply was not valid JSON', false);
    }
    const results = typeof body === 'object' && body !== null ? (body as Record<string, unknown>)['results'] : undefined;
    if (!Array.isArray(results)) {
      const message = typeof body === 'object' && body !== null ? (body as Record<string, unknown>)['errorMessage'] : undefined;
      throw new AppStoreError(typeof message === 'string' ? message : 'reply had no results list', false);
    }
    return results;
  }

  return {
    id: 'appstore',
    main: true,
    async search(queries: Query[], country: Country): Promise<SourceResult> {
      const seen = new Set<string>();
      const hits: SearchHit[] = [];
      const perQuery: SourceResult['perQuery'] = [];
      let calls = 0;
      let failures = 0;
      let consecutive = 0;
      let firstReason: string | undefined;

      for (const query of queries) {
        calls += 1;
        try {
          const raw = await callOnce(query.text, country);
          consecutive = 0;
          const found = raw.flatMap((r) => toHit(r, query.text) ?? []);
          perQuery.push({ query: query.text, hits: found });
          for (const hit of found) {
            const id = hit.appStoreId ?? hit.url;
            if (seen.has(id)) continue;
            seen.add(id);
            hits.push(hit);
          }
        } catch (err) {
          failures += 1;
          consecutive += 1;
          const why = reason(err);
          firstReason ??= why;
          perQuery.push({ query: query.text, hits: [], error: why });
          if (err instanceof AppStoreError && err.fatal) break;
          if (consecutive >= MAX_CONSECUTIVE_FAILURES) break;
        }
      }

      if (failures === 0) return { hits, calls, perQuery };
      if (hits.length === 0) return { hits, calls, perQuery, unavailable: `appstore: ${firstReason}` };
      return { hits, calls, perQuery, unavailable: `appstore: ${failures} of ${queries.length} searches failed (${firstReason})` };
    },
  };
}
