import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Case, Split } from '../benchmark/cases.js';
import {
  BenchUsageError,
  createLiveRunCase,
  estimateCost,
  parseBenchArgs,
  runBenchmark,
  type BenchDeps,
  type BenchIo,
} from '../benchmark/run.js';
import { loadConfig } from '../src/config.js';
import { attachSpend } from '../src/pipeline/run.js';
import type { RunOptions } from '../src/pipeline/run.js';
import type { Report, RunResult } from '../src/types.js';

const KEY_A = 'sk-ant-bench-secret-value';

function aCase(id: string, country = 'gb'): Case {
  return { id, idea: `An invented tool for case ${id} that does one small job`, audience: 'Testers', country, known_rivals: [], checked_on: '2026-12-01' };
}

function aResult(usd: number, seconds: number, extra: Partial<RunResult> = {}): RunResult {
  const report = {
    idea: 'x', understood: { raw: 'x', job: 'j', audience: 'a', where: 'w', platform: 'p' }, country: 'gb', checkedOn: '2026-12-11',
    pagesOpened: 1, sourcesUnavailable: [], direct: [], partial: [], earnings: [], unchecked: [], verdict: 'OPEN ON THESE SOURCES',
    verdictReason: 'r', flags: { freeIncumbent: false, someoneSmallEarns: false, lowConfidence: false },
    thresholds: { crowdedDirectRivals: 5, crowdedFreeRatings: 10000, lowConfidenceMinPages: 15 }, model: 'm', searchProvider: 's',
  } as Report;
  return { report, runDir: 'runs/x', cost: { modelUsd: usd - 0.01, searchUsd: 0.01, usd, searchCalls: 4, seconds }, ...extra };
}

let root: string;
let out: string[];
let err: string[];
const io: BenchIo = { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s) };

interface Calls { ids: string[]; contexts: { depth: string; cacheDir: string; existed: boolean }[] }

function deps(over: Partial<BenchDeps> = {}, calls: Calls = { ids: [], contexts: [] }): BenchDeps & { calls: Calls } {
  const cases = ['D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7'].map((id) => aCase(id));
  const split: Split = { development: ['D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7'], heldBack: [] };
  return {
    calls,
    loadCases: () => cases,
    loadSplit: () => split,
    runCase: (c, ctx) => {
      calls.ids.push(c.id);
      calls.contexts.push({ ...ctx, existed: existsSync(ctx.cacheDir) });
      return Promise.resolve(aResult(0.1, 60));
    },
    resultsRoot: join(root, 'results'),
    sharedCacheDir: join(root, 'cache'),
    secrets: [KEY_A],
    today: () => '2026-12-11',
    ...over,
  };
}

const text = (lines: string[]): string => lines.join('');

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sbi-bench-'));
  out = [];
  err = [];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('estimateCost', () => {
  it('gives 15 USD and 150 minutes for five 0.10 USD, 60 s trials extrapolated to 50 x 3', () => {
    const trial = Array.from({ length: 5 }, () => aResult(0.1, 60));
    const est = estimateCost(trial, 50, 3);
    expect(est.usd).toBeCloseTo(15, 9);
    expect(est.minutes).toBeCloseTo(150, 9);
  });

  it('uses the mean of an uneven trial', () => {
    const est = estimateCost([aResult(0.1, 30), aResult(0.3, 90)], 10, 2);
    expect(est.usd).toBeCloseTo(4, 9);
    expect(est.minutes).toBeCloseTo(20, 9);
  });

  it('refuses to estimate from an empty trial', () => {
    expect(() => estimateCost([], 50, 3)).toThrow(/trial/i);
  });
});

describe('parseBenchArgs', () => {
  it('reads the plan example and fills the defaults', () => {
    expect(parseBenchArgs(['--split', 'development', '--repeats', '3', '--label', 'tool', '--trial'])).toEqual({
      split: 'development', repeats: 3, label: 'tool', trial: true, yes: false, depth: 'quick',
    });
    expect(parseBenchArgs([])).toMatchObject({ split: 'development', repeats: 3, label: 'tool', trial: false, yes: false, depth: 'quick' });
  });

  it.each([
    ['an unknown split', ['--split', 'all']],
    ['zero repeats', ['--repeats', '0']],
    ['a fractional repeat count', ['--repeats', '1.5']],
    ['a label with a path separator', ['--label', '../x']],
    ['an empty label', ['--label', '']],
    ['a bad depth', ['--depth', 'deep']],
    ['an unknown flag', ['--nope']],
  ])('rejects %s', (_name, argv) => {
    expect(() => parseBenchArgs(argv)).toThrow(BenchUsageError);
  });
});

describe('runBenchmark: full run', () => {
  it('without --yes refuses, prints the trial command and runs nothing', async () => {
    const d = deps();
    const code = await runBenchmark(parseBenchArgs(['--repeats', '2']), io, d);
    expect(code).toBe(2);
    expect(d.calls.ids).toEqual([]);
    expect(text(err)).toMatch(/--trial/);
    expect(text(err)).toMatch(/--yes/);
    expect(existsSync(join(root, 'results'))).toBe(false);
  });

  it('writes one result file per case per repeat, named <id>-run<n>.json, under <date>-<label>', async () => {
    const d = deps();
    const code = await runBenchmark(parseBenchArgs(['--repeats', '2', '--label', 'tool', '--yes']), io, d);
    expect(code).toBe(0);
    const dir = join(root, 'results', '2026-12-11-tool');
    const files = readdirSync(dir).sort();
    const expected = ['D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7'].flatMap((id) => [`${id}-run1.json`, `${id}-run2.json`]).sort();
    expect(files).toEqual(expected);
    const first = JSON.parse(readFileSync(join(dir, 'D1-run1.json'), 'utf8')) as RunResult;
    expect(first.cost.usd).toBe(0.1);
    expect(first.report.verdict).toBe('OPEN ON THESE SOURCES');
  });

  it('runs repeat 1 for every case before repeat 2, and uses the shared page cache', async () => {
    const d = deps();
    await runBenchmark(parseBenchArgs(['--repeats', '2', '--yes']), io, d);
    expect(d.calls.ids).toEqual(['D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7', 'D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7']);
    expect(new Set(d.calls.contexts.map((c) => c.cacheDir))).toEqual(new Set([join(root, 'cache')]));
    expect(d.calls.contexts.every((c) => c.depth === 'quick')).toBe(true);
  });

  it('passes --depth through', async () => {
    const d = deps();
    await runBenchmark(parseBenchArgs(['--repeats', '1', '--yes', '--depth', 'full']), io, d);
    expect(d.calls.contexts.every((c) => c.depth === 'full')).toBe(true);
  });

  it('removes key values and an absolute run folder path from what it writes', async () => {
    const d = deps({
      runCase: () => Promise.resolve(aResult(0.1, 60, { runDir: join(process.cwd(), 'runs', 'abc'), report: { ...aResult(0.1, 60).report, verdictReason: `leaked ${KEY_A} here` } })),
    });
    await runBenchmark(parseBenchArgs(['--repeats', '1', '--yes']), io, d);
    const body = readFileSync(join(root, 'results', '2026-12-11-tool', 'D1-run1.json'), 'utf8');
    expect(body).not.toContain(KEY_A);
    expect(body).toContain('[REDACTED]');
    expect(body).not.toContain(process.cwd());
    expect((JSON.parse(body) as RunResult).runDir).toBe(join('runs', 'abc'));
  });

  it('refuses to write into a results folder that already holds runs', async () => {
    const dir = join(root, 'results', '2026-12-11-tool');
    const d = deps();
    await runBenchmark(parseBenchArgs(['--repeats', '1', '--yes']), io, d);
    expect(readdirSync(dir).length).toBe(7);
    const again = deps();
    const code = await runBenchmark(parseBenchArgs(['--repeats', '1', '--yes']), io, again);
    expect(code).toBe(2);
    expect(again.calls.ids).toEqual([]);
    expect(text(err)).toMatch(/already holds|already has/i);
  });

  it('keeps going when one case fails, writes no file for it and exits 1', async () => {
    let n = 0;
    const d = deps({
      runCase: () => {
        n += 1;
        return n === 2 ? Promise.reject(new Error('boom')) : Promise.resolve(aResult(0.1, 60));
      },
    });
    const code = await runBenchmark(parseBenchArgs(['--repeats', '1', '--yes']), io, d);
    expect(code).toBe(1);
    const files = readdirSync(join(root, 'results', '2026-12-11-tool'));
    expect(files.length).toBe(6);
    expect(files).not.toContain('D2-run1.json');
    expect(text(err)).toMatch(/D2.*boom/);
  });

  it('counts what failed runs cost in the running total and the final total, and says how many failed', async () => {
    let n = 0;
    const d = deps({
      runCase: () => {
        n += 1;
        return n === 2 ? Promise.reject(attachSpend(new Error('boom'), 0.4)) : Promise.resolve(aResult(0.1, 60));
      },
    });
    await runBenchmark(parseBenchArgs(['--repeats', '1', '--yes']), io, d);
    const shown = text(err);
    // 6 good runs at 0.10 and one failed run that billed 0.40.
    expect(shown).toMatch(/total \$1\.00/);
    expect(shown).toMatch(/1 failed/);
    expect(shown).toMatch(/D2 run 1 failed.*\$0\.400/);
    expect(shown).toMatch(/D2 run 1 failed.*running total \$0\.50/); // 0.10 for D1 plus the 0.40 failed run
  });

  it('marks the total as a minimum when a failed run did not say what it cost', async () => {
    let n = 0;
    const d = deps({
      runCase: () => {
        n += 1;
        return n === 2 ? Promise.reject(new Error('boom')) : Promise.resolve(aResult(0.1, 60));
      },
    });
    await runBenchmark(parseBenchArgs(['--repeats', '1', '--yes']), io, d);
    expect(text(err)).toMatch(/total at least \$0\.60.*1 failed run.*cost unknown/s);
  });

  it('prints the spend before it stops after three failures in a row', async () => {
    const d = deps({ runCase: () => Promise.reject(attachSpend(new Error('bad'), 0.25)) });
    await runBenchmark(parseBenchArgs(['--repeats', '3', '--yes']), io, d);
    expect(text(err)).toMatch(/stopping.*\$0\.75/i);
  });

  it('stops after three failures in a row instead of paying for the same failure 150 times', async () => {
    const d = deps({ runCase: () => Promise.reject(new Error('bad key')) });
    const code = await runBenchmark(parseBenchArgs(['--repeats', '3', '--yes']), io, d);
    expect(code).toBe(1);
    expect(text(err)).toMatch(/stopping/i);
  });

  it('reports a missing cases.jsonl in one line', async () => {
    const d = deps({ loadCases: () => { throw new Error('ENOENT: benchmark/cases.jsonl'); } });
    const code = await runBenchmark(parseBenchArgs(['--yes']), io, d);
    expect(code).toBe(1);
    expect(text(err)).toMatch(/cases/);
  });

  it('refuses when the split names an id that cases.jsonl does not hold', async () => {
    const d = deps({ loadSplit: () => ({ development: ['D1', 'NOPE'], heldBack: [] }) });
    const code = await runBenchmark(parseBenchArgs(['--yes']), io, d);
    expect(code).toBe(1);
    expect(text(err)).toMatch(/NOPE/);
    expect(d.calls.ids).toEqual([]);
  });
});

describe('runBenchmark: trial', () => {
  it('runs the first 5 cases once, each with a fresh empty cache, prints per-case costs and the extrapolation, and writes no result files', async () => {
    const d = deps();
    const code = await runBenchmark(parseBenchArgs(['--trial', '--repeats', '3']), io, d);
    expect(code).toBe(0);
    expect(d.calls.ids).toEqual(['D1', 'D2', 'D3', 'D4', 'D5']);
    const dirs = d.calls.contexts.map((c) => c.cacheDir);
    expect(dirs.every((x) => x !== join(root, 'cache'))).toBe(true);
    expect(d.calls.contexts.every((c) => c.existed)).toBe(true); // each trial cache was a real folder during its run
    expect(dirs.every((x) => !existsSync(x))).toBe(true); // and is removed afterwards
    expect(existsSync(join(root, 'results'))).toBe(false);
    const shown = text(out);
    expect(shown).toMatch(/D1/);
    expect(shown).toMatch(/model/i);
    expect(shown).toMatch(/search/i);
    // 7 cases x 3 repeats x $0.10 = $2.10 and 7 x 3 x 60 s = 21 minutes
    expect(shown).toMatch(/\$2\.10/);
    expect(shown).toMatch(/21 minutes/);
  });

  it('gives each trial case its own fresh cache folder, so no case warms the next', async () => {
    const d = deps();
    await runBenchmark(parseBenchArgs(['--trial']), io, d);
    expect(new Set(d.calls.contexts.map((c) => c.cacheDir)).size).toBe(5);
  });

  it('says how many trial cases failed and what they cost, since the estimate leaves them out', async () => {
    let n = 0;
    const d = deps({
      runCase: () => {
        n += 1;
        return n === 2 ? Promise.reject(attachSpend(new Error('boom'), 0.3)) : Promise.resolve(aResult(0.1, 60));
      },
    });
    const code = await runBenchmark(parseBenchArgs(['--trial', '--repeats', '3']), io, d);
    expect(code).toBe(0);
    const shown = text(out);
    expect(shown).toMatch(/1 failed trial run.*\$0\.30.*not in the estimate/s);
    expect(shown).toMatch(/\$2\.10/); // the estimate is still the mean of the successes
  });

  it('prints what the trial spent even when every trial case fails', async () => {
    const d = deps({ runCase: () => Promise.reject(attachSpend(new Error('nope'), 0.2)) });
    await runBenchmark(parseBenchArgs(['--trial']), io, d);
    expect(text(err)).toMatch(/no estimate.*\$1\.00/s);
  });

  it('exits 1 with no estimate when every trial case fails', async () => {
    const d = deps({ runCase: () => Promise.reject(new Error('nope')) });
    const code = await runBenchmark(parseBenchArgs(['--trial']), io, d);
    expect(code).toBe(1);
    expect(text(out)).not.toMatch(/\$/);
  });
});

describe('runBenchmark: held-back split', () => {
  const heldDeps = (): BenchDeps & { calls: Calls } =>
    deps({
      loadCases: () => [aCase('H1'), aCase('H2')],
      loadSplit: () => ({ development: ['D1'], heldBack: ['H1', 'H2'] }),
    });

  it('without --yes refuses and runs nothing', async () => {
    const d = heldDeps();
    const code = await runBenchmark(parseBenchArgs(['--split', 'held-back', '--repeats', '1']), io, d);
    expect(code).toBe(2);
    expect(d.calls.ids).toEqual([]);
    expect(text(err)).toMatch(/held-back/i);
  });

  it('with --yes prints a warning that names the release milestone, then runs the held-back cases', async () => {
    const d = heldDeps();
    const code = await runBenchmark(parseBenchArgs(['--split', 'held-back', '--repeats', '1', '--yes', '--label', 'release']), io, d);
    expect(code).toBe(0);
    expect(text(err)).toMatch(/scored once, at the release milestone/);
    expect(d.calls.ids).toEqual(['H1', 'H2']);
  });

  it('refuses a trial on held-back cases, which would be a run of them', async () => {
    const d = heldDeps();
    const code = await runBenchmark(parseBenchArgs(['--split', 'held-back', '--trial', '--yes']), io, d);
    expect(code).toBe(2);
    expect(d.calls.ids).toEqual([]);
    expect(text(err)).toMatch(/development/);
  });

  it('never reads the held-back ids on a development run', async () => {
    const split = { development: ['D1', 'D2'], get heldBack(): string[] { throw new Error('held-back ids were read'); } } as Split;
    const d = deps({ loadSplit: () => split });
    const code = await runBenchmark(parseBenchArgs(['--yes', '--repeats', '1']), io, d);
    expect(code).toBe(0);
    expect(d.calls.ids).toEqual(['D1', 'D2']);
  });
});

describe('createLiveRunCase wires the search provider', () => {
  it('hands runPipeline the Brave provider, the web and App Store sources and the case country, idea and depth', async () => {
    const cfg = loadConfig({ ANTHROPIC_API_KEY: KEY_A, BRAVE_SEARCH_API_KEY: 'brave-bench-key' });
    let seen: RunOptions | undefined;
    const runCase = createLiveRunCase(cfg, {
      runPipeline: (o) => {
        seen = o;
        return Promise.resolve(aResult(0.1, 1));
      },
    });
    const c = aCase('D1', 'GB');
    const cacheDir = join(root, 'c');
    writeFileSync(join(root, 'marker'), '');
    await runCase(c, { depth: 'full', cacheDir });
    expect(seen).toBeDefined();
    expect(seen?.searchProvider.name).toBe('brave');
    expect(seen?.searchProvider.usdPerCall).toBeGreaterThan(0);
    expect(seen?.sources.map((s) => s.id)).toEqual(['web', 'appstore']);
    expect(seen?.country).toBe('gb');
    expect(seen?.idea).toBe(c.idea);
    expect(seen?.depth).toBe('full');
    expect(seen?.model.name).toBe('anthropic');
    expect(seen?.secrets).toContain(KEY_A);
    expect(seen?.runsDir).toBe(cfg.runsDir);
  });
});
