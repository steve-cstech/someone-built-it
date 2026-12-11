import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { packagePath } from './paths.js';
import type { Depth, SourceId, Thresholds } from './types.js';

const pkg = JSON.parse(readFileSync(packagePath('package.json'), 'utf8')) as { version: string; homepage: string };

/** Sent with every page and robots.txt request, so site owners can see who is asking and where to read about it. */
export const USER_AGENT = `someone-built-it/${pkg.version} (+${pkg.homepage})`;

export const VERSION: string = pkg.version;

/** The classify step sends at most this many characters of a page to the model, which bounds the cost of one call. */
export const CLASSIFY_PAGE_CHARS = 20_000;
/** ...and at most this many of the page's links, which the model needs to name other products with an address. */
export const CLASSIFY_MAX_LINKS = 200;
/** Evidence shorter than this (after whitespace is collapsed) cannot be a sentence, so a lone word that happens to be on the page is not accepted. */
export const CLASSIFY_MIN_EVIDENCE_CHARS = 20;

/**
 * What each `--depth` does: quick targets about 2 minutes, full opens more pages and checks more sources.
 * `maxPages` is the default for `--max-pages`; `queriesPerSource` is the most queries sent to any one source (the
 * user's own wording is always kept); `sources` are the places searched; `earnings` switches the earnings step.
 */
export const DEPTHS: Record<Depth, { maxPages: number; queriesPerSource: number; sources: SourceId[]; earnings: boolean }> = {
  quick: { maxPages: 40, queriesPerSource: 6, sources: ['web', 'appstore'], earnings: true },
  full: { maxPages: 120, queriesPerSource: 12, sources: ['web', 'appstore', 'github'], earnings: true },
};

export interface Config {
  anthropicKey: string;
  braveKey: string;
  githubToken?: string;
  /** The model id from SBI_MODEL, when set; the CLI's --model overrides it, and the provider checks it is known. */
  model?: string;
  cacheDir: string;
  runsDir: string;
  firstRunMarker: string;
  thresholds: Thresholds;
  /** Every non-empty configured key value, for redaction. */
  secrets(): string[];
}

const thresholdsSchema = z.object({
  crowdedDirectRivals: z.number().int().positive(),
  crowdedFreeRatings: z.number().int().nonnegative(),
  lowConfidenceMinPages: z.number().int().nonnegative(),
});

function loadThresholds(env: NodeJS.ProcessEnv): Thresholds {
  const file = env.SBI_VERDICT_CONFIG ? resolve(env.SBI_VERDICT_CONFIG) : packagePath('verdict.config.json');
  const parsed = thresholdsSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')));
  if (!parsed.success) throw new Error(`Invalid verdict config ${file}: ${parsed.error.issues[0]?.message ?? 'bad shape'}`);
  return parsed.data;
}

function clean(value: string | undefined): string {
  return (value ?? '').trim();
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const anthropicKey = clean(env.ANTHROPIC_API_KEY);
  const braveKey = clean(env.BRAVE_SEARCH_API_KEY);
  const githubToken = clean(env.GITHUB_TOKEN) || undefined;
  return {
    anthropicKey,
    braveKey,
    githubToken,
    model: clean(env.SBI_MODEL) || undefined,
    cacheDir: join(homedir(), '.cache', 'someone-built-it'),
    runsDir: resolve('./runs'),
    firstRunMarker: join(homedir(), '.config', 'someone-built-it', 'first-run'),
    thresholds: loadThresholds(env),
    secrets: () => [anthropicKey, braveKey, githubToken ?? ''].filter((s) => s.length > 0),
  };
}
