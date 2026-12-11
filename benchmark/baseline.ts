import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { loadConfig, type Config } from '../src/config.js';
import { rivalKey, storeIds, normaliseUrl } from '../src/match.js';
import { redactDeep } from '../src/redact.js';
import { attachSpend } from '../src/pipeline/run.js';
import { createAnthropicProvider } from '../src/providers/anthropic.js';
import { usageOf, type ModelProvider } from '../src/providers/model.js';
import { buildReport } from '../src/report/build.js';
import { hostRefusal } from '../src/sources/netguard.js';
import type { Rival, RunResult, Thresholds, Unchecked } from '../src/types.js';
import { loadCases, loadSplit, type Case } from './cases.js';
import {
  BenchUsageError,
  EXIT,
  parseBenchArgs,
  runBenchmark,
  type BenchDeps,
  type BenchIo,
  type BenchOptions,
} from './run.js';

/** Spec (Task 19): the system instruction, word for word. The idea is the user message. */
export const BASELINE_SYSTEM = 'list existing products that do this, with links';

const BaselineAnswer = z.array(z.object({ name: z.string(), url: z.string().url() }));

const RESULTS_DIR = 'benchmark/results';
const SCRIPT = 'benchmark/baseline.ts';

export interface BaselineOptions {
  thresholds: Thresholds;
  /** Configured key values, removed from the stored result. */
  secrets?: string[];
  /** ISO date to stamp on the report. Only tests set it. */
  today?: string;
}

/**
 * The plain-search baseline: the model with its own web search tool, asked once for existing products. Each product it
 * returns becomes a direct rival with no evidence sentence, and the report is built with the returned addresses as the
 * pages "opened", because nothing here opens a page. The baseline is scored on recall, hit rate and link validity
 * only (rule 1 is not applied to it), so its `model` field says `baseline`.
 * `cost.modelUsd` holds the tokens and the per-search fee together; `cost.searchUsd` is 0.
 */
export async function runBaseline(c: Case, model: ModelProvider, opts: BaselineOptions): Promise<RunResult> {
  if (!model.completeWithWebSearch) throw new Error(`The ${model.name} model provider has no web search, so it cannot run the baseline`);
  const secrets = opts.secrets ?? [];
  const started = Date.now();
  let out;
  try {
    out = await model.completeWithWebSearch({ system: BASELINE_SYSTEM, user: c.idea, schema: BaselineAnswer, label: 'baseline' });
  } catch (err) {
    // A failed baseline call was still billed; the benchmark runner counts what the error records.
    const usd = usageOf(err)?.usd;
    throw usd === undefined ? err : attachSpend(err, usd);
  }

  const unchecked: Unchecked[] = [];
  const rivals: Rival[] = [];
  const keys = new Set<string>();
  for (const product of out.value) {
    const name = product.name.trim();
    if (name === '') continue;
    // The model can return any address. Only public web hosts are kept, and nothing here fetches them: the scorer does, through the guarded fetch.
    const refusal = hostRefusal(product.url);
    if (refusal) {
      unchecked.push({ what: `${name} (${product.url})`, reason: `address not used: ${refusal}` });
      continue;
    }
    // The same product listed twice under two addresses is one row, as in the pipeline.
    const key = rivalKey({ url: product.url, name });
    if (keys.has(key)) continue;
    keys.add(key);
    const appStoreId = storeIds(product.url).appStoreId;
    rivals.push({
      name,
      url: product.url,
      label: 'direct',
      evidence: '',
      facts: {},
      ...(appStoreId ? { appStoreId } : {}),
      firstFoundIn: { source: 'web', query: 'baseline: model web search' },
    });
  }

  const report = redactDeep(
    buildReport({
      idea: c.idea,
      understood: { raw: c.idea, job: '', audience: c.audience, where: c.country, platform: '' },
      country: c.country.toLowerCase(),
      rivals,
      earnings: [],
      unchecked,
      sourcesUnavailable: [],
      openedUrls: new Set(rivals.map((r) => normaliseUrl(r.url)).concat(rivals.map((r) => r.url))),
      pagesOpened: 0,
      thresholds: opts.thresholds,
      model: 'baseline',
      searchProvider: 'anthropic-web-search',
      verdict: {
        name: 'OPEN ON THESE SOURCES',
        // The report type has no "no verdict" value. The baseline applies no verdict rules (it opens no pages and extracts no
        // facts), so this field is not a finding; the reason says so and Low confidence is set because 0 pages were opened.
        reason: 'no verdict: the baseline only lists products and applies no verdict rules, so OPEN here is not a finding',
        flags: { freeIncumbent: false, someoneSmallEarns: false, lowConfidence: true },
      },
      ...(opts.today ? { today: opts.today } : {}),
    }),
    secrets,
  );
  return {
    report,
    // The baseline writes no trail.
    runDir: '',
    cost: {
      modelUsd: out.usage.usd,
      searchUsd: 0,
      usd: out.usage.usd,
      searchCalls: out.usage.searches,
      seconds: (Date.now() - started) / 1000,
    },
  };
}

/** A `BenchDeps.runCase` that runs the baseline. It opens no pages, so the case's cache folder is not used. */
export function createBaselineRunCase(model: ModelProvider, opts: BaselineOptions): BenchDeps['runCase'] {
  return (c) => runBaseline(c, model, opts);
}

/** The runner's arguments with `--label baseline` added unless one was given, so results go to `<date>-baseline`. */
export function baselineArgs(argv: string[]): string[] {
  return argv.some((a) => a === '--label' || a.startsWith('--label=')) ? argv : ['--label', 'baseline', ...argv];
}

async function main(): Promise<number> {
  const io: BenchIo = { stdout: (s) => void process.stdout.write(s), stderr: (s) => void process.stderr.write(s) };
  let opts: BenchOptions;
  try {
    opts = parseBenchArgs(baselineArgs(process.argv.slice(2)));
  } catch (err) {
    if (!(err instanceof BenchUsageError)) throw err;
    io.stderr(`someone-built-it baseline: ${err.message}\nusage: benchmark/baseline.ts [--split development|held-back] [--repeats n] [--label name] [--trial] [--yes]\n`);
    return EXIT.badArguments;
  }
  const cfg: Config = loadConfig();
  if ((opts.trial || opts.yes) && !cfg.anthropicKey) {
    io.stderr('someone-built-it baseline: ANTHROPIC_API_KEY not set. Keys are read from the environment only (see .env.example).\n');
    return EXIT.missingKey;
  }
  let live: BenchDeps['runCase'] | undefined;
  return runBenchmark(opts, io, {
    loadCases: () => loadCases(),
    loadSplit: () => loadSplit(),
    runCase: (c, ctx) => (live ??= createBaselineRunCase(createAnthropicProvider(cfg), { thresholds: cfg.thresholds, secrets: cfg.secrets() }))(c, ctx),
    resultsRoot: resolve(RESULTS_DIR),
    sharedCacheDir: cfg.cacheDir,
    secrets: cfg.secrets(),
    today: () => new Date().toISOString().slice(0, 10),
    script: SCRIPT,
    usesPageCache: false,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => process.stdout.write('', () => process.exit(code)),
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(EXIT.failed);
    },
  );
}
