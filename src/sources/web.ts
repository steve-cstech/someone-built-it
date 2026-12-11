import { SearchProviderError, type SearchProvider } from '../providers/search.js';
import type { Country, Query, SearchHit } from '../types.js';
import type { Source, SourceResult } from './source.js';

const RESULTS_PER_QUERY = 10;
// A provider that is down fails every call, each after a long timeout; stop paying that wait.
const MAX_CONSECUTIVE_FAILURES = 3;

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
      const perQuery: SourceResult['perQuery'] = [];
      let calls = 0;
      let failures = 0;
      let consecutive = 0;
      let firstReason: string | undefined;

      for (const query of queries) {
        calls += 1;
        try {
          const found = await provider.search(query.text, { country, count: RESULTS_PER_QUERY });
          consecutive = 0;
          perQuery.push({ query: query.text, hits: found });
          for (const hit of found) {
            if (seen.has(hit.url)) continue;
            seen.add(hit.url);
            hits.push(hit);
          }
        } catch (err) {
          failures += 1;
          consecutive += 1;
          const why = reason(err);
          firstReason ??= why;
          perQuery.push({ query: query.text, hits: [], error: why });
          // A bad key or a used-up quota fails every later call too; do not pay for them.
          if (err instanceof SearchProviderError && err.fatal) break;
          if (consecutive >= MAX_CONSECUTIVE_FAILURES) break;
        }
      }

      if (failures === 0) return { hits, calls, perQuery };
      if (hits.length === 0) return { hits, calls, perQuery, unavailable: `web: ${firstReason}` };
      return { hits, calls, perQuery, unavailable: `web: ${failures} of ${queries.length} searches failed (${firstReason})` };
    },
  };
}
