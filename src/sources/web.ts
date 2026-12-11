import { SearchProviderError, type SearchProvider } from '../providers/search.js';
import type { Country, Query, SearchHit } from '../types.js';
import type { Source, SourceResult } from './source.js';

const RESULTS_PER_QUERY = 10;

function reason(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/\s+/g, ' ').trim().slice(0, 200) || 'unknown error';
}

export function createWebSource(provider: SearchProvider): Source {
  return {
    id: 'web',
    main: true,
    async search(queries: Query[], country: Country): Promise<SourceResult> {
      const seen = new Set<string>();
      const hits: SearchHit[] = [];
      let failures = 0;
      let firstReason: string | undefined;

      for (const query of queries) {
        try {
          const found = await provider.search(query.text, { country, count: RESULTS_PER_QUERY });
          for (const hit of found) {
            if (seen.has(hit.url)) continue;
            seen.add(hit.url);
            hits.push(hit);
          }
        } catch (err) {
          failures += 1;
          firstReason ??= reason(err);
          // A bad key or a used-up quota fails every later call too; do not pay for them.
          if (err instanceof SearchProviderError && !err.retryable) break;
        }
      }

      if (failures === 0) return { hits };
      if (hits.length === 0) return { hits, unavailable: `web: ${firstReason}` };
      return { hits, unavailable: `web: ${failures} of ${queries.length} searches failed (${firstReason})` };
    },
  };
}
