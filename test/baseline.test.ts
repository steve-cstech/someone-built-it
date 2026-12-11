import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { Case, Split } from '../benchmark/cases.js';
import {
  BASELINE_SYSTEM,
  baselineArgs,
  createBaselineRunCase,
  runBaseline,
} from '../benchmark/baseline.js';
import { runBenchmark, type BenchIo } from '../benchmark/run.js';
import { loadConfig } from '../src/config.js';
import { spentOf } from '../src/pipeline/run.js';
import type { CompleteRequest, ModelProvider, ModelUsage } from '../src/providers/model.js';
import { attachUsage } from '../src/providers/model.js';
import { ReportSchema } from '../src/report/schema.js';

const KEY = 'sk-ant-baseline-secret-value';
const thresholds = loadConfig({}).thresholds;

function aCase(id = 'D1'): Case {
  return { id, idea: 'An invented tool that tidies loose cables behind a desk', audience: 'Home workers', country: 'gb', known_rivals: [], checked_on: '2026-12-01' };
}

type Products = { name: string; url: string }[];
type WebUsage = ModelUsage & { searches: number };

function fakeModel(products: Products, usage: WebUsage = { inputTokens: 1000, outputTokens: 200, usd: 0.07, searches: 4 }) {
  const calls: CompleteRequest<unknown>[] = [];
  const model: ModelProvider = {
    name: 'anthropic',
    model: 'claude-opus-5-5',
    complete: () => Promise.reject(new Error('complete must not be used by the baseline')),
    completeWithWebSearch: <T,>(req: CompleteRequest<T>) => {
      calls.push(req as CompleteRequest<unknown>);
      return Promise.resolve({ value: req.schema.parse(products), usage });
    },
  };
  return { model, calls };
}

describe('runBaseline', () => {
  it('turns three returned products into three direct rivals whose addresses are the returned links', async () => {
    const products = [
      { name: 'Cable Nest', url: 'https://cablenest.example/' },
      { name: 'Tidy Desk', url: 'https://www.tidydesk.example/product?utm_source=x' },
      { name: 'Wire Wrangler', url: 'https://apps.apple.com/gb/app/wire-wrangler/id123456789' },
    ];
    const { model } = fakeModel(products);
    const result = await runBaseline(aCase(), model, { thresholds, today: '2026-12-11' });
    const { report } = result;
    expect(report.direct.map((r) => r.url)).toEqual(products.map((p) => p.url));
    expect(report.direct.map((r) => r.name)).toEqual(['Cable Nest', 'Tidy Desk', 'Wire Wrangler']);
    expect(report.partial).toEqual([]);
    for (const r of report.direct) {
      expect(r.label).toBe('direct');
      expect(r.evidence).toBe('');
    }
    expect(report.direct[2]?.appStoreId).toBe('123456789');
    expect(report.direct[0]?.appStoreId).toBeUndefined();
    expect(report.model).toBe('baseline');
    expect(report.pagesOpened).toBe(0);
    expect(() => ReportSchema.parse(report)).not.toThrow();
  });

  it('says in the report that it applies no verdict rules, so its OPEN verdict is not read as a finding', async () => {
    const { model } = fakeModel([{ name: 'Cable Nest', url: 'https://cablenest.example/' }]);
    const { report } = await runBaseline(aCase(), model, { thresholds, today: '2026-12-11' });
    expect(report.direct).toHaveLength(1);
    expect(report.verdictReason).toMatch(/^no verdict: .*not a finding/);
    expect(report.flags.lowConfidence).toBe(true);
  });

  it('sends exactly the plan instruction as the system text and the idea as the user message', async () => {
    const { model, calls } = fakeModel([]);
    await runBaseline(aCase(), model, { thresholds });
    expect(BASELINE_SYSTEM).toBe('list existing products that do this, with links');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.system).toBe('list existing products that do this, with links');
    expect(calls[0]?.user).toBe('An invented tool that tidies loose cables behind a desk');
    const schema = calls[0]?.schema as z.ZodType;
    expect(schema.safeParse([{ name: 'A', url: 'https://a.example/' }]).success).toBe(true);
    expect(schema.safeParse([{ name: 'A', url: 'not a url' }]).success).toBe(false);
    expect(schema.safeParse({ name: 'A' }).success).toBe(false);
  });

  it('puts the web search fee in modelUsd, leaves searchUsd at 0, and counts the searches', async () => {
    const { model } = fakeModel([{ name: 'A', url: 'https://a.example/' }], { inputTokens: 1, outputTokens: 1, usd: 0.0723, searches: 5 });
    const result = await runBaseline(aCase(), model, { thresholds });
    expect(result.cost.modelUsd).toBeCloseTo(0.0723, 10);
    expect(result.cost.searchUsd).toBe(0);
    expect(result.cost.usd).toBeCloseTo(0.0723, 10);
    expect(result.cost.searchCalls).toBe(5);
    expect(result.cost.seconds).toBeGreaterThanOrEqual(0);
    expect(result.runDir).toBe('');
  });

  it('keeps one row per product when the model lists it twice under different addresses', async () => {
    const { model } = fakeModel([
      { name: 'Cable Nest', url: 'https://cablenest.example/' },
      { name: 'Cable Nest', url: 'http://www.cablenest.example/#top' },
      { name: 'Other', url: 'https://other.example/' },
    ]);
    const { report } = await runBaseline(aCase(), model, { thresholds });
    expect(report.direct.map((r) => r.name)).toEqual(['Cable Nest', 'Other']);
  });

  it('drops an address that is not a public web address, and says so under what could not be checked', async () => {
    const { model } = fakeModel([
      { name: 'Real', url: 'https://real.example/' },
      { name: 'Local', url: 'http://localhost:3000/admin' },
      { name: 'Meta', url: 'http://169.254.169.254/latest/meta-data' },
      { name: 'Script', url: 'javascript:alert(1)' },
      { name: 'File', url: 'file:///etc/passwd' },
    ]);
    const { report } = await runBaseline(aCase(), model, { thresholds });
    expect(report.direct.map((r) => r.name)).toEqual(['Real']);
    const dropped = report.unchecked.filter((u) => u.reason.startsWith('address not used'));
    expect(dropped.map((u) => u.what).join(' ')).toContain('Local');
    expect(dropped.map((u) => u.what).join(' ')).toContain('Meta');
    expect(dropped.length).toBe(4);
  });

  it('removes configured key values from the stored report', async () => {
    const { model } = fakeModel([{ name: `Leaky ${KEY}`, url: `https://leaky.example/?k=${KEY}` }]);
    const result = await runBaseline(aCase(), model, { thresholds, secrets: [KEY] });
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it('refuses a model without web search, before any call', async () => {
    const model: ModelProvider = { name: 'x', model: 'x', complete: () => Promise.reject(new Error('no')) };
    await expect(runBaseline(aCase(), model, { thresholds })).rejects.toThrow(/web search/i);
  });

  it('records on a failed run what the failed call cost, so the runner can count it', async () => {
    const model: ModelProvider = {
      name: 'anthropic',
      model: 'm',
      complete: () => Promise.reject(new Error('no')),
      completeWithWebSearch: () => Promise.reject(attachUsage(new Error('boom'), { inputTokens: 1, outputTokens: 1, usd: 0.04 })),
    };
    const err = await runBaseline(aCase(), model, { thresholds }).catch((e: unknown) => e);
    expect((err as Error).message).toBe('boom');
    expect(spentOf(err)).toBeCloseTo(0.04, 10);
  });
});

describe('baselineArgs', () => {
  it('defaults the label to baseline, so results go to <date>-baseline', () => {
    expect(baselineArgs(['--trial'])).toEqual(['--label', 'baseline', '--trial']);
  });

  it('keeps a label the user gave', () => {
    expect(baselineArgs(['--label', 'baseline-b', '--yes'])).toEqual(['--label', 'baseline-b', '--yes']);
    expect(baselineArgs(['--label=other'])).toEqual(['--label=other']);
  });
});

describe('the baseline through the benchmark runner', () => {
  let root: string;
  let out: string[];
  let err: string[];
  const io: BenchIo = { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s) };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'sbi-baseline-'));
    out = [];
    err = [];
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function deps(model: ModelProvider) {
    const cases = ['D1', 'D2'].map((id) => aCase(id));
    const split: Split = { development: ['D1', 'D2'], heldBack: [] };
    return {
      loadCases: () => cases,
      loadSplit: () => split,
      runCase: createBaselineRunCase(model, { thresholds, secrets: [KEY] }),
      resultsRoot: join(root, 'results'),
      sharedCacheDir: join(root, 'cache'),
      secrets: [KEY],
      today: () => '2026-12-11',
      script: 'benchmark/baseline.ts',
      usesPageCache: false,
    };
  }
  const opts = { split: 'development', repeats: 2, label: 'baseline', trial: false, yes: true, depth: 'quick' } as const;

  it('writes one result file per case per repeat under <date>-baseline', async () => {
    const { model } = fakeModel([{ name: 'A', url: 'https://a.example/' }]);
    const code = await runBenchmark(opts, io, deps(model));
    expect(code).toBe(0);
    const dir = join(root, 'results', '2026-12-11-baseline');
    expect(readdirSync(dir).sort()).toEqual(['D1-run1.json', 'D1-run2.json', 'D2-run1.json', 'D2-run2.json']);
    const stored = JSON.parse(readFileSync(join(dir, 'D1-run1.json'), 'utf8')) as { report: { model: string; direct: { url: string }[] } };
    expect(stored.report.model).toBe('baseline');
    expect(stored.report.direct[0]?.url).toBe('https://a.example/');
  });

  it('refuses a full run without --yes and names the baseline script, not the tool runner', async () => {
    const { model } = fakeModel([]);
    const code = await runBenchmark({ ...opts, yes: false }, io, deps(model));
    expect(code).toBe(2);
    const text = err.join('');
    expect(text).toContain('benchmark/baseline.ts');
    expect(text).not.toContain('benchmark/run.ts');
  });

  it('prints the cost estimate from a trial, with the baseline command to run it', async () => {
    const { model } = fakeModel([{ name: 'A', url: 'https://a.example/' }]);
    const code = await runBenchmark({ ...opts, yes: false, trial: true }, io, deps(model));
    expect(code).toBe(0);
    const text = out.join('');
    expect(text).toContain('Estimated full run');
    expect(text).toContain('benchmark/baseline.ts');
    expect(text).not.toMatch(/page cache/);
  });
});
