import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import * as cheerio from 'cheerio';
import { sameRival } from '../src/match.js';
import { packagePath } from '../src/paths.js';
import { fetchRefusal, guardedFetch, isRefusal } from '../src/sources/netguard.js';
import type { Earning, Rival, RunResult } from '../src/types.js';
import { type Case, loadCases, loadSplit } from './cases.js';

export interface Spread {
  low: number;
  mid: number;
  high: number;
}

export interface PerCase {
  id: string;
  knownRivals: number;
  /** Known rivals found in at least one of the case's runs. */
  found: number;
  /** Known rivals found in none of the case's runs. */
  missed: string[];
  runs: number;
}

export interface Score {
  cases: number;
  recall: Spread;
  hitRate: Spread;
  linkValidity: Spread;
  cost: { medianUsd: number; worstUsd: number; medianSeconds: number; worstSeconds: number };
  perCase: PerCase[];
  /** True when some rival row had no evidence sentence, so its link was checked for resolving only. */
  linkValidityResolveOnly: boolean;
}

export interface ScoreOptions {
  /** True when the address resolves and, if `sentence` is not empty, the sentence appears on the page. */
  linkCheck: (url: string, sentence: string) => Promise<boolean>;
  /** How many link checks run at once. Default 8. */
  concurrency?: number;
}

/** Wraps `fn` so that at most `limit` calls are in flight; the rest wait their turn. */
function limited<A extends unknown[], R>(limit: number, fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  let active = 0;
  const waiting: (() => void)[] = [];
  const release = (): void => {
    active -= 1;
    waiting.shift()?.();
  };
  return async (...args: A): Promise<R> => {
    if (active >= limit) await new Promise<void>((go) => waiting.push(go));
    active += 1;
    try {
      return await fn(...args);
    } finally {
      release();
    }
  };
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function spread(values: number[]): Spread {
  if (values.length === 0) return { low: 0, mid: 0, high: 0 };
  return { low: Math.min(...values), mid: median(values), high: Math.max(...values) };
}

/** Known rivals of the case that the run's direct or partial rivals match. */
function foundIn(run: RunResult, c: Case): { found: string[]; missed: string[] } {
  const reported = [...run.report.direct, ...run.report.partial];
  const found: string[] = [];
  const missed: string[] = [];
  for (const known of c.known_rivals) {
    (reported.some((r) => sameRival(known, r)) ? found : missed).push(known.name);
  }
  return { found, missed };
}

interface Link {
  url: string;
  sentence: string;
  /** A rival row with no evidence sentence: scored on resolving only, and reported as such. */
  noEvidence: boolean;
}

function linksOf(run: RunResult): Link[] {
  const rows = run.report.direct.concat(run.report.partial);
  const earnings: Earning[] = run.report.earnings;
  return [
    ...rows.map((r: Rival) => ({ url: r.url, sentence: r.evidence.trim(), noEvidence: r.evidence.trim() === '' })),
    // An earning carries no evidence sentence, so its link is checked for resolving only.
    ...earnings.map((e) => ({ url: e.url, sentence: '', noEvidence: false })),
  ];
}

export async function scoreRun(runs: Map<string, RunResult[]>, cases: Case[], opts: ScoreOptions): Promise<Score> {
  const caseRuns = cases.map((c) => {
    const list = runs.get(c.id);
    if (!list || list.length === 0) throw new Error(`no runs for case ${c.id}`);
    return { c, list };
  });
  const runCount = Math.max(0, ...caseRuns.map((x) => x.list.length));

  // Each distinct (url, sentence) is checked once, however many runs or cases show it.
  const checks = new Map<string, Promise<boolean>>();
  const linkCheck = limited(Math.max(1, opts.concurrency ?? 8), opts.linkCheck);
  const check = (l: Link): Promise<boolean> => {
    const key = JSON.stringify([l.url, l.sentence]);
    let p = checks.get(key);
    if (!p) {
      p = linkCheck(l.url, l.sentence);
      checks.set(key, p);
    }
    return p;
  };

  const recall: number[] = [];
  const hitRate: number[] = [];
  const linkValidity: number[] = [];
  let resolveOnly = false;

  for (let n = 0; n < runCount; n++) {
    let known = 0;
    let found = 0;
    let withKnown = 0;
    let hits = 0;
    const links: Link[] = [];
    for (const { c, list } of caseRuns) {
      const run = list[n];
      if (!run) continue;
      links.push(...linksOf(run));
      if (c.known_rivals.length === 0) continue;
      const f = foundIn(run, c).found.length;
      known += c.known_rivals.length;
      found += f;
      withKnown += 1;
      if (f > 0) hits += 1;
    }
    if (known > 0) {
      recall.push(found / known);
      hitRate.push(hits / withKnown);
    }
    if (links.length > 0) {
      if (links.some((l) => l.noEvidence)) resolveOnly = true;
      const ok = await Promise.all(links.map(check));
      linkValidity.push(ok.filter(Boolean).length / links.length);
    }
  }

  const allRuns = caseRuns.flatMap((x) => x.list);
  const usd = allRuns.map((r) => r.cost.usd);
  const seconds = allRuns.map((r) => r.cost.seconds);

  const perCase: PerCase[] = caseRuns.map(({ c, list }) => {
    const perRun = list.map((run) => foundIn(run, c));
    const missed = c.known_rivals.map((r) => r.name).filter((name) => perRun.every((p) => p.missed.includes(name)));
    return { id: c.id, knownRivals: c.known_rivals.length, found: c.known_rivals.length - missed.length, missed, runs: list.length };
  });

  return {
    cases: cases.length,
    recall: spread(recall),
    hitRate: spread(hitRate),
    linkValidity: spread(linkValidity),
    cost: {
      medianUsd: median(usd),
      worstUsd: Math.max(0, ...usd),
      medianSeconds: median(seconds),
      worstSeconds: Math.max(0, ...seconds),
    },
    perCase,
    linkValidityResolveOnly: resolveOnly,
  };
}

const pct = (x: number): string => `${(x * 100).toFixed(0)}%`;
const range = (s: Spread): string => `${pct(s.mid)} (${pct(s.low)} to ${pct(s.high)})`;

/** The front-page table: one row per measure, median with the low to high range over repeated runs. */
export function renderScoreTable(score: Score): string {
  const note = score.linkValidityResolveOnly ? ' (resolving only for rows with no evidence sentence)' : '';
  return [
    `| Measure | Result (median, low to high) |`,
    `| --- | --- |`,
    `| Cases | ${score.cases} |`,
    `| Recall of known rivals | ${range(score.recall)} |`,
    `| Hit rate (cases where a known rival was found) | ${range(score.hitRate)} |`,
    `| Link validity${note} | ${range(score.linkValidity)} |`,
    `| Cost per idea | median $${score.cost.medianUsd.toFixed(2)}, worst $${score.cost.worstUsd.toFixed(2)} |`,
    `| Time per idea | median ${score.cost.medianSeconds.toFixed(0)} s, worst ${score.cost.worstSeconds.toFixed(0)} s |`,
  ].join('\n');
}

/** Reads `<caseId>-run<n>.json` files (each a RunResult) from a results folder, ordered by n. */
export function loadRuns(dir: string): Map<string, RunResult[]> {
  const found = new Map<string, { n: number; run: RunResult }[]>();
  for (const file of readdirSync(dir)) {
    const m = /^(.+)-run(\d+)\.json$/.exec(file);
    if (!m) continue;
    const run = JSON.parse(readFileSync(resolve(dir, file), 'utf8')) as RunResult;
    const list = found.get(m[1]) ?? [];
    list.push({ n: Number(m[2]), run });
    found.set(m[1], list);
  }
  return new Map([...found].map(([id, list]) => [id, list.sort((a, b) => a.n - b.n).map((x) => x.run)]));
}

const squash = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase();

/** Visible text the way the pipeline reads a page: entities decoded, script and style dropped, no space added at inline tags. */
export function visibleText(html: string): string {
  const $ = cheerio.load(html);
  $('script, style, noscript').remove();
  return squash($.root().text());
}

type Attempt = { ok: true; html: string | null } | { ok: false; retry: boolean };

const MAX_REDIRECTS = 5;

/**
 * One try at a link. A report address is a page the pipeline opened, but that page decides what it answers later, so
 * the answer can be a redirect to a private address. Redirects are followed by hand, one hop per request, and every
 * address (the first and each hop) is checked before it is requested; the fetch itself refuses a name that resolves to
 * a private address. A refusal is not retried.
 */
async function attempt(url: string, wantText: boolean, fetchImpl: typeof fetch): Promise<Attempt> {
  try {
    const signal = AbortSignal.timeout(20_000);
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (fetchRefusal(current)) return { ok: false, retry: false };
      const res = await fetchImpl(current, {
        redirect: 'manual',
        signal,
        headers: { 'User-Agent': 'someone-built-it-scorer (+https://github.com/steve-cstech/someone-built-it)' },
      });
      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location) {
        await res.body?.cancel();
        current = new URL(location, current).href;
        continue;
      }
      if (res.status < 200 || res.status >= 400) {
        await res.body?.cancel();
        // A rate limit or a server error may pass on a second try; a 404 will not.
        return { ok: false, retry: res.status === 429 || res.status >= 500 };
      }
      if (!wantText) {
        await res.body?.cancel();
        return { ok: true, html: null };
      }
      return { ok: true, html: await res.text() };
    }
    return { ok: false, retry: false };
  } catch (err) {
    return { ok: false, retry: !isRefusal(err) };
  }
}

/** A real link check over `fetchImpl`: the page loads and, when a sentence is given, the sentence appears in its text. A transient failure is tried once more. */
export function createLinkCheck(fetchImpl: typeof fetch): ScoreOptions['linkCheck'] {
  return async (url, sentence) => {
    let result = await attempt(url, sentence !== '', fetchImpl);
    if (!result.ok && result.retry) result = await attempt(url, sentence !== '', fetchImpl);
    if (!result.ok) return false;
    return result.html === null || visibleText(result.html).includes(squash(sentence));
  };
}

/** The link check the scorer uses: public internet hosts only (src/sources/netguard.ts). */
export const fetchLinkCheck: ScoreOptions['linkCheck'] = createLinkCheck(guardedFetch());

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: { split: { type: 'string' }, out: { type: 'string' } },
    allowPositionals: true,
  });
  const dir = positionals[0];
  if (!dir || (values.split !== 'development' && values.split !== 'held-back')) {
    console.error('usage: score.ts <results dir> --split development|held-back [--out <file>]');
    process.exit(2);
  }
  const split = loadSplit();
  const ids = new Set(values.split === 'development' ? split.development : split.heldBack);
  const cases = loadCases(packagePath('benchmark/cases.jsonl')).filter((c) => ids.has(c.id));
  const score = await scoreRun(loadRuns(resolve(dir)), cases, { linkCheck: fetchLinkCheck });
  console.log(renderScoreTable(score));
  if (values.out) {
    const out = resolve(values.out);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, JSON.stringify(score, null, 2) + '\n');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
