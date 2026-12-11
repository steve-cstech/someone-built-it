import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normaliseUrl } from '../src/match.js';
import { defaultMaxPages, runPipeline, toRival, type RunOptions } from '../src/pipeline/run.js';
import { ReportSchema } from '../src/report/schema.js';
import type { Candidate, Classification, OpenedPage } from '../src/types.js';
import { loadReplay } from './helpers/replay.js';

const IDEA = 'A web app where allotment holders swap spare seedlings with neighbours';
const THRESHOLDS = { crowdedDirectRivals: 5, crowdedFreeRatings: 10000, lowConfidenceMinPages: 15 };

let runsDir: string;
let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  runsDir = mkdtempSync(join(tmpdir(), 'sbi-run-'));
  // Review Focus: unit tests make no network call. Any use of the global fetch fails the test.
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network call in a unit test'));
});
afterEach(() => {
  fetchSpy.mockRestore();
  rmSync(runsDir, { recursive: true, force: true });
});

function options(replay: ReturnType<typeof loadReplay>, over: Partial<RunOptions> = {}): RunOptions {
  return {
    idea: IDEA,
    country: 'gb',
    depth: 'quick',
    model: replay.model,
    searchProvider: replay.searchProvider,
    sources: replay.sources,
    fetch: replay.fetch,
    runsDir,
    secrets: [],
    thresholds: THRESHOLDS,
    ...over,
  };
}

describe('runPipeline on the mini fixture', () => {
  it('reports only products from pages the run opened, and counts the pages that loaded', async () => {
    const replay = loadReplay('mini');
    const { report, runDir } = await runPipeline(options(replay));

    const fixtureUrls = new Set(replay.pages.map((p) => normaliseUrl(p.finalUrl)));
    const rivals = [...report.direct, ...report.partial];
    expect(rivals.length).toBe(3);
    for (const r of rivals) expect(fixtureUrls.has(normaliseUrl(r.url))).toBe(true);

    expect(report.direct.map((r) => r.name).sort()).toEqual(['SeedSwap', 'SwapAShoot']);
    expect(report.partial.map((r) => r.name)).toEqual(['PlotPal']);
    expect(report.pagesOpened).toBe(replay.pages.length);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(() => ReportSchema.parse(report)).not.toThrow();
    expect(report.model).toBe('fake-model');
    expect(report.searchProvider).toBe('fake');
    expect(report.understood).toMatchObject({ raw: IDEA, job: 'swap spare seedlings', audience: 'allotment holders' });
    expect(runDir.startsWith(runsDir)).toBe(true);
  });

  it('opens a product named on a comparison page, and marks the row as found on a page', async () => {
    const replay = loadReplay('mini');
    const { report } = await runPipeline(options(replay));

    expect(replay.fetched).toContain('https://swapashoot.example/');
    const found = report.direct.find((r) => r.name === 'SwapAShoot');
    expect(found?.firstFoundIn).toEqual({ source: 'page', query: 'https://gardennotes.example/best-seed-swap-sites' });
    // SeedSwap is named on the comparison page too, but it was already a candidate: opened once.
    expect(replay.fetched.filter((u) => normaliseUrl(u) === normaliseUrl('https://seedswap.example/'))).toHaveLength(1);
    // The comparison page itself is not a rival.
    expect([...report.direct, ...report.partial].some((r) => r.url.includes('gardennotes'))).toBe(false);
  });

  it('lists a page that failed to load under what could not be checked, and not as opened', async () => {
    const replay = loadReplay('mini');
    const { report } = await runPipeline(options(replay));
    const dead = report.unchecked.find((u) => u.what.includes('oldsprout.example'));
    expect(dead?.reason).toBe('page returned empty or failed to load (status 404)');
    expect(report.pagesOpened).toBe(4);
  });

  it('writes the six trail files', async () => {
    const replay = loadReplay('mini');
    const { runDir } = await runPipeline(options(replay));
    for (const f of ['queries.jsonl', 'hits.jsonl', 'decisions.jsonl', 'report.md', 'report.json']) {
      expect(existsSync(join(runDir, f)), f).toBe(true);
    }
    expect(readdirSync(join(runDir, 'pages')).length).toBeGreaterThanOrEqual(4);
    expect(readFileSync(join(runDir, 'report.md'), 'utf8').startsWith('# Has someone built it? ')).toBe(true);
    expect(() => ReportSchema.parse(JSON.parse(readFileSync(join(runDir, 'report.json'), 'utf8')))).not.toThrow();
    const decisions = readFileSync(join(runDir, 'decisions.jsonl'), 'utf8');
    expect(decisions).toContain('"step":"classify"');
    expect(decisions).toContain('"step":"discover"');
  });

  it('prices search as calls times the provider rate, and model usage as the sum of replies', async () => {
    const replay = loadReplay('mini', { usdPerCall: 0.005, usdPerModelCall: 0.01 });
    const { cost, report } = await runPipeline(options(replay));
    // 6 model queries + the user's own wording, one billed web call each.
    expect(cost.searchCalls).toBe(7);
    expect(cost.searchUsd).toBeCloseTo(7 * 0.005, 10);
    // understand + queries + 4 classify calls.
    expect(cost.modelUsd).toBeCloseTo(6 * 0.01, 10);
    expect(cost.usd).toBeCloseTo(cost.modelUsd + cost.searchUsd, 10);
    expect(cost.seconds).toBeGreaterThanOrEqual(0);
    expect(report.pagesOpened).toBe(4);
  });

  it('stops at the page cap, lists what was left, and says so in the report', async () => {
    const replay = loadReplay('mini');
    const { report, runDir } = await runPipeline(options(replay, { maxPages: 2 }));
    expect(replay.fetched).toHaveLength(2);
    expect(report.cappedAt).toBe(2);
    expect(report.unchecked.filter((u) => u.reason === 'not opened: --max-pages cap reached')).toHaveLength(2);
    expect(readFileSync(join(runDir, 'report.md'), 'utf8')).toContain('stopped at the --max-pages cap (2)');
  });

  it('shares one cap between the first round and the pages found on other pages', async () => {
    const replay = loadReplay('mini');
    // 4 candidates use all 4 attempts, so the named product cannot be opened.
    const capped = await runPipeline(options(replay, { maxPages: 4 }));
    expect(replay.fetched).toHaveLength(4);
    expect(capped.report.cappedAt).toBe(4);
    expect(capped.report.direct.map((r) => r.name)).toEqual(['SeedSwap']);
    expect(capped.report.unchecked.some((u) => u.what.includes('SwapAShoot') && u.reason.includes('cap reached'))).toBe(true);

    // One more attempt and it fits; the cap was not hit.
    const replay2 = loadReplay('mini');
    const roomy = await runPipeline(options(replay2, { maxPages: 5 }));
    expect(replay2.fetched).toHaveLength(5);
    expect(roomy.report.cappedAt).toBeUndefined();
    expect(roomy.report.direct.map((r) => r.name).sort()).toEqual(['SeedSwap', 'SwapAShoot']);
  });

  it('does not look for more products on a page that was itself found on a page (one level only)', async () => {
    const replay = loadReplay('mini');
    await runPipeline(options(replay));
    // swapashoot.example has no named products in the fixture; nothing beyond the 4 candidates and 1 discovery is fetched.
    expect(replay.fetched).toHaveLength(5);
  });

  it('defaults the cap to 40 for quick and 120 for full', async () => {
    expect(defaultMaxPages('quick')).toBe(40);
    expect(defaultMaxPages('full')).toBe(120);
    const replay = loadReplay('mini');
    const progress: string[] = [];
    await runPipeline(options(replay, { depth: 'full', onProgress: (l) => progress.push(l) }));
    expect(progress.length).toBeGreaterThan(3);
  });

  it('never writes a configured key to the trail, even when it is in the idea text', async () => {
    const replay = loadReplay('mini');
    const key = 'sk-canary-key-12345';
    const { runDir } = await runPipeline(options(replay, { idea: `${IDEA} ${key}`, secrets: [key] }));
    const files = ['queries.jsonl', 'hits.jsonl', 'decisions.jsonl', 'report.md', 'report.json'];
    for (const f of files) expect(readFileSync(join(runDir, f), 'utf8'), f).not.toContain(key);
    expect(readFileSync(join(runDir, 'queries.jsonl'), 'utf8')).toContain('[REDACTED]');
  });

  it('keeps going when a source is unavailable and lists it', async () => {
    const replay = loadReplay('mini');
    const broken = { id: 'appstore' as const, main: true, search: () => Promise.reject(new Error('boom 503')) };
    const { report } = await runPipeline(options(replay, { sources: [...replay.sources, broken] }));
    expect(report.sourcesUnavailable).toEqual(['appstore: boom 503']);
    expect(report.unchecked.some((u) => u.what === 'appstore: boom 503')).toBe(true);
    expect(report.direct).toHaveLength(2);
  });
});

describe('toRival', () => {
  const candidate: Candidate = { key: 'domain:a.example', name: 'A', url: 'https://a.example/', firstFoundIn: { source: 'web', query: 'q' } };
  const page = (over: Partial<OpenedPage> = {}): OpenedPage => ({
    url: 'https://a.example/',
    finalUrl: 'https://a.example/home',
    status: 200,
    title: 'A',
    text: 'x',
    links: [],
    fetchedAt: '2026-12-11T10:00:00.000Z',
    fromCache: false,
    empty: false,
    ...over,
  });
  const cls = (label: Classification['label']): Classification => ({
    label,
    evidence: 'A does the job.',
    sameJob: true,
    sameAudience: label === 'direct',
    liveInCountry: true,
    namedProducts: [],
  });

  it('links to the final address of the opened page and copies the evidence and facts', () => {
    const r = toRival(candidate, page(), cls('direct'), { price: '5 a month' });
    expect(r).toEqual({
      name: 'A',
      url: 'https://a.example/home',
      label: 'direct',
      evidence: 'A does the job.',
      facts: { price: '5 a month' },
      firstFoundIn: { source: 'web', query: 'q' },
    });
    expect('appStoreId' in r).toBe(false);
  });

  it('takes the App Store id from the candidate, else from the address of the page', () => {
    expect(toRival({ ...candidate, appStoreId: '77' }, page(), cls('partial')).appStoreId).toBe('77');
    const store = page({ finalUrl: 'https://apps.apple.com/gb/app/a/id4242' });
    expect(toRival(candidate, store, cls('partial')).appStoreId).toBe('4242');
  });

  it('refuses a not-relevant classification', () => {
    expect(() => toRival(candidate, page(), cls('not-relevant'))).toThrow(/not-relevant/);
  });
});
