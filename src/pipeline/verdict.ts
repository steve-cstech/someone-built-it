import { storeIds } from '../match.js';
import type { Earning, Flags, Rival, Thresholds, VerdictName } from '../types.js';

export interface VerdictInput {
  /** Direct rivals only. Each one is a page this run opened, so each has a live product page. */
  direct: Rival[];
  earnings: Earning[];
  pagesOpened: number;
  /** A source marked `main` could not be searched fully. */
  mainSourceUnavailable: boolean;
  broadenedRetryRan: boolean;
  thresholds: Thresholds;
}

export interface VerdictDecision {
  name: VerdictName;
  reason: string;
  flags: Flags;
}

/** The address is an App Store or Google Play page. Google Play is never searched; a Play page is here only because the web linked to it. */
function isStorePage(url: string): boolean {
  const ids = storeIds(url);
  return ids.appStoreId !== undefined || ids.playId !== undefined;
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/**
 * The verdict rules, in order (spec page 4):
 * 1. CROWDED: at least `crowdedDirectRivals` direct rivals with live product pages.
 * 2. CROWDED: a direct rival that is free (`isFree`, not merely a free tier) with at least `crowdedFreeRatings` ratings,
 *    read from a store page this run opened.
 * 3. CONTESTED: one or more direct rivals, fewer than rule 1 asks for.
 * 4. OPEN ON THESE SOURCES: no direct rival, said as "found in the sources checked" and never as "no competitors".
 * The flags do not depend on the verdict. The reason is one line and names the rule that decided.
 */
export function decideVerdict(input: VerdictInput): VerdictDecision {
  const { direct, earnings, thresholds: t } = input;
  const retry = input.broadenedRetryRan ? ', after the broadened retry' : '';
  const freeTier = direct.filter((r) => r.facts.freeTier === true).length;
  const counted = `${plural(direct.length, 'direct rival', 'direct rivals')} with live product pages, ${freeTier} with a free tier${retry}`;

  const flags: Flags = {
    freeIncumbent: direct.some((r) => r.facts.isFree === true),
    someoneSmallEarns: earnings.some((e) => e.kind === 'verified' && e.teamSize !== undefined && e.teamSize <= 2),
    lowConfidence: input.pagesOpened < t.lowConfidenceMinPages || input.mainSourceUnavailable,
  };

  if (direct.length >= t.crowdedDirectRivals) {
    return { name: 'CROWDED', reason: `${counted}: CROWDED (rule 1)`, flags };
  }
  const bigFree = direct.find(
    (r) => r.facts.isFree === true && r.facts.ratingsCount !== undefined && r.facts.ratingsCount >= t.crowdedFreeRatings && isStorePage(r.url),
  );
  if (bigFree) {
    const ratings = (bigFree.facts.ratingsCount as number).toLocaleString('en-GB');
    return { name: 'CROWDED', reason: `${bigFree.name} is free with ${ratings} ratings on its store page${retry}: CROWDED (rule 2)`, flags };
  }
  if (direct.length >= 1) {
    return { name: 'CONTESTED', reason: `${counted}: CONTESTED (rule 3)`, flags };
  }
  return { name: 'OPEN ON THESE SOURCES', reason: `no direct rival found in the sources checked${retry}: OPEN ON THESE SOURCES (rule 4)`, flags };
}
