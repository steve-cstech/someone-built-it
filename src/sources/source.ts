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

const REASON_MAX = 200;
const SNIPPET_MAX = 300;

/** A failure as one line for the report and trail: whitespace collapsed, at most 200 characters. */
export function errorReason(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/\s+/g, ' ').trim().slice(0, REASON_MAX) || 'unknown error';
}

/** A search hit's description as one line of at most 300 characters; anything that is not a string is ''. */
export function snippetOf(description: unknown): string {
  if (typeof description !== 'string') return '';
  const flat = description.replace(/\s+/g, ' ').trim();
  return flat.length <= SNIPPET_MAX ? flat : `${flat.slice(0, SNIPPET_MAX - 1).trimEnd()}…`;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
