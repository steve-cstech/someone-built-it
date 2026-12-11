import { describe, expect, it } from 'vitest';
import { discoveryAllowed, toCandidates } from '../src/pipeline/open.js';
import { decideVerdict } from '../src/pipeline/verdict.js';
import { buildReport } from '../src/report/build.js';
import { renderMarkdown } from '../src/report/markdown.js';
import type { Report, SearchHit, Unchecked } from '../src/types.js';

// Fixes from the first real run (11 Dec 2026, Haiku, an invented beekeeping idea): see docs/HANDOVER.md.

const app = (n: number): SearchHit => ({
  title: `Store app ${n}`,
  url: `https://apps.apple.com/gb/app/store-app-${n}/id10000${n}`,
  snippet: '',
  source: 'appstore',
  query: 'q',
  appStoreId: `10000${n}`,
});
const web = (n: number): SearchHit => ({ title: `Web tool ${n}`, url: `https://webtool${n}.example/`, snippet: '', source: 'web', query: 'q' });
const forum = (n: number): SearchHit => ({ title: `Thread ${n}`, url: `https://reddit.com/r/x/comments/${n}/t`, snippet: '', source: 'web', query: 'q' });

describe('fix 1: App Store hits do not fill the page cap ahead of web products', () => {
  it('alternates App Store candidates with web product candidates, then shared-host pages', () => {
    const hits = [app(1), app(2), app(3), app(4), web(1), web(2), forum(1)];
    const order = toCandidates(hits).map((c) => c.name);
    expect(order).toEqual(['Store app 1', 'Web tool 1', 'Store app 2', 'Web tool 2', 'Store app 3', 'Store app 4', 'Thread 1']);
  });

  it('puts web products in the first pages opened when App Store hits far outnumber them', () => {
    const hits = [...Array.from({ length: 30 }, (_, i) => app(i + 1)), web(1), web(2), web(3)];
    const firstSix = toCandidates(hits).slice(0, 6).map((c) => c.name);
    expect(firstSix).toEqual(expect.arrayContaining(['Web tool 1', 'Web tool 2', 'Web tool 3']));
  });

  it('keeps a shared-host page behind both App Store and web products', () => {
    const order = toCandidates([forum(1), app(1), web(1)]).map((c) => c.name);
    expect(order).toEqual(['Store app 1', 'Web tool 1', 'Thread 1']);
  });
});

describe('fix 2: no product discovery from store pages', () => {
  it('refuses App Store and Google Play pages, whose links are the store suggesting other apps', () => {
    expect(discoveryAllowed('https://apps.apple.com/gb/app/store-app-1/id100001')).toBe(false);
    expect(discoveryAllowed('https://play.google.com/store/apps/details?id=com.example.app')).toBe(false);
  });

  it('allows an ordinary page, such as a comparison or alternatives page', () => {
    expect(discoveryAllowed('https://reviews.example/best-hive-apps')).toBe(true);
  });
});

const THRESHOLDS = { crowdedDirectRivals: 5, crowdedFreeRatings: 10000, lowConfidenceMinPages: 15 };

function reportWith(unchecked: Unchecked[], cappedAt?: number): Report {
  return buildReport({
    verdict: decideVerdict({ direct: [], earnings: [], pagesOpened: 40, mainSourceUnavailable: false, broadenedRetryRan: false, thresholds: THRESHOLDS }),
    idea: 'A planner for community orchard pruning days',
    understood: { raw: 'A planner for community orchard pruning days', job: 'plan pruning days', audience: 'community orchards', where: 'UK', platform: 'web' },
    country: 'gb',
    rivals: [],
    earnings: [],
    unchecked,
    sourcesUnavailable: [],
    openedUrls: new Set(),
    pagesOpened: 40,
    cappedAt,
    thresholds: THRESHOLDS,
    model: 'test-model',
    searchProvider: 'test-search',
    today: '2026-12-11',
  });
}

function section(md: string, heading: string): string {
  const start = md.indexOf(`## ${heading}`);
  const rest = md.slice(start + heading.length + 3);
  const end = rest.indexOf('\n## ');
  return end === -1 ? rest : rest.slice(0, end);
}

describe('fix 3: the earnings section says when the search did not run', () => {
  it('gives the reason instead of "none found" when the earnings search was not run', () => {
    const md = renderMarkdown(reportWith([{ what: 'earnings search', reason: 'not run: --max-pages cap already reached' }], 40));
    const earnings = section(md, 'Does anyone small earn from this?');
    expect(earnings).toMatch(/not checked/i);
    expect(earnings).toContain('--max-pages cap already reached');
    expect(earnings).not.toContain('none found in the sources checked');
  });

  it('still says "none found in the sources checked" when the search ran and found nothing', () => {
    const earnings = section(renderMarkdown(reportWith([])), 'Does anyone small earn from this?');
    expect(earnings).toContain('none found in the sources checked');
  });
});

describe('fix 4: the page-cap overflow is summarised in the markdown', () => {
  const capped = (n: number): Unchecked[] =>
    Array.from({ length: n }, (_, i) => ({ what: `Candidate ${i + 1} (https://c${i + 1}.example/)`, reason: 'not opened: --max-pages cap reached' }));

  it('lists the first 10 candidates past the cap and summarises the rest in one line', () => {
    const r = reportWith([{ what: 'Some page (https://x.example/)', reason: 'page returned empty or failed to load (status 404)' }, ...capped(451)], 40);
    const md = renderMarkdown(r);
    const list = section(md, 'What I could not check');
    expect(list).toContain('Some page');
    expect(list).toContain('Candidate 10 ');
    expect(list).not.toContain('Candidate 11 ');
    expect(list).toMatch(/441 more candidates were not opened/);
    expect(list.split('\n').filter((l) => l.startsWith('- ')).length).toBeLessThan(20);
    // The JSON report still holds every entry (plus the Google Play note every report carries).
    expect(r.unchecked.filter((u) => u.reason === 'not opened: --max-pages cap reached')).toHaveLength(451);
  });

  it('lists every entry when 10 or fewer were cut off by the cap', () => {
    const list = section(renderMarkdown(reportWith(capped(10), 40)), 'What I could not check');
    expect(list).toContain('Candidate 10 ');
    expect(list).not.toMatch(/more candidates were not opened/);
  });
});
