import { describe, expect, it } from 'vitest';
import { decideVerdict } from '../src/pipeline/verdict.js';
import type { Earning, Facts, Rival, Thresholds } from '../src/types.js';

const T: Thresholds = { crowdedDirectRivals: 5, crowdedFreeRatings: 10000, lowConfidenceMinPages: 15 };

function rival(n: number, facts: Facts = {}, url = `https://tool${n}.example/pricing`): Rival {
  return {
    name: `Tool${n}`,
    url,
    label: 'direct',
    evidence: 'does the job',
    facts,
    firstFoundIn: { source: 'web', query: 'q' },
  };
}

function rivals(count: number, facts: Facts = {}): Rival[] {
  return Array.from({ length: count }, (_, i) => rival(i + 1, facts));
}

const APP_STORE = 'https://apps.apple.com/gb/app/freebook/id123456789';
const PLAY = 'https://play.google.com/store/apps/details?id=com.freebook.app';

function decide(over: Partial<Parameters<typeof decideVerdict>[0]> = {}): ReturnType<typeof decideVerdict> {
  return decideVerdict({
    direct: [],
    earnings: [],
    pagesOpened: 20,
    mainSourceUnavailable: false,
    broadenedRetryRan: false,
    thresholds: T,
    ...over,
  });
}

describe('decideVerdict: the rules in order', () => {
  it('rule 1: 5 direct rivals is CROWDED', () => {
    const v = decide({ direct: rivals(5) });
    expect(v.name).toBe('CROWDED');
    expect(v.reason).toBe('5 direct rivals with live product pages, 0 with a free tier: CROWDED (rule 1)');
  });

  it('rule 1 counts the free tier rivals in the reason', () => {
    const direct = [...rivals(4, { freeTier: true }), rival(9)];
    expect(decide({ direct }).reason).toBe('5 direct rivals with live product pages, 4 with a free tier: CROWDED (rule 1)');
  });

  it('uses the thresholds it is given, not the defaults', () => {
    expect(decide({ direct: rivals(2), thresholds: { ...T, crowdedDirectRivals: 2 } }).name).toBe('CROWDED');
    expect(decide({ direct: rivals(5), thresholds: { ...T, crowdedDirectRivals: 6 } }).name).toBe('CONTESTED');
  });

  it('rule 2: one free direct rival with 10,000 ratings on its App Store page is CROWDED', () => {
    const v = decide({ direct: [rival(1, { isFree: true, ratingsCount: 10000 }, APP_STORE)] });
    expect(v.name).toBe('CROWDED');
    expect(v.reason).toBe('Tool1 is free with 10,000 ratings on its store page: CROWDED (rule 2)');
  });

  it('rule 2 also accepts a Google Play page the web linked to', () => {
    expect(decide({ direct: [rival(1, { isFree: true, ratingsCount: 25000 }, PLAY)] }).name).toBe('CROWDED');
  });

  it('9,999 ratings is CONTESTED', () => {
    const v = decide({ direct: [rival(1, { isFree: true, ratingsCount: 9999 }, APP_STORE)] });
    expect(v.name).toBe('CONTESTED');
    expect(v.reason).toBe('1 direct rival with live product pages, 0 with a free tier: CONTESTED (rule 3)');
  });

  it('a free tier beside paid plans (isFree false) is CONTESTED and does not set Free incumbent', () => {
    const v = decide({ direct: [rival(1, { freeTier: true, isFree: false, ratingsCount: 50000 }, APP_STORE)] });
    expect(v.name).toBe('CONTESTED');
    expect(v.flags.freeIncumbent).toBe(false);
  });

  it('10,000 ratings on a page that is not a store page is CONTESTED', () => {
    const v = decide({ direct: [rival(1, { isFree: true, ratingsCount: 10000 }, 'https://freebook.example/')] });
    expect(v.name).toBe('CONTESTED');
  });

  it('a store address on a look-alike host is not a store page', () => {
    const v = decide({ direct: [rival(1, { isFree: true, ratingsCount: 10000 }, 'https://apps.apple.com.evil.example/app/id123456789')] });
    expect(v.name).toBe('CONTESTED');
  });

  it('a free rival with no ratings count is not rule 2', () => {
    expect(decide({ direct: [rival(1, { isFree: true }, APP_STORE)] }).name).toBe('CONTESTED');
  });

  it('a missing ratings count is not read as 0 even when the ratings threshold is 0', () => {
    const v = decide({ direct: [rival(1, { isFree: true }, APP_STORE)], thresholds: { ...T, crowdedFreeRatings: 0 } });
    expect(v.name).toBe('CONTESTED');
  });

  it('rule 3: 1 to 4 direct rivals is CONTESTED, and the reason is singular for one', () => {
    expect(decide({ direct: rivals(4) }).reason).toBe('4 direct rivals with live product pages, 0 with a free tier: CONTESTED (rule 3)');
    expect(decide({ direct: rivals(1) }).reason).toBe('1 direct rival with live product pages, 0 with a free tier: CONTESTED (rule 3)');
  });

  it('rule 4: no direct rival is OPEN ON THESE SOURCES, in the wording the report uses for none', () => {
    const v = decide();
    expect(v.name).toBe('OPEN ON THESE SOURCES');
    expect(v.reason).toBe('no direct rival found in the sources checked: OPEN ON THESE SOURCES (rule 4)');
  });

  it('says "after the broadened retry" when the retry ran, whichever verdict follows', () => {
    expect(decide({ broadenedRetryRan: true }).reason).toBe(
      'no direct rival found in the sources checked, after the broadened retry: OPEN ON THESE SOURCES (rule 4)',
    );
    expect(decide({ direct: rivals(2), broadenedRetryRan: true }).reason).toContain(', after the broadened retry: CONTESTED (rule 3)');
  });

  it('never calls the idea open without naming the sources', () => {
    expect(decide().reason).not.toContain('no competitors');
  });
});

describe('decideVerdict: flags', () => {
  it('Free incumbent: a direct rival whose isFree is true', () => {
    expect(decide({ direct: [rival(1, { isFree: true })] }).flags.freeIncumbent).toBe(true);
    expect(decide({ direct: [rival(1, { isFree: false, freeTier: true })] }).flags.freeIncumbent).toBe(false);
    expect(decide({ direct: [rival(1, {})] }).flags.freeIncumbent).toBe(false);
  });

  it('Low confidence: fewer than 15 pages opened', () => {
    expect(decide({ pagesOpened: 14 }).flags.lowConfidence).toBe(true);
    expect(decide({ pagesOpened: 15 }).flags.lowConfidence).toBe(false);
  });

  it('Low confidence: a main source unavailable, however many pages were opened', () => {
    expect(decide({ pagesOpened: 40, mainSourceUnavailable: true }).flags.lowConfidence).toBe(true);
  });

  const earning = (over: Partial<Earning>): Earning => ({ who: 'Solo', kind: 'verified', verifier: 'Stripe', url: 'https://a.example/', ...over });

  it('Someone small earns: a verified earning from a team of 2, not of 3', () => {
    expect(decide({ earnings: [earning({ teamSize: 2 })] }).flags.someoneSmallEarns).toBe(true);
    expect(decide({ earnings: [earning({ teamSize: 1 })] }).flags.someoneSmallEarns).toBe(true);
    expect(decide({ earnings: [earning({ teamSize: 3 })] }).flags.someoneSmallEarns).toBe(false);
  });

  it('Someone small earns: self-reported revenue and an unknown team size do not count', () => {
    expect(decide({ earnings: [earning({ kind: 'self-reported', verifier: undefined, teamSize: 1 })] }).flags.someoneSmallEarns).toBe(false);
    expect(decide({ earnings: [earning({})] }).flags.someoneSmallEarns).toBe(false);
  });

  it('flags are independent of the verdict', () => {
    const v = decide({ direct: rivals(5, { isFree: true }), pagesOpened: 3 });
    expect(v.name).toBe('CROWDED');
    expect(v.flags).toEqual({ freeIncumbent: true, someoneSmallEarns: false, lowConfidence: true });
  });
});
