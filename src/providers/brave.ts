import type { Config } from '../config.js';
import type { SearchHit } from '../types.js';
import { SearchProviderError, type SearchOptions, type SearchProvider } from './search.js';

/** Looked up 2026-12-11, see docs/providers.md: Search plan, $5 per 1,000 requests. */
export const BRAVE_USD_PER_CALL = 0.005;

const ENDPOINT = 'https://api.search.brave.com/res/v1/web/search';
// Brave documents a maximum of 20 results per request.
const MAX_COUNT = 20;
const TIMEOUT_MS = 15_000;

interface BraveResult {
  title?: unknown;
  url?: unknown;
  description?: unknown;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** Brave says QUOTA_LIMITED (monthly quota) must not be retried until next month; RATE_LIMITED may be. */
function isQuotaLimited(body: string): boolean {
  return body.includes('QUOTA_LIMITED');
}

/** `fetchImpl` is injectable so tests never touch the network. */
export function createBraveProvider(cfg: Config, fetchImpl: typeof fetch = fetch): SearchProvider {
  if (!cfg.braveKey) throw new Error('BRAVE_SEARCH_API_KEY is not set');
  const key = cfg.braveKey;

  return {
    name: 'brave',
    usdPerCall: BRAVE_USD_PER_CALL,
    async search(q: string, opts: SearchOptions): Promise<SearchHit[]> {
      const url = new URL(ENDPOINT);
      url.searchParams.set('q', q);
      url.searchParams.set('country', opts.country.toUpperCase());
      url.searchParams.set('search_lang', 'en');
      // Brave marks query matches in titles and snippets with <strong> unless this is off.
      url.searchParams.set('text_decorations', 'false');
      url.searchParams.set('count', String(Math.min(Math.max(1, Math.floor(opts.count)), MAX_COUNT)));

      let response: Response;
      try {
        response = await fetchImpl(url, {
          headers: { Accept: 'application/json', 'X-Subscription-Token': key },
          // A redirect could carry the key header to another host, or to an address the guarded fetch never looks up.
          redirect: 'error',
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (err) {
        // Never pass the underlying message on: a client library may echo request headers.
        const kind = err instanceof Error && err.name === 'TimeoutError' ? 'timed out' : 'network error';
        throw new SearchProviderError(`0 ${kind} calling Brave Search`, 0, true);
      }

      if (!response.ok) {
        const body = await response.text().catch(() => '');
        const retryable =
          response.status >= 500 || (response.status === 429 && !isQuotaLimited(body));
        const quota = response.status === 429 && isQuotaLimited(body);
        const note = quota ? ' (monthly quota used)' : '';
        // A bad key, no credit, a forbidden plan or a used-up quota fail every call, not just this one.
        const fatal = response.status === 401 || response.status === 402 || response.status === 403 || quota;
        throw new SearchProviderError(
          `${response.status} ${response.statusText || 'error'} from Brave Search${note}`,
          response.status,
          retryable,
          fatal,
        );
      }

      let json: unknown;
      try {
        json = await response.json();
      } catch (err) {
        // The timeout also covers reading the body; a stalled body is a timeout, not bad JSON.
        if (err instanceof Error && err.name === 'TimeoutError') {
          throw new SearchProviderError('0 timed out calling Brave Search', 0, true);
        }
        throw new SearchProviderError('200 reply from Brave Search was not valid JSON', response.status, false);
      }
      const results = (json as { web?: { results?: unknown } } | null)?.web?.results;
      if (!Array.isArray(results)) return [];

      const hits: SearchHit[] = [];
      for (const r of results as BraveResult[]) {
        const hitUrl = str(r?.url);
        if (!hitUrl) continue;
        hits.push({ title: str(r.title), url: hitUrl, snippet: str(r.description), source: 'web', query: q });
      }
      return hits;
    },
  };
}
