import type { Country, Query, SearchHit, SourceId } from '../types.js';

export interface SourceResult {
  hits: SearchHit[];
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
