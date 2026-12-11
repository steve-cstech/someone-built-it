import type { Source } from '../sources/source.js';
import type { TrailWriter } from '../trail/writer.js';
import type { Country, Query, SearchHit, SourceId } from '../types.js';

export interface SearchStepResult {
  /** Every source's hits, sources in the order given, each source's hits in its own order. */
  hits: SearchHit[];
  /** One '<id>: <reason>' per source that could not be searched fully. */
  unavailable: string[];
  /**
   * Search provider calls that are billed: the web source's. App Store calls are free (see SourceResult.calls),
   * so this is the figure to multiply by the search provider's `usdPerCall`.
   */
  searchCalls: number;
  /** Provider calls made by each source, billed or not. */
  callsBySource: Partial<Record<SourceId, number>>;
}

const BILLED_SOURCES: ReadonlySet<SourceId> = new Set<SourceId>(['web']);

function reason(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/\s+/g, ' ').trim().slice(0, 200) || 'unknown error';
}

/**
 * Runs every query against every source (the sources in parallel), and records each query and each
 * source's reply to each query in the trail. A source that fails is listed as unavailable; the others go on.
 */
export async function searchAll(queries: Query[], country: Country, sources: Source[], trail: TrailWriter): Promise<SearchStepResult> {
  for (const query of queries) trail.query(query);

  const replies = await Promise.all(
    sources.map(async (source) => {
      try {
        return await source.search(queries, country);
      } catch (err) {
        // A source is meant to report its own failures; this guards the run against one that does not.
        return { hits: [], calls: 0, perQuery: [], unavailable: `${source.id}: ${reason(err)}` };
      }
    }),
  );

  const hits: SearchHit[] = [];
  const unavailable: string[] = [];
  const callsBySource: Partial<Record<SourceId, number>> = {};
  let searchCalls = 0;

  sources.forEach((source, i) => {
    const reply = replies[i];
    if (!reply) return;
    hits.push(...reply.hits);
    for (const entry of reply.perQuery) trail.hits(source.id, entry.query, entry.hits, entry.error);
    callsBySource[source.id] = (callsBySource[source.id] ?? 0) + reply.calls;
    if (BILLED_SOURCES.has(source.id)) searchCalls += reply.calls;
    if (reply.unavailable) {
      unavailable.push(reply.unavailable);
      trail.decision('search', source.id, { unavailable: reply.unavailable, hits: reply.hits.length, calls: reply.calls });
    }
  });

  return { hits, unavailable, searchCalls, callsBySource };
}
