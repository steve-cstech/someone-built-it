import { describe, expect, it } from 'vitest';
import { buildReport, GOOGLE_PLAY_NOTE, UnlinkedClaimError, UnverifiedEarningError } from '../src/report/build.js';
import { ReportSchema } from '../src/report/schema.js';
import type { Earning, Idea, Rival, Thresholds } from '../src/types.js';

const UNDERSTOOD: Idea = {
  raw: 'Pottery studios want to sell class places online',
  job: 'sell class places',
  audience: 'pottery studios',
  where: 'unspecified',
  platform: 'web',
};
const THRESHOLDS: Thresholds = { crowdedDirectRivals: 5, crowdedFreeRatings: 10000, lowConfidenceMinPages: 15 };

function rival(over: Partial<Rival> = {}): Rival {
  return {
    name: 'ClayBook',
    url: 'https://claybook.example/pricing',
    label: 'direct',
    evidence: 'ClayBook sells class places for pottery studios.',
    facts: { price: '£12 a month' },
    firstFoundIn: { source: 'web', query: 'pottery class booking' },
    ...over,
  };
}

function input(over: Partial<Parameters<typeof buildReport>[0]> = {}): Parameters<typeof buildReport>[0] {
  return {
    idea: UNDERSTOOD.raw,
    understood: UNDERSTOOD,
    country: 'gb',
    rivals: [rival()],
    earnings: [],
    unchecked: [],
    sourcesUnavailable: [],
    openedUrls: new Set(['https://claybook.example/pricing']),
    pagesOpened: 1,
    thresholds: THRESHOLDS,
    model: 'test-model',
    searchProvider: 'test-search',
    verdict: {
      name: 'CONTESTED',
      reason: '1 direct rival with live product pages, 0 with a free tier: CONTESTED (rule 3)',
      flags: { freeIncumbent: false, someoneSmallEarns: false, lowConfidence: true },
    },
    ...over,
  };
}

describe('buildReport honesty rules', () => {
  it('rule 1: a rival whose url was not opened throws and names the rival', () => {
    expect(() => buildReport(input({ openedUrls: new Set() }))).toThrow(UnlinkedClaimError);
    expect(() => buildReport(input({ openedUrls: new Set() }))).toThrow(/ClayBook/);
  });

  it('rule 1: compares full addresses, not domains', () => {
    const openedUrls = new Set(['https://claybook.example/blog']);
    expect(() => buildReport(input({ openedUrls }))).toThrow(UnlinkedClaimError);
  });

  it('rule 1: an App Store rival id2 fails when only App Store page id1 was opened', () => {
    const r = rival({ name: 'Studio App', url: 'https://apps.apple.com/gb/app/studio/id2', appStoreId: '2' });
    const openedUrls = new Set(['https://apps.apple.com/gb/app/studio/id1']);
    expect(() => buildReport(input({ rivals: [r], openedUrls }))).toThrow(/Studio App/);
  });

  it('rule 1: http, www and a trailing slash do not make a different page', () => {
    const r = rival({ url: 'http://www.a.com/pricing/' });
    const report = buildReport(input({ rivals: [r], openedUrls: new Set(['https://a.com/pricing']) }));
    expect(report.direct).toHaveLength(1);
  });

  it('rule 1: the url on an earning must have been opened too', () => {
    const earning: Earning = { who: 'Solo Maker', amount: '$900 a month', kind: 'self-reported', url: 'https://maker.example/revenue' };
    expect(() => buildReport(input({ earnings: [earning] }))).toThrow(UnlinkedClaimError);
    expect(() => buildReport(input({ earnings: [earning] }))).toThrow(/Solo Maker/);
    const ok = buildReport(
      input({ earnings: [earning], openedUrls: new Set(['https://claybook.example/pricing', 'https://maker.example/revenue']) }),
    );
    expect(ok.earnings).toHaveLength(1);
  });

  it('rule 5: a verified earning without a verifier throws', () => {
    const earning: Earning = { who: 'Solo Maker', amount: '$900 a month', kind: 'verified', url: 'https://claybook.example/pricing' };
    expect(() => buildReport(input({ earnings: [earning] }))).toThrow(UnverifiedEarningError);
    expect(() => buildReport(input({ earnings: [{ ...earning, verifier: '  ' }] }))).toThrow(UnverifiedEarningError);
    const ok = buildReport(input({ earnings: [{ ...earning, verifier: 'Stripe' }] }));
    expect(ok.earnings[0]?.verifier).toBe('Stripe');
  });

  it('rule 4: facts are copied as given and never filled', () => {
    const report = buildReport(input({ rivals: [rival({ facts: { price: 'Free', isFree: true } })] }));
    expect(report.direct[0]?.facts).toEqual({ price: 'Free', isFree: true });
    const blank = buildReport(input({ rivals: [rival({ facts: {} })] }));
    expect(blank.direct[0]?.facts).toEqual({});
  });

  it('rule 6: every unavailable source also appears under what could not be checked', () => {
    const report = buildReport(input({ sourcesUnavailable: ['appstore'] }));
    expect(report.unchecked.some((u) => u.what.includes('appstore'))).toBe(true);
    const named = buildReport(
      input({ sourcesUnavailable: ['appstore'], unchecked: [{ what: 'appstore', reason: 'HTTP 429' }] }),
    );
    expect(named.unchecked.filter((u) => u.what === 'appstore')).toHaveLength(1);
    expect(named.sourcesUnavailable).toEqual(['appstore']);
  });

  it('rule 7: pagesOpened and checkedOn are set, and checkedOn is today by default', () => {
    const report = buildReport(input({ pagesOpened: 7 }));
    expect(report.pagesOpened).toBe(7);
    expect(report.checkedOn).toBe(new Date().toISOString().slice(0, 10));
    expect(buildReport(input({ today: '2026-12-11' })).checkedOn).toBe('2026-12-11');
  });

  it('always appends the Google Play note', () => {
    const report = buildReport(input({ unchecked: [{ what: 'ClayBook price', reason: 'pricing page returned an error' }] }));
    expect(report.unchecked).toContainEqual(GOOGLE_PLAY_NOTE);
    expect(report.unchecked[0]?.what).toBe('ClayBook price');
    expect(report.unchecked.filter((u) => u.what === GOOGLE_PLAY_NOTE.what)).toHaveLength(1);
  });

  it('splits rivals by label and copies the run facts across', () => {
    const partial = rival({ name: 'ClassPass Lite', url: 'https://claybook.example/pricing', label: 'partial' });
    const report = buildReport(input({ rivals: [rival(), partial], cappedAt: 40 }));
    expect(report.direct.map((r) => r.name)).toEqual(['ClayBook']);
    expect(report.partial.map((r) => r.name)).toEqual(['ClassPass Lite']);
    expect(report.cappedAt).toBe(40);
    expect(report.country).toBe('gb');
    expect(report.model).toBe('test-model');
    expect(report.searchProvider).toBe('test-search');
  });

  it('carries the verdict it is given, its reason and its flags', () => {
    const given = buildReport(
      input({
        verdict: {
          name: 'CROWDED',
          reason: '5 direct rivals with live product pages, 0 with a free tier: CROWDED (rule 1)',
          flags: { freeIncumbent: true, someoneSmallEarns: false, lowConfidence: true },
        },
      }),
    );
    expect(given.verdict).toBe('CROWDED');
    expect(given.verdictReason).toContain('(rule 1)');
    expect(given.flags).toEqual({ freeIncumbent: true, someoneSmallEarns: false, lowConfidence: true });
  });

  it('throws without a verdict: there is no placeholder any more', () => {
    const { verdict: _dropped, ...rest } = input();
    void _dropped;
    expect(() => buildReport(rest as unknown as Parameters<typeof buildReport>[0])).toThrow(/verdict/i);
    expect(() => buildReport(input({ verdict: undefined as never }))).toThrow(/verdict/i);
  });

  it('the result passes ReportSchema', () => {
    const report = buildReport(input({ cappedAt: 40 }));
    expect(ReportSchema.safeParse(report).success).toBe(true);
  });

  it('does not change the objects it was given', () => {
    const rivals = [rival()];
    const unchecked = [{ what: 'x', reason: 'y' }];
    buildReport(input({ rivals, unchecked }));
    expect(unchecked).toHaveLength(1);
    expect(rivals[0]).toEqual(rival());
  });
});

describe('ReportSchema', () => {
  it('rejects a verified earning with no verifier and a malformed date', () => {
    const good = buildReport(input());
    expect(ReportSchema.safeParse({ ...good, checkedOn: '11/12/2026' }).success).toBe(false);
    const bad = { ...good, earnings: [{ who: 'A', kind: 'verified', url: 'https://a.example/' }] };
    expect(ReportSchema.safeParse(bad).success).toBe(false);
  });
});

describe('buildReport broadened retry note', () => {
  const verdict = { name: 'OPEN ON THESE SOURCES' as const, reason: 'no direct rival', flags: { freeIncumbent: false, someoneSmallEarns: false, lowConfidence: false } };

  it('adds "after the broadened retry" to the verdict reason only when the retry ran', () => {
    expect(buildReport(input({ verdict, broadenedRetry: true })).verdictReason).toBe('no direct rival (after the broadened retry)');
    expect(buildReport(input({ verdict, broadenedRetry: false })).verdictReason).toBe('no direct rival');
    expect(buildReport(input({ verdict })).verdictReason).toBe('no direct rival');
  });

  it('does not say it twice when the reason already does', () => {
    const said = { ...verdict, reason: 'none found after the broadened retry' };
    expect(buildReport(input({ verdict: said, broadenedRetry: true })).verdictReason).toBe('none found after the broadened retry');
  });
});
