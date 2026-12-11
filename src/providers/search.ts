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
 * `retryable` is false for failures that repeating the same call cannot fix.
 * `fatal` is true when every later call would fail too (bad key, no credit, quota used up), so a
 * source should stop searching; a failure about one request (a 400 for one bad query) is not fatal.
 * The message never holds a key value.
 */
export class SearchProviderError extends Error {
  status: number;
  retryable: boolean;
  fatal: boolean;
  constructor(message: string, status: number, retryable: boolean, fatal = false) {
    super(message);
    this.name = 'SearchProviderError';
    this.status = status;
    this.retryable = retryable;
    this.fatal = fatal;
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
