import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normaliseUrl } from '../src/match.js';
import { attachUsage, SchemaError, type CompleteRequest, type ModelProvider, type ModelUsage } from '../src/providers/model.js';
import { FakeSearchProvider } from '../src/providers/search.js';
import { createWebSource } from '../src/sources/web.js';
import { earningsQueries } from '../src/pipeline/queries.js';
import { defaultMaxPages, runPipeline, spentOf, toRival, type RunOptions } from '../src/pipeline/run.js';
import { renderJson } from '../src/report/json.js';
import { renderMarkdown } from '../src/report/markdown.js';
import { ReportSchema } from '../src/report/schema.js';
import type { Candidate, Classification, OpenedPage, SearchHit } from '../src/types.js';
import { loadReplay } from './helpers/replay.js';

const IDEA = 'A web app where allotment holders swap spare seedlings with neighbours';
/** What the mini fixture's understand reply says, so the world can know the earnings queries the run will send. */
const MINI_IDEA = { raw: IDEA, job: 'swap spare seedlings', audience: 'allotment holders', where: 'unspecified', platform: 'web app' };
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
    expect(report.partial.map((r) => r.name)).toEqual(['ClubGrow']);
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
    // The quick depth sends 6 queries (5 of the model's and the user's own wording) + the 2 earnings searches, one billed web call each.
    expect(cost.searchCalls).toBe(8);
    expect(cost.searchUsd).toBeCloseTo(8 * 0.005, 10);
    // understand + queries + 4 classify calls + 3 extract calls (one per direct or partial rival).
    expect(cost.modelUsd).toBeCloseTo(9 * 0.01, 10);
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

// A small world built in the test, for cases the mini fixture does not cover.
const WORLD_QUERY = 'seedling swap app';
function worldPage(url: string, finalUrl: string, text: string, links: string[] = []): OpenedPage {
  return { url, finalUrl, status: 200, title: text.slice(0, 20), text, links, fetchedAt: '2026-12-11T10:00:00.000Z', fromCache: false, empty: false };
}
function worldHit(url: string, title: string): SearchHit {
  return { title, url, snippet: title, source: 'web', query: WORLD_QUERY };
}

interface World {
  hits: SearchHit[];
  /** Pages by address as asked for. */
  pages: Record<string, OpenedPage>;
  /** Classify reply per address opened (the final address). */
  classify: (finalUrl: string) => unknown;
  /** Called for each classify request before it is answered; may throw. */
  onClassify?: (finalUrl: string) => ModelUsage | undefined;
  /** Extract reply per address opened; every field null when not given. */
  extract?: (finalUrl: string) => unknown;
  /** Called for each extract request before it is answered; may throw. */
  onExtract?: (finalUrl: string) => void;
  usdPerModelCall?: number;
  /** The broadened retry: the queries the model proposes, and what the web search finds for them. */
  broaden?: { queries: string[]; hits: SearchHit[]; fail?: Error };
  /** The earnings step: what the two earnings searches find (both return the same hits), and the model's reply per address opened. */
  earnings?: { hits: SearchHit[]; reply: (finalUrl: string) => unknown };
}

const NO_FACTS = { price: null, isFree: null, freeTier: null, based: null, platform: null, lastUpdate: null, ratingsCount: null };

function buildWorld(world: World): { opts: RunOptions; fetched: string[]; labels: string[]; searched: string[] } {
  const mini = loadReplay('mini');
  const searched: string[] = [];
  const searchProvider = {
    name: 'fake',
    usdPerCall: 0,
    ...(() => {
      const replies = new Map<string, SearchHit[]>([[WORLD_QUERY, world.hits]]);
      for (const text of world.broaden?.queries ?? []) replies.set(text, world.broaden?.hits.map((h) => ({ ...h, query: text })) ?? []);
      for (const q of earningsQueries(MINI_IDEA)) replies.set(q.text, world.earnings?.hits.map((h) => ({ ...h, query: q.text })) ?? []);
      const fake = new FakeSearchProvider(replies);
      return {
        search: (q: string, o: Parameters<typeof fake.search>[1]) => {
          searched.push(q);
          return fake.search(q, o);
        },
      };
    })(),
  };
  const labels: string[] = [];
  const fetched: string[] = [];
  const usd = world.usdPerModelCall ?? 0;
  const model: ModelProvider = {
    name: 'fake',
    model: 'fake-model',
    async complete<T>(req: CompleteRequest<T>): Promise<{ value: T; usage: ModelUsage }> {
      labels.push(req.label);
      if (req.label === 'broaden-queries' && world.broaden) {
        if (world.broaden.fail) throw world.broaden.fail;
        return { value: req.schema.parse({ queries: world.broaden.queries }), usage: { inputTokens: 1, outputTokens: 1, usd } };
      }
      if (req.label === 'earnings') {
        const finalUrl = /^Address opened: (.+)$/m.exec(req.user)?.[1] ?? '';
        return { value: req.schema.parse(world.earnings?.reply(finalUrl)), usage: { inputTokens: 1, outputTokens: 1, usd } };
      }
      if (req.label === 'extract') {
        const finalUrl = /^Address opened: (.+)$/m.exec(req.user)?.[1] ?? '';
        world.onExtract?.(finalUrl);
        return { value: req.schema.parse(world.extract?.(finalUrl) ?? NO_FACTS), usage: { inputTokens: 1, outputTokens: 1, usd } };
      }
      if (req.label !== 'classify') {
        const out = await mini.model.complete(req);
        return { value: out.value, usage: { inputTokens: 1, outputTokens: 1, usd } };
      }
      const finalUrl = /^Address opened: (.+)$/m.exec(req.user)?.[1] ?? '';
      world.onClassify?.(finalUrl);
      return { value: req.schema.parse(world.classify(finalUrl)), usage: { inputTokens: 1, outputTokens: 1, usd } };
    },
  };
  const opts: RunOptions = {
    idea: IDEA,
    country: 'gb',
    depth: 'quick',
    model,
    searchProvider,
    sources: [createWebSource(searchProvider)],
    fetch: async (url) => {
      fetched.push(url);
      const page = world.pages[url];
      if (page) return { ...page };
      return { url, finalUrl: url, status: 404, title: '', text: '', links: [], fetchedAt: '2026-12-11T10:00:00.000Z', fromCache: false, empty: true };
    },
    runsDir,
    secrets: [],
    thresholds: THRESHOLDS,
  };
  return { opts, fetched, labels, searched };
}

const BED_TEXT = 'BedSwap lets allotment holders swap spare seedlings with neighbours. Sign up free.';
const directReply = (evidence: string) => ({ sameJob: true, sameAudience: true, liveInCountry: true, evidence, namedProducts: [] });

describe('runPipeline with a product reached by more than one address', () => {
  it('lists one rival when two search hits redirect to the same final address', async () => {
    const final = 'https://bedswap.example/';
    const { opts } = buildWorld({
      hits: [worldHit('https://getbedswap.example/', 'BedSwap'), worldHit('https://bedswap.example/', 'BedSwap app')],
      pages: {
        'https://getbedswap.example/': worldPage('https://getbedswap.example/', final, BED_TEXT),
        'https://bedswap.example/': worldPage('https://bedswap.example/', final, BED_TEXT),
      },
      classify: () => directReply(BED_TEXT),
    });
    const { report } = await runPipeline(opts);
    expect(report.direct).toHaveLength(1);
    expect(report.direct[0]?.url).toBe(final);
    expect(report.pagesOpened).toBe(2);
  });

  it('does not open again a product that a page names under an address already opened by redirect', async () => {
    const final = 'https://bedswap.example/';
    const compareText = 'Seedling swap sites compared. BedSwap is the best known of them.';
    const compare = worldPage('https://notes.example/compare', 'https://notes.example/compare', compareText, [final]);
    const { opts, fetched } = buildWorld({
      hits: [worldHit('https://getbedswap.example/', 'BedSwap'), worldHit('https://notes.example/compare', 'Compared')],
      pages: {
        'https://getbedswap.example/': worldPage('https://getbedswap.example/', final, BED_TEXT),
        'https://notes.example/compare': compare,
        [final]: worldPage(final, final, BED_TEXT),
      },
      classify: (u) =>
        u === final
          ? directReply(BED_TEXT)
          : { sameJob: false, sameAudience: false, liveInCountry: true, evidence: compareText, namedProducts: [{ name: 'BedSwap', url: final }] },
    });
    const { report } = await runPipeline(opts);
    expect(fetched).toEqual(['https://getbedswap.example/', 'https://notes.example/compare']);
    expect(report.direct).toHaveLength(1);
  });
});

describe('runPipeline with private addresses', () => {
  it('never opens a search hit or a product named on a page when it is a private address, and trails the drop', async () => {
    const compareText = 'Seedling swap sites compared. BedSwap is the best known of them.';
    const compare = worldPage('https://notes.example/compare', 'https://notes.example/compare', compareText, ['http://10.0.0.5/app', 'http://[::1]/']);
    const { opts, fetched } = buildWorld({
      hits: [worldHit('https://notes.example/compare', 'Compared'), worldHit('http://169.254.169.254/latest/meta-data/', 'Metadata'), worldHit('http://localhost:8080/', 'Local')],
      pages: { 'https://notes.example/compare': compare },
      classify: () => ({
        sameJob: false,
        sameAudience: false,
        liveInCountry: true,
        evidence: compareText,
        namedProducts: [
          { name: 'Intranet', url: 'http://10.0.0.5/app' },
          { name: 'Loop', url: 'http://[::1]/' },
        ],
      }),
    });
    const { runDir, report } = await runPipeline(opts);
    expect(fetched).toEqual(['https://notes.example/compare']);
    // Every refused address is also reported, so the report does not go quiet about it.
    const refused = report.unchecked.filter((u) => u.reason.startsWith('not opened: not a public internet host'));
    expect(refused.map((u) => u.what).sort()).toEqual([
      'Intranet (http://10.0.0.5/app)',
      'Local (http://localhost:8080/)',
      'Loop (http://[::1]/)',
      'Metadata (http://169.254.169.254/latest/meta-data/)',
    ]);
    expect(readFileSync(join(runDir, 'report.md'), 'utf8')).toContain('## What I could not check');
    const decisions = readFileSync(join(runDir, 'decisions.jsonl'), 'utf8');
    expect(decisions).toContain('"step":"candidates"');
    expect(decisions).toContain('169.254.169.254');
    expect(decisions).toContain('"step":"discover"');
    expect(decisions).toContain('http://10.0.0.5/app');
  });
});

describe('runPipeline redacts secrets before the report is rendered', () => {
  // A key with markdown punctuation: once escaped (`\\_`, `\\*`) a plain match on the key would miss it.
  const key = 'sk-ant-api03-AbC_dEf-gh*ij';
  const pageText = `${key} lets allotment holders swap spare seedlings with neighbours. Sign up free.`;

  it('keeps the key out of the returned report, the JSON, report.md and the markdown the CLI prints', async () => {
    const url = 'https://keyed.example/';
    const { opts } = buildWorld({
      hits: [worldHit(url, `${key} app`)],
      pages: { [url]: worldPage(url, url, pageText) },
      classify: () => ({ ...directReply(pageText), namedProducts: [] }),
    });
    const { report, runDir } = await runPipeline({ ...opts, secrets: [key] });
    expect(report.direct).toHaveLength(1);
    expect(report.direct[0]?.evidence).toContain('[REDACTED]');
    for (const rendered of [renderMarkdown(report), renderJson(report), readFileSync(join(runDir, 'report.md'), 'utf8'), readFileSync(join(runDir, 'report.json'), 'utf8')]) {
      expect(rendered).not.toContain('AbC');
      expect(rendered).not.toContain('dEf');
    }
  });
});

describe('runPipeline when a model call fails', () => {
  const pages = {
    'https://one.example/': worldPage('https://one.example/', 'https://one.example/', 'One swaps seedlings for allotment holders.'),
    'https://two.example/': worldPage('https://two.example/', 'https://two.example/', 'Two swaps seedlings for allotment holders.'),
    'https://three.example/': worldPage('https://three.example/', 'https://three.example/', 'Three swaps seedlings for allotment holders.'),
  };
  const hits = [worldHit('https://one.example/', 'One'), worldHit('https://two.example/', 'Two'), worldHit('https://three.example/', 'Three')];
  const answer = (u: string): unknown => directReply(`${u.includes('one') ? 'One' : u.includes('two') ? 'Two' : 'Three'} swaps seedlings for allotment holders.`);

  it('counts the spend of calls that failed the schema twice', async () => {
    const { opts } = buildWorld({
      hits,
      pages,
      usdPerModelCall: 0.01,
      classify: answer,
      onClassify: (u) => {
        if (u.includes('two')) throw attachUsage(new SchemaError('classify', 2, 'evidence not found'), { inputTokens: 9, outputTokens: 9, usd: 0.04 });
        return undefined;
      },
    });
    const { cost, report } = await runPipeline(opts);
    expect(report.unchecked.some((u) => u.what.includes('Two'))).toBe(true);
    // understand + queries + 2 good classify calls + 2 extract calls at 0.01, plus the 0.04 the failed call cost.
    expect(cost.modelUsd).toBeCloseTo(6 * 0.01 + 0.04, 10);
  });

  it('stops the run on a rejected key instead of listing every product as not checked', async () => {
    const err = Object.assign(new Error('401 invalid x-api-key'), { status: 401 });
    const { opts } = buildWorld({ hits, pages, classify: answer, onClassify: () => { throw attachUsage(err, { inputTokens: 1, outputTokens: 1, usd: 0.5 }); } });
    await expect(runPipeline(opts)).rejects.toThrow('401 invalid x-api-key');
  });

  it('keeps the report when one call fails for a passing reason, and lists the product as not checked', async () => {
    const key = 'sk-canary-key-98765';
    const { opts } = buildWorld({
      hits,
      pages,
      classify: answer,
      onClassify: (u) => {
        if (u.includes('two')) throw Object.assign(new Error(`503 overloaded for key ${key}`), { status: 503 });
        return undefined;
      },
    });
    const { report, runDir } = await runPipeline({ ...opts, secrets: [key] });
    expect(report.direct.map((r) => r.name).sort()).toEqual(['One', 'Three']);
    const lost = report.unchecked.find((u) => u.what.includes('Two'));
    expect(lost?.reason).toBe('model call failed: 503 overloaded for key [REDACTED]');
    expect(readFileSync(join(runDir, 'report.md'), 'utf8')).not.toContain(key);
    expect(readFileSync(join(runDir, 'decisions.jsonl'), 'utf8')).not.toContain(key);
  });

  it('throws when every call fails, so a dead provider is not reported as an empty result', async () => {
    const { opts } = buildWorld({
      hits,
      pages,
      classify: answer,
      onClassify: () => {
        throw Object.assign(new Error('503 overloaded'), { status: 503 });
      },
    });
    await expect(runPipeline(opts)).rejects.toThrow('503 overloaded');
  });

  it('puts what a failed run cost on the error it throws, model calls and searches both', async () => {
    const { opts } = buildWorld({
      hits,
      pages,
      usdPerModelCall: 0.01,
      classify: answer,
      onClassify: () => {
        throw Object.assign(new Error('503 overloaded'), { status: 503 });
      },
    });
    const priced = { ...opts, searchProvider: { ...opts.searchProvider, usdPerCall: 0.005 } };
    const caught = await runPipeline(priced).then(() => undefined, (e: unknown) => e);
    // understand + queries at 0.01 each, and 6 billed web searches at 0.005 (quick sends 6 queries; the rest were never sent).
    expect(spentOf(caught)).toBeCloseTo(2 * 0.01 + 6 * 0.005, 10);
  });

  it('puts the spend on the error when a rejected key stops the run', async () => {
    const err = Object.assign(new Error('401 invalid x-api-key'), { status: 401 });
    const { opts } = buildWorld({ hits, pages, usdPerModelCall: 0.01, classify: answer, onClassify: () => { throw attachUsage(err, { inputTokens: 1, outputTokens: 1, usd: 0.5 }); } });
    const caught = await runPipeline(opts).then(() => undefined, (e: unknown) => e);
    expect(caught).toBe(err);
    // Two good calls, then 3 classify calls that each billed 0.5 before the 401 stopped the run (>= 1 of them).
    expect(spentOf(caught)).toBeGreaterThanOrEqual(2 * 0.01 + 0.5);
  });

  it('says nothing of spend for an error that did not come through a run', () => {
    expect(spentOf(new Error('x'))).toBeUndefined();
    expect(spentOf('x')).toBeUndefined();
  });
});

describe('runPipeline extract step', () => {
  it('reads facts for each direct and partial rival from its own page, and for nothing else', async () => {
    const replay = loadReplay('mini');
    const { report, runDir } = await runPipeline(options(replay));
    const byName = Object.fromEntries([...report.direct, ...report.partial].map((r) => [r.name, r.facts]));
    expect(byName['SeedSwap']).toEqual({ price: 'Free for up to ten listings, then 2 pounds a month', isFree: false, freeTier: true, based: 'Available across the UK' });
    expect(byName['SwapAShoot']).toEqual({ price: 'Free to join', isFree: true, freeTier: false });
    expect(byName['ClubGrow']).toEqual({ price: 'Classroom plan 5 pounds a month', isFree: false, freeTier: false });
    const extracted = readFileSync(join(runDir, 'decisions.jsonl'), 'utf8').trim().split('\n')
      .map((l) => JSON.parse(l) as { step: string; subject: string })
      .filter((d) => d.step === 'extract')
      .map((d) => d.subject)
      .sort();
    // Not the comparison page (not-relevant), and one call per rival.
    expect(extracted).toEqual(['https://clubgrow.example/pricing', 'https://seedswap.example/', 'https://swapashoot.example/']);
    expect(() => ReportSchema.parse(report)).not.toThrow();
    expect(renderMarkdown(report)).toContain('| SwapAShoot |  | Free to join | No |');
  });

  const url = 'https://bedswap.example/';
  const bed = (over: Partial<World> = {}): World => ({
    hits: [worldHit(url, 'BedSwap')],
    pages: { [url]: worldPage(url, url, BED_TEXT) },
    classify: () => directReply(BED_TEXT),
    ...over,
  });

  it('drops a fact the page does not show and keeps the rest', async () => {
    const { opts } = buildWorld(bed({ extract: () => ({ ...NO_FACTS, price: '£99 a month', isFree: false, based: 'Sign up free' }) }));
    const { report } = await runPipeline(opts);
    expect(report.direct[0]?.facts).toEqual({ isFree: false, based: 'Sign up free' });
  });

  it('does not extract for a candidate whose evidence failed or that was not relevant', async () => {
    const { opts, labels } = buildWorld(bed({ classify: () => ({ ...directReply(BED_TEXT), sameJob: false }) }));
    const { report } = await runPipeline(opts);
    expect(report.direct).toHaveLength(0);
    expect(labels).not.toContain('extract');
  });

  it('extracts once for a product reached by two addresses', async () => {
    const other = 'https://getbedswap.example/';
    const { opts, labels } = buildWorld(bed({
      hits: [worldHit(other, 'BedSwap'), worldHit(url, 'BedSwap app')],
      pages: { [other]: worldPage(other, url, BED_TEXT), [url]: worldPage(url, url, BED_TEXT) },
    }));
    const { report } = await runPipeline(opts);
    expect(report.direct).toHaveLength(1);
    expect(labels.filter((l) => l === 'extract')).toHaveLength(1);
  });

  it('keeps the rival with empty facts and lists "<name>: facts could not be extracted" when the reply fails the schema twice', async () => {
    const { opts } = buildWorld(bed({
      usdPerModelCall: 0.01,
      onExtract: () => {
        throw attachUsage(new SchemaError('extract', 2, 'ratingsCount: expected number'), { inputTokens: 9, outputTokens: 9, usd: 0.04 });
      },
    }));
    const { report, cost, runDir } = await runPipeline(opts);
    expect(report.direct.map((r) => r.name)).toEqual(['BedSwap']);
    expect(report.direct[0]?.facts).toEqual({});
    expect(report.unchecked).toContainEqual({ what: 'BedSwap', reason: 'facts could not be extracted' });
    expect(renderMarkdown(report)).toContain('- BedSwap: facts could not be extracted');
    // understand + queries + classify at 0.01, plus the failed extract's 0.04.
    expect(cost.modelUsd).toBeCloseTo(3 * 0.01 + 0.04, 10);
    expect(readFileSync(join(runDir, 'decisions.jsonl'), 'utf8')).toContain('"outcome":"unchecked"');
  });

  it('keeps the rival and says why when the extract call fails for a passing reason, with any key redacted', async () => {
    const key = 'sk-canary-key-24680';
    const { opts } = buildWorld(bed({ onExtract: () => { throw Object.assign(new Error(`503 overloaded for ${key}`), { status: 503 }); } }));
    const { report, runDir } = await runPipeline({ ...opts, secrets: [key] });
    expect(report.direct).toHaveLength(1);
    expect(report.unchecked).toContainEqual({ what: 'BedSwap', reason: 'facts could not be extracted: model call failed: 503 overloaded for [REDACTED]' });
    for (const f of ['decisions.jsonl', 'report.md', 'report.json']) expect(readFileSync(join(runDir, f), 'utf8'), f).not.toContain(key);
  });

  it('stops the run when the extract call is refused for a bad key', async () => {
    const { opts } = buildWorld(bed({ onExtract: () => { throw Object.assign(new Error('401 invalid x-api-key'), { status: 401 }); } }));
    await expect(runPipeline(opts)).rejects.toThrow('401 invalid x-api-key');
  });

  it('renders page-derived facts safely: markup and table breaks in a price cannot escape its cell', async () => {
    const text = `${BED_TEXT} Price: <script>alert(1)</script> | [x](javascript:alert(1)) a month.`;
    const price = '<script>alert(1)</script> | [x](javascript:alert(1)) a month';
    const { opts } = buildWorld(bed({
      pages: { [url]: worldPage(url, url, text) },
      extract: () => ({ ...NO_FACTS, price }),
    }));
    const { report } = await runPipeline(opts);
    expect(report.direct[0]?.facts.price).toBe(price);
    const md = renderMarkdown(report);
    expect(md).not.toContain('<script>');
    // The brackets are escaped, so the text cannot become a link.
    expect(md).toContain('\\[x\\]');
    const row = md.split('\n').find((l) => l.startsWith('| BedSwap |')) ?? '';
    // Name, Based, Price, Free tier, Evidence: the pipe in the price is escaped, so the row keeps five cells.
    expect(row.replace(/\\\|/g, '').split('|').length).toBe(7);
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

describe('runPipeline broadened retry', () => {
  const OLD = 'https://oldtool.example/';
  const NEW = 'https://widetool.example/';
  const oldText = 'OldTool schedules servicing for commercial bike fleets only. Trade accounts only.';
  const newText = 'WideTool lets cyclists book repair slots at local bike workshops. Free to join.';
  const partialReply = { sameJob: true, sameAudience: false, liveInCountry: true, evidence: oldText, namedProducts: [] };
  const BROAD = ['bike repair booking', 'book a bike service online'];
  const broaden = { queries: BROAD, hits: [worldHit(NEW, 'WideTool')] };
  const readDecisions = (runDir: string) =>
    readFileSync(join(runDir, 'decisions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { step: string; subject?: string; data?: Record<string, unknown> });

  const base = (over: Partial<World> = {}): World => ({
    hits: [worldHit(OLD, 'OldTool')],
    pages: { [OLD]: worldPage(OLD, OLD, oldText), [NEW]: worldPage(NEW, NEW, newText) },
    classify: (u) => (u === NEW ? directReply(newText) : partialReply),
    broaden,
    ...over,
  });

  it('when the first pass finds no direct rival, searches the broadened queries on every source, opens and judges what is new, and records the retry', async () => {
    const { opts, labels, searched, fetched } = buildWorld(base());
    const seenBySource: string[][] = [];
    const extra = {
      id: 'github' as const,
      main: false,
      search: (queries: { text: string; angle: string }[]) => {
        seenBySource.push(queries.map((q) => `${q.angle}:${q.text}`));
        return Promise.resolve({ hits: [], calls: 2, perQuery: [] });
      },
    };
    const { report, runDir, cost } = await runPipeline({ ...opts, sources: [...opts.sources, extra], searchProvider: { ...opts.searchProvider, usdPerCall: 0.005 } });

    expect(labels.filter((l) => l === 'broaden-queries')).toHaveLength(1);
    expect(searched).toEqual(expect.arrayContaining(BROAD));
    expect(seenBySource).toHaveLength(2);
    expect(seenBySource[1]).toEqual(['broadened:bike repair booking', 'broadened:book a bike service online']);
    expect(fetched).toEqual([OLD, NEW]);
    expect(report.direct.map((r) => r.name)).toEqual(['WideTool']);
    expect(report.partial.map((r) => r.name)).toEqual(['OldTool']);
    expect(report.pagesOpened).toBe(2);
    expect(report.verdictReason).toContain('after the broadened retry');

    const retry = readDecisions(runDir).find((d) => d.step === 'broadened-retry');
    expect(retry?.data).toMatchObject({ queries: BROAD, newCandidates: 1 });
    expect(readFileSync(join(runDir, 'queries.jsonl'), 'utf8')).toContain('bike repair booking');
    // 6 queries first (quick keeps 6 of the 7: 5 from the model and the user's own wording), 2 broadened, 2 earnings; the extra source is not billed.
    expect(cost.searchCalls).toBe(10);
    expect(cost.searchUsd).toBeCloseTo(10 * 0.005, 10);
  });

  it('still says "after the broadened retry" when the retry found nothing either', async () => {
    const { opts, fetched } = buildWorld(base({ broaden: { queries: BROAD, hits: [] } }));
    const { report, runDir } = await runPipeline(opts);
    expect(report.direct).toHaveLength(0);
    expect(report.verdict).toBe('OPEN ON THESE SOURCES');
    expect(report.verdictReason).toContain('after the broadened retry');
    expect(fetched).toEqual([OLD]);
    expect(readDecisions(runDir).find((d) => d.step === 'broadened-retry')?.data).toMatchObject({ newCandidates: 0 });
  });

  it('does not open again a product the first pass already opened', async () => {
    const { opts, fetched } = buildWorld(base({ broaden: { queries: BROAD, hits: [worldHit(OLD, 'OldTool'), worldHit(NEW, 'WideTool')] } }));
    await runPipeline(opts);
    expect(fetched).toEqual([OLD, NEW]);
  });

  it('does not run when the first pass found a direct rival', async () => {
    const { opts, labels, searched, fetched } = buildWorld(base({ classify: () => directReply(oldText) }));
    const { report, runDir } = await runPipeline(opts);
    expect(report.direct).toHaveLength(1);
    expect(labels).not.toContain('broaden-queries');
    expect(searched).not.toContain('bike repair booking');
    expect(fetched).toEqual([OLD]);
    expect(report.verdictReason).not.toContain('broadened');
    expect(readDecisions(runDir).some((d) => d.step === 'broadened-retry')).toBe(false);
  });

  it('does not run when a direct rival turns up on a page named by a first-pass page', async () => {
    const compareText = 'Bike repair booking sites compared. WideTool is the best known of them.';
    const COMPARE = 'https://notes.example/compare';
    const { opts, labels } = buildWorld(
      base({
        hits: [worldHit(COMPARE, 'Compared')],
        pages: { [COMPARE]: worldPage(COMPARE, COMPARE, compareText, [NEW]), [NEW]: worldPage(NEW, NEW, newText) },
        classify: (u) =>
          u === NEW
            ? directReply(newText)
            : { sameJob: false, sameAudience: false, liveInCountry: true, evidence: compareText, namedProducts: [{ name: 'WideTool', url: NEW }] },
      }),
    );
    const { report } = await runPipeline(opts);
    expect(report.direct.map((r) => r.name)).toEqual(['WideTool']);
    expect(labels).not.toContain('broaden-queries');
  });

  it('keeps the first-pass result and lists the retry under what could not be checked when the broadening call fails', async () => {
    const key = 'sk-canary-key-55555';
    const fail = Object.assign(new Error(`503 overloaded for ${key}`), { status: 503 });
    const { opts } = buildWorld(base({ broaden: { queries: BROAD, hits: [], fail } }));
    const { report, runDir } = await runPipeline({ ...opts, secrets: [key] });
    expect(report.partial.map((r) => r.name)).toEqual(['OldTool']);
    const note = report.unchecked.find((u) => u.what === 'broadened retry');
    expect(note?.reason).toBe('model call failed: 503 overloaded for [REDACTED]');
    expect(report.verdictReason).not.toContain('after the broadened retry');
    expect(readFileSync(join(runDir, 'decisions.jsonl'), 'utf8')).not.toContain(key);
  });

  it('stops the run when the broadening call is refused for a bad key', async () => {
    const fail = Object.assign(new Error('401 invalid x-api-key'), { status: 401 });
    const { opts } = buildWorld(base({ broaden: { queries: BROAD, hits: [], fail } }));
    await expect(runPipeline(opts)).rejects.toThrow('401 invalid x-api-key');
  });

  it('does not search again when the page cap is already used up, and says so', async () => {
    const { opts, labels, searched } = buildWorld(base());
    const { report, runDir } = await runPipeline({ ...opts, maxPages: 1 });
    expect(labels).not.toContain('broaden-queries');
    expect(searched).not.toContain('bike repair booking');
    expect(report.unchecked.find((u) => u.what === 'broadened retry')?.reason).toBe('not run: --max-pages cap already reached');
    expect(report.verdictReason).not.toContain('after the broadened retry');
    expect(readDecisions(runDir).find((d) => d.step === 'broadened-retry')?.data).toMatchObject({ outcome: 'skipped' });
  });

  it('shares the page cap with the first pass, and lists the products the cap left out', async () => {
    const hits = { ...broaden, hits: [worldHit(NEW, 'WideTool'), worldHit('https://other.example/', 'Other')] };
    const { opts, fetched } = buildWorld(base({ broaden: hits }));
    const { report } = await runPipeline({ ...opts, maxPages: 2 });
    expect(fetched).toEqual([OLD, NEW]);
    expect(report.cappedAt).toBe(2);
    expect(report.unchecked.some((u) => u.what.includes('Other') && u.reason.includes('cap reached'))).toBe(true);
  });
});

describe('runPipeline earnings step', () => {
  const BED = 'https://bedswap.example/';
  const LISTING = 'https://trustmrr.com/startup/walkpay';
  const BLOG = 'https://founderblog.example/how-i-reached-1k';
  const BARRED = 'https://acquire.com/startups/walkpay';
  const listingText = 'WalkPay. Invoicing for dog walkers. Verified revenue $2,300 per month, connected through Stripe. Team: 1 founder.';
  const blogText = 'How I built WalkPay. Last month WalkPay made $1,000 in sales and I am the only person working on it.';
  const earningsReply = (over: Record<string, unknown> = {}) => ({ isListing: true, who: 'WalkPay', amount: null, kind: 'self-reported', verifier: null, teamSize: null, ...over });
  const replies: Record<string, unknown> = {
    [LISTING]: earningsReply({ amount: '$2,300 per month', kind: 'verified', verifier: 'Stripe', teamSize: 1 }),
    [BLOG]: earningsReply({ amount: '$1,000 in sales' }),
  };
  const world = (over: Partial<World> = {}): World => ({
    hits: [worldHit(BED, 'BedSwap')],
    pages: {
      [BED]: worldPage(BED, BED, BED_TEXT),
      [LISTING]: worldPage(LISTING, LISTING, listingText),
      [BLOG]: worldPage(BLOG, BLOG, blogText),
      [BARRED]: worldPage(BARRED, BARRED, 'WalkPay is for sale. Revenue $5,000 per month.'),
    },
    classify: () => directReply(BED_TEXT),
    earnings: { hits: [worldHit(LISTING, 'WalkPay | TrustMRR'), worldHit(BLOG, 'How I built WalkPay'), worldHit(BARRED, 'WalkPay for sale')], reply: (u) => replies[u] },
    ...over,
  });
  const decisionsOf = (runDir: string) =>
    readFileSync(join(runDir, 'decisions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { step: string; subject?: string });

  it('puts earnings found on opened pages in the report, counts those pages, and never opens a listing site that was left out', async () => {
    const { opts, fetched } = buildWorld(world());
    const { report, runDir } = await runPipeline(opts);
    expect([...report.earnings].sort((a, b) => a.url.localeCompare(b.url))).toEqual([
      { who: 'WalkPay', amount: '$1,000 in sales', kind: 'self-reported', url: BLOG },
      { who: 'WalkPay', amount: '$2,300 per month', kind: 'verified', verifier: 'Stripe', teamSize: 1, url: LISTING },
    ]);
    expect(fetched.sort()).toEqual([BED, BLOG, LISTING].sort());
    expect(report.pagesOpened).toBe(3);
    expect(report.unchecked.map((u) => u.what)).toEqual(expect.arrayContaining(['acquire.com listings', 'microns.io listings', 'tinyacquisitions.com listings']));
    // The trail records the page left out as dropped, as well as the two read.
    expect(decisionsOf(runDir).filter((d) => d.step === 'earnings').map((d) => d.subject).sort()).toEqual([BARRED, BLOG, LISTING].sort());
    expect(() => ReportSchema.parse(report)).not.toThrow();
  });

  it('shares the page cap with the earlier steps', async () => {
    const { opts, fetched } = buildWorld(world());
    const { report } = await runPipeline({ ...opts, maxPages: 2 });
    expect(fetched).toHaveLength(2);
    expect(report.cappedAt).toBe(2);
    expect(report.pagesOpened).toBe(2);
  });

  it('does not send the earnings searches when the page cap is already used up, and says so', async () => {
    const { opts, searched, labels } = buildWorld(world());
    const { report, cost, runDir } = await runPipeline({ ...opts, maxPages: 1 });
    for (const q of earningsQueries(MINI_IDEA)) expect(searched).not.toContain(q.text);
    expect(labels).not.toContain('earnings');
    expect(report.earnings).toEqual([]);
    expect(report.unchecked).toContainEqual({ what: 'earnings search', reason: 'not run: --max-pages cap already reached' });
    expect(cost.searchCalls).toBe(searched.length);
    expect(decisionsOf(runDir).find((d) => d.step === 'earnings')).toBeDefined();
  });

  it('keeps 6 pages of the cap for the earnings search, so it runs even when rival candidates outnumber the cap', async () => {
    const many = Array.from({ length: 10 }, (_, i) => `https://tool${i + 1}.example/`);
    const { opts, fetched, labels } = buildWorld(
      world({
        hits: many.map((u, i) => worldHit(u, `Tool ${i + 1}`)),
        pages: { ...world().pages, ...Object.fromEntries(many.map((u) => [u, worldPage(u, u, BED_TEXT)])) },
      }),
    );
    const { report } = await runPipeline({ ...opts, maxPages: 12 });
    expect(fetched.filter((u) => u.startsWith('https://tool'))).toHaveLength(6);
    expect(labels).toContain('earnings');
    expect(report.earnings.map((e) => e.url).sort()).toEqual([BLOG, LISTING].sort());
    expect(report.cappedAt).toBe(12);
    expect(report.unchecked).toContainEqual({
      what: 'pages kept for the earnings search',
      reason: '6 of the 12 pages were kept for the earnings search, so at most 6 went to rival candidates',
    });
    expect(report.unchecked.some((u) => u.what === 'earnings search')).toBe(false);
  });

  it('keeps no pages back from a cap under 12, so a small --max-pages goes to rival candidates', async () => {
    const many = Array.from({ length: 10 }, (_, i) => `https://tool${i + 1}.example/`);
    const { opts, fetched } = buildWorld(
      world({
        hits: many.map((u, i) => worldHit(u, `Tool ${i + 1}`)),
        pages: { ...world().pages, ...Object.fromEntries(many.map((u) => [u, worldPage(u, u, BED_TEXT)])) },
      }),
    );
    const { report } = await runPipeline({ ...opts, maxPages: 11 });
    expect(fetched.filter((u) => u.startsWith('https://tool'))).toHaveLength(10);
    expect(report.unchecked.some((u) => u.what === 'pages kept for the earnings search')).toBe(false);
  });

  it('keeps no pages back when the earnings search cannot run (no web source)', async () => {
    const many = Array.from({ length: 10 }, (_, i) => `https://tool${i + 1}.example/`);
    const { opts, fetched } = buildWorld(
      world({
        hits: [],
        pages: { ...world().pages, ...Object.fromEntries(many.map((u) => [u, worldPage(u, u, BED_TEXT)])) },
        broaden: { queries: ['tool'], hits: [] },
      }),
    );
    const github = {
      id: 'github' as const,
      main: false,
      search: () => Promise.resolve({ hits: many.map((u, i) => ({ ...worldHit(u, `Tool ${i + 1}`), source: 'github' as const })), calls: 0, perQuery: [] }),
    };
    const { report } = await runPipeline({ ...opts, sources: [github], maxPages: 4 });
    expect(fetched).toHaveLength(4);
    expect(report.unchecked.some((u) => u.what === 'pages kept for the earnings search')).toBe(false);
  });

  it('bills the two earnings searches as search calls', async () => {
    const { opts, searched } = buildWorld(world());
    const { cost } = await runPipeline(opts);
    expect(searched.filter((q) => q.includes('site:trustmrr.com') || q.includes('revenue indie founder'))).toHaveLength(2);
    // 6 first-pass queries (quick keeps 6 of the 7) + the 2 earnings searches.
    expect(cost.searchCalls).toBe(8);
  });

  it('reads a page the run already opened without opening it twice', async () => {
    const { opts, fetched } = buildWorld(world({ hits: [worldHit(BED, 'BedSwap'), worldHit(BLOG, 'How I built WalkPay')], classify: (u) => (u === BED ? directReply(BED_TEXT) : { ...directReply(blogText), sameJob: false }) }));
    const { report } = await runPipeline(opts);
    expect(fetched.filter((u) => u === BLOG)).toHaveLength(1);
    expect(report.pagesOpened).toBe(3);
    expect(report.earnings.map((e) => e.url).sort()).toEqual([BLOG, LISTING].sort());
  });

  it('renders earning text from a page safely: a link or markup in a name or figure stays literal', async () => {
    const evil: Record<string, unknown> = { ...replies, [BLOG]: earningsReply({ who: '[free money](https://evil.example/x) <b>', amount: '$1,000 in sales' }) };
    const { opts } = buildWorld(world({ earnings: { hits: world().earnings?.hits ?? [], reply: (u) => evil[u] } }));
    const { report } = await runPipeline(opts);
    const md = renderMarkdown(report);
    expect(md).not.toContain('](https://evil.example');
    expect(md).not.toContain('<b>');
    expect(md).toContain('\\[free money\\]');
  });

  it('keeps the report and lists the page when the earnings call fails for a passing reason, with any key redacted', async () => {
    const { opts } = buildWorld(world({ earnings: { hits: world().earnings?.hits ?? [], reply: () => { throw Object.assign(new Error('overloaded sk-secret-key-1'), { status: 529 }); } } }));
    const { report } = await runPipeline({ ...opts, secrets: ['sk-secret-key-1'] });
    expect(report.direct).toHaveLength(1);
    expect(report.earnings).toEqual([]);
    const note = report.unchecked.find((u) => u.what === LISTING);
    expect(note?.reason).toMatch(/^model call failed: overloaded/);
    expect(JSON.stringify(report)).not.toContain('sk-secret-key-1');
  });

  it('stops the run when the earnings call is refused for a bad key', async () => {
    const { opts } = buildWorld(world({ earnings: { hits: world().earnings?.hits ?? [], reply: () => { throw Object.assign(new Error('bad key'), { status: 401 }); } } }));
    await expect(runPipeline(opts)).rejects.toThrow('bad key');
  });

  it('lists the earnings search as not run when there is no web source', async () => {
    const { opts } = buildWorld(world({ broaden: { queries: ['bed swap'], hits: [] } }));
    const github = { id: 'github' as const, main: false, search: () => Promise.resolve({ hits: [], calls: 0, perQuery: [] }) };
    const { report } = await runPipeline({ ...opts, sources: [github] });
    expect(report.earnings).toEqual([]);
    expect(report.unchecked).toContainEqual({ what: 'earnings search', reason: 'not run: no web search source is configured' });
  });
});

describe('runPipeline verdict and flags', () => {
  it('decides the verdict with the rules: 2 direct rivals is CONTESTED, and the reason names the rule and counts the free tier', async () => {
    const replay = loadReplay('mini');
    const { report } = await runPipeline(options(replay));
    expect(report.direct).toHaveLength(2);
    expect(report.verdict).toBe('CONTESTED');
    expect(report.verdictReason).toBe('2 direct rivals with live product pages, 1 with a free tier: CONTESTED (rule 3)');
    expect(renderMarkdown(report)).toContain('Verdict: CONTESTED');
  });

  it('sets Free incumbent from a direct rival that costs nothing, and Low confidence when fewer pages than the threshold opened', async () => {
    const replay = loadReplay('mini');
    const { report } = await runPipeline(options(replay));
    // SwapAShoot is free with no tier; the mini fixture opens fewer than 15 pages.
    expect(report.flags).toEqual({ freeIncumbent: true, someoneSmallEarns: false, lowConfidence: true });
    expect(renderMarkdown(report)).toContain('Flags: Free incumbent, Low confidence');
  });

  it('uses the thresholds it was given', async () => {
    const replay = loadReplay('mini');
    const { report } = await runPipeline(options(replay, { thresholds: { crowdedDirectRivals: 2, crowdedFreeRatings: 10000, lowConfidenceMinPages: 1 } }));
    expect(report.verdict).toBe('CROWDED');
    expect(report.verdictReason).toContain('CROWDED (rule 1)');
    expect(report.flags.lowConfidence).toBe(false);
  });

  it('sets Low confidence when a main source was unavailable, and not for a source that is not main', async () => {
    const lenient = { ...THRESHOLDS, lowConfidenceMinPages: 1 };
    const broken = (main: boolean) => ({ id: 'appstore' as const, main, search: () => Promise.reject(new Error('boom 503')) });
    const replay = loadReplay('mini');
    const withMain = await runPipeline(options(replay, { thresholds: lenient, sources: [...replay.sources, broken(true)] }));
    expect(withMain.report.sourcesUnavailable).toEqual(['appstore: boom 503']);
    expect(withMain.report.flags.lowConfidence).toBe(true);
    const replay2 = loadReplay('mini');
    const notMain = await runPipeline(options(replay2, { thresholds: lenient, sources: [...replay2.sources, broken(false)] }));
    expect(notMain.report.sourcesUnavailable).toEqual(['appstore: boom 503']);
    expect(notMain.report.flags.lowConfidence).toBe(false);
  });

  it('is CROWDED by rule 2 for a free rival with 10,000 ratings on an App Store page the run opened', async () => {
    const store = 'https://apps.apple.com/gb/app/bedswap/id555';
    const text = 'BedSwap lets allotment holders swap spare seedlings with neighbours. Free. 12,000 Ratings.';
    const { opts } = buildWorld({
      hits: [worldHit(store, 'BedSwap')],
      pages: { [store]: worldPage(store, store, text) },
      classify: () => directReply(text),
      extract: () => ({ ...NO_FACTS, price: 'Free', isFree: true, ratingsCount: 12000 }),
    });
    const { report } = await runPipeline(opts);
    expect(report.direct).toHaveLength(1);
    expect(report.verdict).toBe('CROWDED');
    expect(report.verdictReason).toBe('BedSwap is free with 12,000 ratings on its store page: CROWDED (rule 2)');
  });

  it('is OPEN ON THESE SOURCES with no direct rival, and says the sources were checked and the retry ran', async () => {
    const { opts } = buildWorld({
      hits: [],
      pages: {},
      classify: () => directReply(BED_TEXT),
      broaden: { queries: ['bed swap'], hits: [] },
    });
    const { report } = await runPipeline(opts);
    expect(report.verdict).toBe('OPEN ON THESE SOURCES');
    expect(report.verdictReason).toBe('no direct rival found in the sources checked, after the broadened retry: OPEN ON THESE SOURCES (rule 4)');
  });

  it('sets Someone small earns from a verified earning of a team of one that the run opened', async () => {
    const BED = 'https://bedswap.example/';
    const LISTING = 'https://trustmrr.com/startup/walkpay';
    const listingText = 'WalkPay. Invoicing for dog walkers. Verified revenue $2,300 per month, connected through Stripe. Team: 1 founder.';
    const { opts } = buildWorld({
      hits: [worldHit(BED, 'BedSwap')],
      pages: { [BED]: worldPage(BED, BED, BED_TEXT), [LISTING]: worldPage(LISTING, LISTING, listingText) },
      classify: () => directReply(BED_TEXT),
      earnings: {
        hits: [worldHit(LISTING, 'WalkPay | TrustMRR')],
        reply: () => ({ isListing: true, who: 'WalkPay', amount: '$2,300 per month', kind: 'verified', verifier: 'Stripe', teamSize: 1 }),
      },
    });
    const { report } = await runPipeline(opts);
    expect(report.earnings).toHaveLength(1);
    expect(report.flags.someoneSmallEarns).toBe(true);
  });
});

describe('runPipeline depth presets and run notes', () => {
  const unusedHits = (): SearchHit[] => [];

  it('does not trim a full run to 6: all 6 of the model\'s queries and the user\'s own wording are sent', async () => {
    const replay = loadReplay('mini');
    const batches: number[] = [];
    const spy = { id: 'web' as const, main: true, search: async (queries: unknown[]) => {
      batches.push(queries.length);
      return { hits: unusedHits(), calls: 0, perQuery: [] };
    } };
    await runPipeline(options(replay, { depth: 'full', sources: [spy as never] }));
    expect(batches[0]).toBe(7);
  });

  it('trims a quick run to 6 queries per source, and keeps the user\'s own wording among them', async () => {
    const replay = loadReplay('mini');
    const batches: number[] = [];
    const spy = { id: 'web' as const, main: true, search: async (queries: unknown[]) => {
      batches.push(queries.length);
      return { hits: unusedHits(), calls: 0, perQuery: [] };
    } };
    const seen: string[] = [];
    const spy2 = { ...spy, search: async (queries: { text: string; angle: string }[]) => {
      seen.push(...queries.map((q) => q.angle));
      return spy.search(queries);
    } };
    await runPipeline(options(replay, { depth: 'quick', sources: [spy2 as never] }));
    expect(batches[0]).toBe(6);
    expect(seen.slice(0, 6)).toContain('user-wording');
  });

  it('adds the run notes (the browser fallback message) to what could not be checked', async () => {
    const replay = loadReplay('mini');
    const note = { what: '--browser requested but playwright is not installed', reason: 'pages that load only with scripts were read as the plain fetch saw them' };
    const { report } = await runPipeline(options(replay, { notes: () => [note] }));
    expect(report.unchecked).toContainEqual(note);
    const text = renderMarkdown(report);
    expect(text).toContain('--browser requested but playwright is not installed');
  });

  it('reads the notes at the end of the run, so a note found while fetching is included', async () => {
    const replay = loadReplay('mini');
    let fetching = false;
    const inner = replay.fetch;
    const { report } = await runPipeline(
      options(replay, {
        fetch: async (url) => {
          fetching = true;
          return inner(url);
        },
        notes: () => (fetching ? [{ what: 'note', reason: 'seen after a fetch' }] : []),
      }),
    );
    expect(report.unchecked.some((u) => u.what === 'note')).toBe(true);
  });
});
