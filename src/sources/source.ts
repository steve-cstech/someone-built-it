import type { Country, Query, SearchHit, SourceId } from '../types.js';

export interface SourceResult {
  /** De-duplicated across queries; the first query that found a page keeps the credit. */
  hits: SearchHit[];
  /**
   * Provider calls actually made (a failed call may still be billed). Not every source is billed:
   * only the web source's calls are priced (search provider `usdPerCall`); App Store calls are free,
   * so a cost figure must not sum this over every source.
   */
  calls: number;
  /** One entry per query that was run, in order, with the hits that query returned before de-duplication. */
  perQuery: Array<{ query: string; hits: SearchHit[]; error?: string }>;
  /** Set to '<id>: <reason>' when the source could not be searched fully. */
  unavailable?: string;
}

/**
 * A place the pipeline searches. A source catches its own provider errors and reports
 * `unavailable` instead of throwing, so one failing source never stops the run.
 * An unavailable `main` source sets the Low confidence flag.
 */
export interface Source {
  readonly id: SourceId;
  readonly main: boolean;
  search(queries: Query[], country: Country): Promise<SourceResult>;
}

/** Thrown by a source's setup or by tests; a source's search() reports this as `unavailable` rather than throwing. */
export class SourceUnavailable extends Error {
  constructor(
    readonly sourceId: SourceId,
    reason: string,
  ) {
    super(`${sourceId}: ${reason}`);
    this.name = 'SourceUnavailable';
  }
}
