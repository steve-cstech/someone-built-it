#!/usr/bin/env node
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CommanderError, Command, InvalidArgumentError, Option } from 'commander';
import { DEPTHS, loadConfig, USER_AGENT, VERSION, type Config } from './config.js';
import { runPipeline } from './pipeline/run.js';
import { showPrivacyNoticeOnce } from './privacy.js';
import { createAnthropicProvider, DEFAULT_MODEL, KNOWN_MODELS } from './providers/anthropic.js';
import { createBraveProvider } from './providers/brave.js';
import { RecordingModelProvider, type ModelProvider } from './providers/model.js';
import { copyRunForReplay } from './record.js';
import { redactSecrets } from './redact.js';
import { renderJson } from './report/json.js';
import { renderMarkdown } from './report/markdown.js';
import { createAppStoreSource } from './sources/appstore.js';
import { createBrowserFetch } from './sources/browser.js';
import { PageCache } from './sources/cache.js';
import { fetchPage } from './sources/fetch.js';
import { createGitHubSource } from './sources/github.js';
import { guardedFetch } from './sources/netguard.js';
import { createRobotsCache } from './sources/robots.js';
import type { Source } from './sources/source.js';
import { createWebSource } from './sources/web.js';
import type { SearchProvider } from './providers/search.js';
import type { Country, Depth, SourceId } from './types.js';

/** Exit codes: 0 report written; 1 run failed; 2 bad arguments; 3 missing key. */
export const EXIT = { ok: 0, failed: 1, badArguments: 2, missingKey: 3 } as const;

const MIN_IDEA_CHARS = 10;
const FETCH_TIMEOUT_MS = 20_000;
const FETCH_MAX_BYTES = 5_000_000;

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
  env: NodeJS.ProcessEnv;
}

interface Options {
  country: string;
  depth: Depth;
  json?: boolean;
  out?: string;
  maxPages?: number;
  browser?: boolean;
  record?: string;
  model?: string;
}

class UsageError extends Error {}

function parseMaxPages(value: string): number {
  if (!/^\d+$/.test(value) || Number(value) < 1) throw new InvalidArgumentError('--max-pages must be a whole number of at least 1');
  return Number(value);
}

/** Two ASCII letters that name a region. Lower case out. */
function checkCountry(raw: string): Country {
  if (!/^[A-Za-z]{2}$/.test(raw)) throw new UsageError(`--country must be a two-letter ISO country code such as gb or us (got "${raw}")`);
  const code = raw.toUpperCase();
  // Intl knows every assigned region; an unassigned code comes back as itself or as "Unknown Region".
  const name = new Intl.DisplayNames(['en'], { type: 'region' }).of(code);
  if (!name || name === code || name === 'Unknown Region') throw new UsageError(`Unknown country code "${raw}". Use a two-letter ISO 3166-1 code such as gb or us`);
  return raw.toLowerCase();
}

function checkIdea(raw: string): string {
  const idea = raw.trim();
  if (idea.length < MIN_IDEA_CHARS) {
    throw new UsageError(`The idea must be at least ${MIN_IDEA_CHARS} characters, one sentence about what the app does (got ${idea.length})`);
  }
  return idea;
}

function missingKeys(cfg: Config): string[] {
  const missing: string[] = [];
  if (!cfg.anthropicKey) missing.push('ANTHROPIC_API_KEY');
  if (!cfg.braveKey) missing.push('BRAVE_SEARCH_API_KEY');
  return missing;
}

/** Who receives the idea or a search made from it, for the privacy notice, by source. */
const RECIPIENT_OF: Partial<Record<SourceId, string>> = {
  appstore: 'the Apple App Store search',
  github: 'GitHub repository search',
};

/** The sources a depth searches (`DEPTHS`), built in that order. */
function sourcesFor(depth: Depth, searchProvider: SearchProvider, cfg: Config, guarded: typeof fetch): Source[] {
  const make: Record<SourceId, () => Source> = {
    web: () => createWebSource(searchProvider),
    appstore: () => createAppStoreSource(guarded),
    github: () => createGitHubSource(cfg.githubToken, guarded),
  };
  return DEPTHS[depth].sources.map((id) => make[id]());
}

async function execute(rawIdea: string, opts: Options, io: CliIo): Promise<number> {
  const fail = (code: number, message: string): number => {
    io.stderr(`someone-built-it: ${message}\n`);
    return code;
  };

  let idea: string;
  let country: Country;
  try {
    idea = checkIdea(rawIdea);
    country = checkCountry(opts.country);
  } catch (err) {
    if (err instanceof UsageError) return fail(EXIT.badArguments, err.message);
    throw err;
  }

  let cfg: Config;
  try {
    cfg = loadConfig(io.env);
  } catch (err) {
    return fail(EXIT.failed, err instanceof Error ? err.message : String(err));
  }
  // --model wins over SBI_MODEL. An unknown model is a bad argument, found before any key is needed or call made.
  const modelId = opts.model ?? cfg.model ?? DEFAULT_MODEL;
  if (!KNOWN_MODELS.includes(modelId)) {
    return fail(EXIT.badArguments, `unknown model "${modelId}". Use one of: ${KNOWN_MODELS.join(', ')}.`);
  }
  cfg = { ...cfg, model: modelId };
  const missing = missingKeys(cfg);
  if (missing.length > 0) {
    return fail(EXIT.missingKey, `${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} not set. Keys are read from the environment only (see .env.example).`);
  }

  try {
    let model: ModelProvider = createAnthropicProvider(cfg);
    // The search provider, the App Store source and the GitHub source send their requests through the guarded fetch
    // (src/sources/netguard.ts). Each asks for `redirect: 'error'`, since the guard checks one address per call. The model
    // provider uses the Anthropic SDK's own client and is not covered by it.
    const guarded = guardedFetch();
    const searchProvider = createBraveProvider(cfg, guarded);
    const recordDir = opts.record ? resolve(opts.record) : undefined;
    if (recordDir) model = new RecordingModelProvider(model, join(recordDir, 'model.json'));

    const sources = sourcesFor(opts.depth, searchProvider, cfg, guarded);
    // The idea, or searches made from it, go to each of these and nowhere else.
    const recipients = [model.name, searchProvider.name];
    for (const source of sources) {
      const recipient = RECIPIENT_OF[source.id];
      if (recipient) recipients.push(recipient);
    }
    showPrivacyNoticeOnce(cfg, io.stderr, recipients);

    const cache = new PageCache(cfg.cacheDir);
    const robotsCache = createRobotsCache();
    // --browser: a page that loaded with almost no text is opened once in a headless browser (an optional dependency).
    // Page addresses go to the browser; the idea text does not, so the privacy notice is unchanged.
    const browser = opts.browser ? createBrowserFetch(fetchPage) : undefined;
    const pageFetch = browser ?? fetchPage;
    let result;
    try {
      // Tells the user up front, in the report, if playwright is missing, whether or not any page turns out thin.
      await browser?.probe();
      result = await runPipeline({
        idea,
        country,
        depth: opts.depth,
        maxPages: opts.maxPages ?? DEPTHS[opts.depth].maxPages,
        model,
        searchProvider,
        sources,
        fetch: (url) => pageFetch(url, { cache, userAgent: USER_AGENT, timeoutMs: FETCH_TIMEOUT_MS, maxBytes: FETCH_MAX_BYTES, robotsCache }),
        ...(browser ? { notes: () => browser.notes() } : {}),
        runsDir: cfg.runsDir,
        secrets: cfg.secrets(),
        thresholds: cfg.thresholds,
        onProgress: (line) => io.stderr(`${line}\n`),
      });
    } finally {
      await browser?.close();
    }

    if (recordDir) {
      const copied = copyRunForReplay(result.runDir, recordDir);
      io.stderr(`Recorded ${copied.queries} searches and ${copied.pages} pages to ${recordDir}\n`);
    }

    const markdown = renderMarkdown(result.report);
    const json = renderJson(result.report);
    if (opts.out) {
      const file = resolve(opts.out);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, markdown);
      if (opts.json) writeFileSync(`${file}.json`, json);
      io.stderr(`Report written to ${file}${opts.json ? ` and ${file}.json` : ''}\n`);
    } else {
      io.stdout(opts.json ? json : markdown);
    }
    const c = result.cost;
    io.stderr(
      `Trail: ${result.runDir}\nCost: $${c.usd.toFixed(3)} (model $${c.modelUsd.toFixed(3)}, ${c.searchCalls} searches $${c.searchUsd.toFixed(3)}) in ${c.seconds.toFixed(0)}s\n`,
    );
    return EXIT.ok;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return fail(EXIT.failed, `run failed: ${redactSecrets(message, cfg.secrets()).replace(/\s+/g, ' ').trim()}`);
  }
}

/** Parses the arguments, runs, and returns the exit code. Nothing here ends the process. */
export async function runCli(argv: string[], io: CliIo): Promise<number> {
  let code: number = EXIT.ok;
  const program = new Command()
    .name('someone-built-it')
    .description('Has someone built it? Checks a one-sentence app idea against existing products, with a link behind every claim.')
    .version(VERSION)
    .argument('<idea>', `the app idea in one sentence (${MIN_IDEA_CHARS} characters or more)`)
    .option('--country <code>', 'two-letter country code to check', 'gb')
    .addOption(new Option('--depth <depth>', 'quick targets about 2 minutes; full opens more pages and also searches GitHub').choices(['quick', 'full']).default('quick'))
    .option('--json', 'print the report as JSON instead of markdown', false)
    .option('--out <file>', 'write the markdown report to a file (with --json, the JSON goes to <file>.json)')
    .option('--max-pages <n>', `most pages to open (default ${DEPTHS.quick.maxPages} for quick, ${DEPTHS.full.maxPages} for full)`, parseMaxPages)
    .option('--browser', 'retry pages that load with no text in a headless browser (needs the optional playwright package)', false)
    .option('--model <id>', `the Claude model to run on: ${KNOWN_MODELS.join(', ')} (default ${DEFAULT_MODEL}, or SBI_MODEL)`)
    .addOption(new Option('--record <dir>', 'save the model replies, search hits and pages of this run for offline replay').hideHelp())
    .exitOverride()
    .configureOutput({ writeOut: io.stdout, writeErr: io.stderr })
    .action(async (idea: string, options: Options) => {
      code = await execute(idea, options, io);
    });

  try {
    await program.parseAsync(argv, { from: 'user' });
  } catch (err) {
    if (err instanceof CommanderError) return err.exitCode === 0 ? EXIT.ok : EXIT.badArguments;
    throw err;
  }
  return code;
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  const write = (stream: NodeJS.WriteStream) => (text: string) => void stream.write(text);
  runCli(process.argv.slice(2), { stdout: write(process.stdout), stderr: write(process.stderr), env: process.env }).then(
    (code) => {
      // Let piped output drain before exiting, so a long JSON report is not cut off.
      process.stdout.write('', () => process.exit(code));
    },
    (err: unknown) => {
      process.stderr.write(`someone-built-it: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(EXIT.failed);
    },
  );
}
