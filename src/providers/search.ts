import type { Country, SearchHit } from '../types.js';

export interface SearchOptions {
  country: Country;
  count: number;
}

export interface SearchProvider {
  readonly name: string;
  /** USD charged per search call, copied from the dated entry in docs/providers.md. */
  readonly usdPerCall: number;
  search(q: string, opts: SearchOptions): Promise<SearchHit[]>;
}

/**
 * A failed search call. `status` is the HTTP status, or 0 for a network error or timeout.
 * `retryable` is false for failures that repeating cannot fix (bad key, quota used up).
 * The message never holds a key value.
 */
export class SearchProviderError extends Error {
  status: number;
  retryable: boolean;
  constructor(message: string, status: number, retryable: boolean) {
    super(message);
    this.name = 'SearchProviderError';
    this.status = status;
    this.retryable = retryable;
  }
}

/** Test double: replies come from a Map keyed by query text. An unknown query has no hits. */
export class FakeSearchProvider implements SearchProvider {
  readonly name = 'fake';
  readonly usdPerCall = 0;

  constructor(private readonly replies: Map<string, SearchHit[]>) {}

  async search(q: string, opts: SearchOptions): Promise<SearchHit[]> {
    return (this.replies.get(q) ?? []).slice(0, opts.count);
  }
}
