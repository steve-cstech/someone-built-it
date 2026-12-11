import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadConfig, USER_AGENT, type Config } from '../src/config.js';
import { redactDeep, redactSecrets } from '../src/redact.js';
import { defaultMaxPages, runPipeline as realRunPipeline, spentOf } from '../src/pipeline/run.js';
import { createAnthropicProvider, DEFAULT_MODEL, KNOWN_MODELS } from '../src/providers/anthropic.js';
import { createBraveProvider } from '../src/providers/brave.js';
import { createAppStoreSource } from '../src/sources/appstore.js';
import { PageCache } from '../src/sources/cache.js';
import { fetchPage } from '../src/sources/fetch.js';
import { guardedFetch } from '../src/sources/netguard.js';
import { createRobotsCache } from '../src/sources/robots.js';
import { createWebSource } from '../src/sources/web.js';
import type { Depth, RunResult } from '../src/types.js';
import { loadCases, loadSplit, type Case, type Split } from './cases.js';

export type SplitName = 'development' | 'held-back';

export interface BenchOptions {
  split: SplitName;
  repeats: number;
  label: string;
  trial: boolean;
  yes: boolean;
  depth: Depth;
  /** The Claude model, when --model is given; otherwise SBI_MODEL, then the default. */
  model?: string;
}

/** Bad arguments: exit code 2. */
export class BenchUsageError extends Error {}

const DEFAULT_SCRIPT = 'benchmark/run.ts';
const TRIAL_CASES = 5;
/** Three failed runs in a row mean something a rerun will not fix (a bad key, no credit, no network). */
const MAX_CONSECUTIVE_FAILURES = 3;
const RESULTS_DIR = 'benchmark/results';
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const FETCH_TIMEOUT_MS = 20_000;
const FETCH_MAX_BYTES = 5_000_000;

export const EXIT = { ok: 0, failed: 1, badArguments: 2, missingKey: 3 } as const;

export function parseBenchArgs(argv: string[]): BenchOptions {
  let values: { split?: string; repeats?: string; label?: string; trial?: boolean; yes?: boolean; depth?: string; model?: string };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        split: { type: 'string' },
        repeats: { type: 'string' },
        label: { type: 'string' },
        trial: { type: 'boolean' },
        yes: { type: 'boolean' },
        depth: { type: 'string' },
        model: { type: 'string' },
      },
      allowPositionals: false,
    }));
  } catch (err) {
    throw new BenchUsageError(err instanceof Error ? err.message : String(err));
  }
  const split = values.split ?? 'development';
  if (split !== 'development' && split !== 'held-back') throw new BenchUsageError(`--split must be development or held-back (got "${split}")`);
  const repeatsText = values.repeats ?? '3';
  if (!/^\d+$/.test(repeatsText) || Number(repeatsText) < 1) throw new BenchUsageError('--repeats must be a whole number of at least 1');
  const label = values.label ?? 'tool';
  if (!SAFE_NAME.test(label)) throw new BenchUsageError('--label may hold only letters, digits, dots, dashes and underscores, and must start with a letter or digit');
  const depth = values.depth ?? 'quick';
  if (depth !== 'quick' && depth !== 'full') throw new BenchUsageError(`--depth must be quick or full (got "${depth}")`);
  const model = values.model;
  if (model !== undefined && !KNOWN_MODELS.includes(model)) {
    throw new BenchUsageError(`--model must be one of ${KNOWN_MODELS.join(', ')} (got "${model}")`);
  }
  return { split, repeats: Number(repeatsText), label, trial: values.trial ?? false, yes: values.yes ?? false, depth, model };
}

/**
 * What a full run will cost, from a trial: cases x repeats x the trial's mean cost (RunResult.cost.usd, which counts
 * model tokens and search calls) and mean time.
 */
export function estimateCost(trial: RunResult[], cases: number, repeats: number): { usd: number; minutes: number } {
  if (trial.length === 0) throw new Error('estimateCost needs at least one trial result');
  const runs = cases * repeats;
  const meanUsd = trial.reduce((sum, r) => sum + r.cost.usd, 0) / trial.length;
  const meanSeconds = trial.reduce((sum, r) => sum + r.cost.seconds, 0) / trial.length;
  return { usd: runs * meanUsd, minutes: (runs * meanSeconds) / 60 };
}

export interface BenchIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

export interface RunContext {
  depth: Depth;
  /** Where this run keeps fetched pages. */
  cacheDir: string;
}

export interface BenchDeps {
  loadCases(): Case[];
  /** Read only for the side the options ask for; the other side's ids are never touched. */
  loadSplit(): Split;
  runCase(c: Case, ctx: RunContext): Promise<RunResult>;
  /** Folder that holds one `<date>-<label>` folder per run. */
  resultsRoot: string;
  /** The page cache full runs share, so repeats 2 and 3 reuse pages fetched in repeat 1. */
  sharedCacheDir: string;
  /** Configured key values, removed from everything written. */
  secrets: string[];
  today(): string;
  /** The script the user ran, for the commands printed in messages. Default `benchmark/run.ts`. */
  script?: string;
  /** False for a run that opens no pages (the baseline), so the page-cache remarks are left out. Default true. */
  usesPageCache?: boolean;
}

function describeError(err: unknown, secrets: string[]): string {
  const message = err instanceof Error ? err.message : String(err);
  return redactSecrets(message, secrets).replace(/\s+/g, ' ').trim().slice(0, 300) || 'unknown error';
}

/** What the failed runs of a benchmark cost, from the spend `runPipeline` records on the errors it throws. */
class FailedSpend {
  count = 0;
  usd = 0;
  unknown = 0;
  add(err: unknown): string {
    this.count += 1;
    const usd = spentOf(err);
    if (usd === undefined) {
      this.unknown += 1;
      return 'cost unknown';
    }
    this.usd += usd;
    return `cost $${usd.toFixed(3)}`;
  }
  /** Cost of the failed runs that is known, with a note when some is not. */
  describe(): string {
    return `$${this.usd.toFixed(2)}${this.unknown > 0 ? ` known, cost unknown for ${this.unknown}` : ''}`;
  }
}

function commandFor(opts: BenchOptions, extra: string, script: string): string {
  const model = opts.model ? ` --model ${opts.model}` : '';
  return `npx tsx ${script} --split ${opts.split} --repeats ${opts.repeats} --label ${opts.label} --depth ${opts.depth}${model} ${extra}`;
}

/** The stored copy: keys removed, and a run folder inside the working directory written relative to it so no home path is committed. */
function forStorage(result: RunResult, secrets: string[]): RunResult {
  const runDir = isAbsolute(result.runDir) ? relative(process.cwd(), result.runDir) : result.runDir;
  return redactDeep({ ...result, runDir }, secrets);
}

function selectCases(opts: BenchOptions, deps: BenchDeps): Case[] {
  const split = deps.loadSplit();
  // Only the requested side is read: a development run never touches the held-back ids.
  const ids = opts.split === 'development' ? split.development : split.heldBack;
  const all = new Map(deps.loadCases().map((c) => [c.id, c]));
  const missing = ids.filter((id) => !all.has(id));
  if (missing.length > 0) throw new Error(`the split names ${missing.length} case id(s) that benchmark/cases.jsonl does not hold: ${missing.slice(0, 5).join(', ')}`);
  const unsafe = ids.filter((id) => !SAFE_NAME.test(id));
  if (unsafe.length > 0) throw new Error(`case id(s) not safe to use as file names: ${unsafe.slice(0, 5).join(', ')}`);
  return ids.map((id) => all.get(id) as Case);
}

async function runTrial(opts: BenchOptions, cases: Case[], io: BenchIo, deps: BenchDeps): Promise<number> {
  const sample = cases.slice(0, TRIAL_CASES);
  const usesCache = deps.usesPageCache ?? true;
  io.stdout(`Trial: the first ${sample.length} of ${cases.length} ${opts.split} cases, once each${usesCache ? ', each with an empty page cache' : ''}.\n`);
  io.stdout(`${'case'.padEnd(10)}${'model USD'.padStart(11)}${'search USD'.padStart(12)}${'total USD'.padStart(11)}${'searches'.padStart(10)}${'seconds'.padStart(9)}\n`);
  const done: RunResult[] = [];
  const failed = new FailedSpend();
  for (const c of sample) {
    // A fresh folder per case, so one case's pages never make the next one look cheaper.
    const cacheDir = mkdtempSync(join(tmpdir(), 'sbi-trial-cache-'));
    try {
      const r = await deps.runCase(c, { depth: opts.depth, cacheDir });
      done.push(r);
      const k = r.cost;
      io.stdout(`${c.id.padEnd(10)}${k.modelUsd.toFixed(3).padStart(11)}${k.searchUsd.toFixed(3).padStart(12)}${k.usd.toFixed(3).padStart(11)}${String(k.searchCalls).padStart(10)}${k.seconds.toFixed(0).padStart(9)}\n`);
    } catch (err) {
      io.stderr(`trial case ${c.id} failed: ${describeError(err, deps.secrets)} (${failed.add(err)})\n`);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  }
  if (done.length === 0) {
    io.stderr(`Every trial case failed, so there is no estimate. The failed runs cost ${failed.describe()}.\n`);
    return EXIT.failed;
  }
  const est = estimateCost(done, cases.length, opts.repeats);
  io.stdout(
    `\nEstimated full run: ${cases.length} cases x ${opts.repeats} repeats = ${cases.length * opts.repeats} runs, about $${est.usd.toFixed(2)} and ${est.minutes.toFixed(0)} minutes (mean of ${done.length} trial run${done.length === 1 ? '' : 's'}).\n` +
      (failed.count > 0
        ? `${failed.count} failed trial run${failed.count === 1 ? '' : 's'} cost ${failed.describe()}, not in the estimate (it is the mean of the successful runs, so it may be low).\n`
        : '') +
      (usesCache ? `Repeats share the 24-hour page cache, so later repeats may cost less than this cold-cache figure (unverified).\n` : '') +
      `To run it: ${commandFor(opts, '--yes', deps.script ?? DEFAULT_SCRIPT)}\n`,
  );
  return EXIT.ok;
}

async function runFull(opts: BenchOptions, cases: Case[], io: BenchIo, deps: BenchDeps): Promise<number> {
  const dir = join(deps.resultsRoot, `${deps.today()}-${opts.label}`);
  if (existsSync(dir) && readdirSync(dir).some((f) => /-run\d+\.json$/.test(f))) {
    io.stderr(`${dir} already holds runs. Choose another --label, so a paid result is never overwritten.\n`);
    return EXIT.badArguments;
  }
  mkdirSync(dir, { recursive: true });

  const total = cases.length * opts.repeats;
  let n = 0;
  const failed = new FailedSpend();
  let consecutive = 0;
  let spent = 0;
  /** Failed runs are billed too: their known spend is in the figure, and a failure whose cost is unknown makes it a minimum. */
  const spendText = (): string => {
    const all = spent + failed.usd;
    if (failed.count === 0) return `total $${all.toFixed(2)}`;
    return failed.unknown > 0
      ? `total at least $${all.toFixed(2)}; ${failed.count} failed run${failed.count === 1 ? '' : 's'}, cost unknown for ${failed.unknown}`
      : `total $${all.toFixed(2)}; ${failed.count} failed run${failed.count === 1 ? '' : 's'} included`;
  };
  // Repeat 1 of every case first, so a run stopped early still holds complete runs for the scorer.
  for (let repeat = 1; repeat <= opts.repeats; repeat += 1) {
    for (const c of cases) {
      n += 1;
      try {
        const result = await deps.runCase(c, { depth: opts.depth, cacheDir: deps.sharedCacheDir });
        writeFileSync(join(dir, `${c.id}-run${repeat}.json`), JSON.stringify(forStorage(result, deps.secrets), null, 2) + '\n');
        consecutive = 0;
        spent += result.cost.usd;
        io.stderr(`[${n}/${total}] ${c.id} run ${repeat}: ${result.report.verdict}, $${result.cost.usd.toFixed(3)}, ${result.cost.seconds.toFixed(0)}s (running ${spendText()})\n`);
      } catch (err) {
        const cost = failed.add(err);
        consecutive += 1;
        io.stderr(`[${n}/${total}] ${c.id} run ${repeat} failed: ${describeError(err, deps.secrets)} (${cost}; running ${spendText()})\n`);
        if (consecutive >= MAX_CONSECUTIVE_FAILURES) {
          io.stderr(`Stopping: ${MAX_CONSECUTIVE_FAILURES} runs failed in a row, which repeating will not fix. Spent ${spendText()}.\n`);
          return EXIT.failed;
        }
      }
    }
  }
  io.stderr(`Wrote ${total - failed.count} of ${total} runs to ${dir} (${spendText()}).\n`);
  return failed.count > 0 ? EXIT.failed : EXIT.ok;
}

/** Runs the benchmark and returns the exit code. Nothing here ends the process. */
export async function runBenchmark(opts: BenchOptions, io: BenchIo, deps: BenchDeps): Promise<number> {
  const heldBack = opts.split === 'held-back';
  if (heldBack && opts.trial) {
    io.stderr('A trial on held-back cases would be a run of them. Estimate the cost with a trial on the development split (--split development --trial).\n');
    return EXIT.badArguments;
  }
  if (!opts.trial && !opts.yes) {
    const script = deps.script ?? DEFAULT_SCRIPT;
    io.stderr(
      `Refusing a ${heldBack ? 'held-back ' : ''}full run without --yes. Estimate the cost first with a 5-case trial:\n  ${commandFor({ ...opts, split: 'development' }, '--trial', script)}\nthen add --yes to run it:\n  ${commandFor(opts, '--yes', script)}\n`,
    );
    return EXIT.badArguments;
  }
  if (heldBack) {
    io.stderr('WARNING: running the held-back cases. They are scored once, at the release milestone (Milestone 6, Task 28). Never tune a prompt or rule against them.\n');
  }

  let cases: Case[];
  try {
    cases = selectCases(opts, deps);
  } catch (err) {
    io.stderr(`someone-built-it benchmark: ${describeError(err, deps.secrets)}\n`);
    return EXIT.failed;
  }
  return opts.trial ? runTrial(opts, cases, io, deps) : runFull(opts, cases, io, deps);
}

/**
 * The real wiring: Anthropic for the model, Brave for search, the web and App Store sources, and a page fetch over a
 * page cache in `ctx.cacheDir`. Every outbound request here goes through the guarded fetch (src/sources/netguard.ts).
 * The providers and sources are built once, so the App Store source keeps its spacing between calls across cases.
 */
export function createLiveRunCase(cfg: Config, injected: { runPipeline?: typeof realRunPipeline } = {}): BenchDeps['runCase'] {
  const run = injected.runPipeline ?? realRunPipeline;
  const guarded = guardedFetch();
  const model = createAnthropicProvider(cfg);
  const searchProvider = createBraveProvider(cfg, guarded);
  const sources = [createWebSource(searchProvider), createAppStoreSource(guarded)];
  return (c, ctx) => {
    const cache = new PageCache(ctx.cacheDir);
    const robotsCache = createRobotsCache();
    return run({
      idea: c.idea,
      country: c.country.toLowerCase(),
      depth: ctx.depth,
      maxPages: defaultMaxPages(ctx.depth),
      model,
      searchProvider,
      sources,
      fetch: (url) => fetchPage(url, { cache, userAgent: USER_AGENT, timeoutMs: FETCH_TIMEOUT_MS, maxBytes: FETCH_MAX_BYTES, robotsCache }),
      runsDir: cfg.runsDir,
      secrets: cfg.secrets(),
      thresholds: cfg.thresholds,
    });
  };
}

async function main(): Promise<number> {
  const io: BenchIo = { stdout: (s) => void process.stdout.write(s), stderr: (s) => void process.stderr.write(s) };
  let opts: BenchOptions;
  try {
    opts = parseBenchArgs(process.argv.slice(2));
  } catch (err) {
    if (!(err instanceof BenchUsageError)) throw err;
    io.stderr(`someone-built-it benchmark: ${err.message}\nusage: benchmark/run.ts [--split development|held-back] [--repeats n] [--label name] [--trial] [--yes] [--depth quick|full] [--model ${KNOWN_MODELS.join('|')}]\n`);
    return EXIT.badArguments;
  }
  const loaded = loadConfig();
  const modelId = opts.model ?? loaded.model ?? DEFAULT_MODEL;
  if (!KNOWN_MODELS.includes(modelId)) {
    io.stderr(`someone-built-it benchmark: unknown model "${modelId}" (SBI_MODEL). Use one of: ${KNOWN_MODELS.join(', ')}.\n`);
    return EXIT.badArguments;
  }
  const cfg: Config = { ...loaded, model: modelId };
  io.stdout(`Model: ${modelId}\n`);
  const needsRun = opts.trial || opts.yes;
  if (needsRun) {
    const missing = [cfg.anthropicKey ? '' : 'ANTHROPIC_API_KEY', cfg.braveKey ? '' : 'BRAVE_SEARCH_API_KEY'].filter(Boolean);
    if (missing.length > 0) {
      io.stderr(`someone-built-it benchmark: ${missing.join(' and ')} not set. Keys are read from the environment only (see .env.example).\n`);
      return EXIT.missingKey;
    }
  }
  let live: BenchDeps['runCase'] | undefined;
  return runBenchmark(opts, io, {
    loadCases: () => loadCases(),
    loadSplit: () => loadSplit(),
    runCase: (c, ctx) => (live ??= createLiveRunCase(cfg))(c, ctx),
    resultsRoot: resolve(RESULTS_DIR),
    sharedCacheDir: cfg.cacheDir,
    secrets: cfg.secrets(),
    today: () => new Date().toISOString().slice(0, 10),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    // Let the output drain before exiting.
    (code) => process.stdout.write('', () => process.exit(code)),
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(EXIT.failed);
    },
  );
}
