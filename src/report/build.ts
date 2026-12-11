import { normaliseUrl } from '../match.js';
import type { Country, Earning, Flags, Idea, Report, Rival, Thresholds, Unchecked, VerdictName } from '../types.js';
import { ReportSchema } from './schema.js';

/** Honesty rule 1: a rival or a figure whose address this run did not open. */
export class UnlinkedClaimError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnlinkedClaimError';
  }
}

/** Honesty rule 5: revenue labelled verified with no verifying service named. */
export class UnverifiedEarningError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnverifiedEarningError';
  }
}

/** Every report says this (spec: Google Play has no official search). */
export const GOOGLE_PLAY_NOTE: Unchecked = {
  what: 'Google Play',
  reason: 'no official search. Store pages were opened only where the web linked to them',
};

export interface BuildInput {
  idea: string;
  understood: Idea;
  country: Country;
  rivals: Rival[];
  earnings: Earning[];
  unchecked: Unchecked[];
  sourcesUnavailable: string[];
  /** Both `url` and `finalUrl` of every page that loaded this run. */
  openedUrls: Set<string>;
  pagesOpened: number;
  cappedAt?: number;
  thresholds: Thresholds;
  model: string;
  searchProvider: string;
  /** From `decideVerdict` (src/pipeline/verdict.ts). Required: a report without a verdict is not built. */
  verdict: { name: VerdictName; reason: string; flags: Flags };
  /** True when the broadened retry ran. The verdict reason then says so. */
  broadenedRetry?: boolean;
  /** ISO date to stamp on the report. Only tests set it; the default is today. */
  today?: string;
}

/** Drops keys whose value is undefined, and copies nothing else: a missing fact stays missing (rule 4). */
function copyFacts(facts: Rival['facts']): Rival['facts'] {
  return Object.fromEntries(Object.entries(facts).filter(([, v]) => v !== undefined)) as Rival['facts'];
}

export const BROADENED_RETRY_NOTE = 'after the broadened retry';

/** The spec's OPEN verdict means "none found after the broadened retry"; a verdict that rests on it says so. */
function withRetryNote(reason: string, ran: boolean): string {
  return ran && !reason.includes(BROADENED_RETRY_NOTE) ? `${reason} (${BROADENED_RETRY_NOTE})` : reason;
}

export function buildReport(input: BuildInput): Report {
  // Plain JavaScript callers and `as` casts can still leave it out; a report with an invented verdict would break rule 3.
  if (!input.verdict) throw new Error('buildReport needs a verdict: decide it with decideVerdict');
  // Rule 1: full addresses, never domains.
  const opened = new Set([...input.openedUrls].map(normaliseUrl));
  for (const r of input.rivals) {
    if (!opened.has(normaliseUrl(r.url))) {
      throw new UnlinkedClaimError(`Rival "${r.name}" links to ${r.url}, which this run did not open`);
    }
  }
  for (const e of input.earnings) {
    if (!opened.has(normaliseUrl(e.url))) {
      throw new UnlinkedClaimError(`Earning for "${e.who}" links to ${e.url}, which this run did not open`);
    }
    // Rule 5.
    if (e.kind === 'verified' && !(e.verifier ?? '').trim()) {
      throw new UnverifiedEarningError(`Earning for "${e.who}" is marked verified but names no verifying service`);
    }
  }

  const rivals = input.rivals.map((r) => ({ ...r, facts: copyFacts(r.facts) }));

  // Rule 6: a source that was unavailable is never only a number in the header.
  const unchecked: Unchecked[] = input.unchecked.map((u) => ({ ...u }));
  for (const source of input.sourcesUnavailable) {
    if (!unchecked.some((u) => u.what === source)) unchecked.push({ what: source, reason: 'source unavailable' });
  }
  if (!unchecked.some((u) => u.what === GOOGLE_PLAY_NOTE.what)) unchecked.push({ ...GOOGLE_PLAY_NOTE });

  const verdict = input.verdict;
  const report: Report = {
    idea: input.idea,
    understood: { ...input.understood },
    country: input.country,
    // Rule 7.
    checkedOn: input.today ?? new Date().toISOString().slice(0, 10),
    pagesOpened: input.pagesOpened,
    sourcesUnavailable: [...input.sourcesUnavailable],
    direct: rivals.filter((r) => r.label === 'direct'),
    partial: rivals.filter((r) => r.label === 'partial'),
    earnings: input.earnings.map((e) => ({ ...e })),
    unchecked,
    verdict: verdict.name,
    verdictReason: withRetryNote(verdict.reason, input.broadenedRetry === true),
    flags: { ...verdict.flags },
    thresholds: { ...input.thresholds },
    model: input.model,
    searchProvider: input.searchProvider,
  };
  if (input.cappedAt !== undefined) report.cappedAt = input.cappedAt;
  return ReportSchema.parse(report);
}
