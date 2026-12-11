import { randomBytes } from 'node:crypto';
import { DEPTHS } from '../config.js';
import { mapLimit } from '../limit.js';
import { rivalKey, storeIds } from '../match.js';
import { redactDeep, redactSecrets } from '../redact.js';
import { usageOf, type CompleteRequest, type ModelProvider, type ModelUsage } from '../providers/model.js';
import type { SearchProvider } from '../providers/search.js';
import { renderJson } from '../report/json.js';
import { renderMarkdown } from '../report/markdown.js';
import { buildReport } from '../report/build.js';
import type { Source } from '../sources/source.js';
import { TrailWriter } from '../trail/writer.js';
import type {
  Candidate,
  Classification,
  Country,
  Depth,
  Earning,
  Facts,
  OpenedPage,
  RunResult,
  Rival,
  Query,
  Thresholds,
  Unchecked,
} from '../types.js';
import { classify, type ClassifyResult } from './classify.js';
import { EARNINGS_MAX_PAGES, findEarnings } from './earnings.js';
import { EXTRACT_FAILED, extractForRival } from './extract.js';
import { decideVerdict } from './verdict.js';
import { hostRefusal } from '../sources/netguard.js';
import { addRefused, discoveryAllowed, openCandidates, OPEN_CONCURRENCY, toCandidates } from './open.js';
import { broadenQueries, earningsQueries, writeQueries } from './queries.js';
import { searchAll } from './search.js';
import { understand } from './understand.js';

/** What the report's "What I could not check" calls a retry that did not run. */
const BROADENED_RETRY = 'broadened retry';

/** Spec: --max-pages is 40 for quick and 120 for full (`DEPTHS`). */
export function defaultMaxPages(depth: Depth): number {
  return DEPTHS[depth].maxPages;
}

/**
 * At most `max` queries per source. The user's own wording is never the one dropped: it is the query nearest to what
 * they typed, and code (not the model) added it for that reason.
 */
function capQueries(queries: Query[], max: number): Query[] {
  if (queries.length <= max) return queries;
  const own = queries.find((q) => q.angle === 'user-wording');
  const others = queries.filter((q) => q !== own);
  const keep = new Set(others.slice(0, own ? max - 1 : max));
  return queries.filter((q) => q === own || keep.has(q));
}

export interface RunOptions {
  idea: string;
  country: Country;
  depth: Depth;
  /** Cap on page fetch attempts. Defaults to `defaultMaxPages(depth)`. */
  maxPages?: number;
  model: ModelProvider;
  /**
   * The search provider behind the web source. Added to the plan's option list: the report names it and
   * the search cost is calls x its `usdPerCall`, and neither can be read from a Source.
   */
  searchProvider: SearchProvider;
  sources: Source[];
  fetch: (url: string) => Promise<OpenedPage>;
  runsDir: string;
  secrets: string[];
  thresholds: Thresholds;
  /** Classify calls in flight at once. Default 6 (spec: at most 6 requests in flight). */
  concurrency?: number;
  onProgress?: (line: string) => void;
  /**
   * Notes for "What I could not check" that only become known during the run (`--browser` without playwright). Read
   * once, after every page has been fetched.
   */
  notes?: () => Unchecked[];
}

/**
 * A row for the report. Rule 1 holds because the url is the final address of a page this run opened:
 * the only way to get a Rival is through an OpenedPage and its classification.
 */
export function toRival(candidate: Candidate, page: OpenedPage, classification: Classification, facts: Facts = {}): Rival {
  if (classification.label === 'not-relevant') {
    throw new Error(`toRival: "${candidate.name}" is not-relevant and cannot be a rival`);
  }
  const appStoreId = candidate.appStoreId ?? storeIds(page.finalUrl).appStoreId;
  return {
    name: candidate.name,
    url: page.finalUrl,
    label: classification.label,
    evidence: classification.evidence,
    facts: { ...facts },
    ...(appStoreId ? { appStoreId } : {}),
    firstFoundIn: candidate.firstFoundIn,
  };
}

function newRunId(): string {
  const stamp = new Date().toISOString().replace(/\.\d+Z$/, 'Z').replace(/:/g, '-');
  // The random tail keeps two runs started in the same second apart.
  return `${stamp}-${randomBytes(3).toString('hex')}`;
}

/** Adds up what the model calls cost, whichever step makes them. */
function metered(model: ModelProvider): { provider: ModelProvider; usd: () => number } {
  let total = 0;
  const provider: ModelProvider = {
    name: model.name,
    model: model.model,
    async complete<T>(req: CompleteRequest<T>): Promise<{ value: T; usage: ModelUsage }> {
      try {
        const out = await model.complete(req);
        total += out.usage.usd;
        return out;
      } catch (err) {
        // A call that fails after paid attempts (two bad replies) was still billed.
        total += usageOf(err)?.usd ?? 0;
        throw err;
      }
    },
  };
  return { provider, usd: () => total };
}

/**
 * Records on a thrown error what the run had cost when it failed (model calls and searches), so a caller that
 * budgets, such as the benchmark, can count paid runs that threw. Returns the same error.
 */
export function attachSpend<E>(err: E, usd: number): E {
  if (err instanceof Error) (err as Error & { spentUsd?: number }).spentUsd = usd;
  return err;
}

/** What `runPipeline` recorded on an error it threw, if anything. */
export function spentOf(err: unknown): number | undefined {
  const usd = err instanceof Error ? (err as Error & { spentUsd?: unknown }).spentUsd : undefined;
  return typeof usd === 'number' && Number.isFinite(usd) ? usd : undefined;
}

/** A rejected key or a refused permission: every later call would fail the same way, so the run stops. */
function isFatalModelError(err: unknown): boolean {
  const status = typeof err === 'object' && err !== null ? (err as { status?: unknown }).status : undefined;
  return status === 401 || status === 403;
}

/** One line per source: the same source failing again is not a second unavailable source. */
function mergeUnavailable(into: string[], entries: string[]): void {
  for (const entry of entries) {
    const id = entry.split(':')[0];
    if (!into.some((u) => u.split(':')[0] === id)) into.push(entry);
  }
}

function failureReason(err: unknown, secrets: string[]): string {
  const message = err instanceof Error ? err.message : String(err);
  const clean = redactSecrets(message, secrets).replace(/\s+/g, ' ').trim().slice(0, 200);
  return `model call failed: ${clean || 'unknown error'}`;
}

/**
 * The pipeline: understand, queries, search, open, classify, page discovery, the broadened retry, extract, earnings,
 * the verdict rules, then the report.
 */
export async function runPipeline(opts: RunOptions): Promise<RunResult> {
  const meter = metered(opts.model);
  const searchSpend = { usd: 0 };
  try {
    return await execute(opts, meter, searchSpend);
  } catch (err) {
    // A run that throws after paid calls (a dead provider, a rejected key) was still billed.
    throw attachSpend(err, meter.usd() + searchSpend.usd);
  }
}

async function execute(opts: RunOptions, meter: ReturnType<typeof metered>, searchSpend: { usd: number }): Promise<RunResult> {
  const started = Date.now();
  const say = (line: string): void => opts.onProgress?.(line);
  const maxPages = opts.maxPages ?? defaultMaxPages(opts.depth);
  const concurrency = opts.concurrency ?? OPEN_CONCURRENCY;
  const { provider: model, usd: modelUsd } = meter;
  const trail = new TrailWriter(opts.runsDir, newRunId(), opts.secrets);

  say('Reading the idea');
  const idea = await understand(opts.idea, opts.country, model);
  trail.decision('understand', opts.idea, idea);

  say('Writing searches');
  const preset = DEPTHS[opts.depth];
  const queries = capQueries(await writeQueries(idea, opts.country, model), preset.queriesPerSource);

  say(`Searching (${queries.length} queries, ${opts.sources.length} sources)`);
  const searched = await searchAll(queries, opts.country, opts.sources, trail);
  let searchCalls = searched.searchCalls;
  searchSpend.usd = searchCalls * opts.searchProvider.usdPerCall;
  const sourcesUnavailable = [...searched.unavailable];
  const unchecked: Unchecked[] = [];
  const candidates = toCandidates(searched.hits, trail, unchecked);
  say(`Found ${candidates.length} candidate products`);

  const opened: { candidate: Candidate; page: OpenedPage }[] = [];
  const rivals: Rival[] = [];
  // The page each rival was judged on, for the extract step.
  const rivalPages = new Map<Rival, OpenedPage>();

  // The same product can be reached by two addresses (a redirect, an alias). One row per product: the first wins.
  const rivalKeys = new Set<string>();
  let judged = 0;
  let failed = 0;
  let firstModelFailure: unknown;

  const judge = async (batch: { candidate: Candidate; page: OpenedPage }[]): Promise<ClassifyResult[]> => {
    const results = await mapLimit(
      batch,
      async (item): Promise<ClassifyResult> => {
        try {
          return await classify(idea, opts.country, item, model, trail);
        } catch (err) {
          // One failed call (a network blip, a 429 or 5xx that outlived the SDK's retries) must not throw away
          // every call already paid for. A rejected key is different: it would fail the rest the same way.
          if (isFatalModelError(err)) throw err;
          failed += 1;
          firstModelFailure ??= err;
          const reason = failureReason(err, opts.secrets);
          trail.decision('classify', item.candidate.url, { key: item.candidate.key, outcome: 'unchecked', reason });
          return { candidate: item.candidate, unchecked: { what: `${item.candidate.name} (${item.candidate.url})`, reason } };
        }
      },
      { concurrency },
    );
    judged += results.length;
    for (const r of results) {
      if ('unchecked' in r) {
        unchecked.push(r.unchecked);
        continue;
      }
      if (r.classification.label === 'not-relevant') continue;
      const key = rivalKey({ url: r.page.finalUrl, name: r.candidate.name });
      if (rivalKeys.has(key)) {
        trail.decision('dedupe', r.page.finalUrl, { key, candidate: r.candidate.key });
        continue;
      }
      rivalKeys.add(key);
      const rival = toRival(r.candidate, r.page, r.classification);
      rivals.push(rival);
      rivalPages.set(rival, r.page);
    }
    // Every classify call so far failed: the provider is down, and an empty report would read as "no rivals".
    if (failed > 0 && failed === judged) throw firstModelFailure;
    return results;
  };

  // Pages kept back for the earnings search, so the rival passes cannot use the whole cap before it runs (on the first
  // real run, 11 Dec 2026, they always did). EARNINGS_MAX_PAGES are kept back, only from a cap of at least twice that,
  // so a deliberately small --max-pages still goes entirely to rival candidates.
  const earningsPlanned = preset.earnings && opts.sources.some((s) => s.id === 'web');
  const reserved = earningsPlanned && maxPages >= 2 * EARNINGS_MAX_PAGES ? EARNINGS_MAX_PAGES : 0;
  const rivalPageCap = maxPages - reserved;

  say(`Opening up to ${rivalPageCap} pages`);
  const first = await openCandidates(candidates, { maxPages: rivalPageCap, fetchAttemptsSoFar: 0, fetch: opts.fetch, trail });
  unchecked.push(...first.unchecked);
  opened.push(...first.opened);
  say(`Opened ${first.opened.length} pages, judging them`);
  const firstResults = await judge(first.opened);

  // Page discovery: products a page names (a comparison or "alternatives" page) become candidates, once,
  // within the same cap. No discovery from the pages found this way.
  const known = new Set(candidates.map((c) => c.key));
  // A product already opened under another address (a redirect) is not opened a second time.
  for (const { candidate, page } of opened) known.add(rivalKey({ url: page.finalUrl, name: candidate.name }));
  const discovered: Candidate[] = [];
  for (const r of firstResults) {
    if (!('classification' in r)) continue;
    if (!discoveryAllowed(r.page.finalUrl)) {
      if (r.classification.namedProducts.length > 0) {
        trail.decision('discover', r.page.finalUrl, { outcome: 'skipped', reason: 'store page: its links are store suggestions' });
      }
      continue;
    }
    const found: string[] = [];
    for (const named of r.classification.namedProducts) {
      // A page can name any address. Only public web hosts are opened.
      const refusal = hostRefusal(named.url);
      if (refusal) {
        trail.decision('discover', named.url, { outcome: 'dropped', reason: refusal, foundOn: r.page.finalUrl });
        addRefused(unchecked, named.name, named.url, refusal);
        continue;
      }
      const key = rivalKey({ url: named.url, name: named.name });
      if (known.has(key)) continue;
      known.add(key);
      const appStoreId = storeIds(named.url).appStoreId;
      discovered.push({
        key,
        name: named.name,
        url: named.url,
        firstFoundIn: { source: 'page', query: r.page.finalUrl },
        ...(appStoreId ? { appStoreId } : {}),
      });
      found.push(named.url);
    }
    if (found.length > 0) trail.decision('discover', r.page.finalUrl, { found });
  }

  let cappedAt = first.cappedAt;
  let fetchAttempts = first.fetchAttempts;
  if (discovered.length > 0) {
    say(`Opening ${discovered.length} products named on those pages`);
    const second = await openCandidates(discovered, {
      maxPages: rivalPageCap,
      fetchAttemptsSoFar: first.fetchAttempts,
      fetch: opts.fetch,
      trail,
    });
    unchecked.push(...second.unchecked);
    opened.push(...second.opened);
    cappedAt ??= second.cappedAt;
    fetchAttempts += second.fetchAttempts;
    await judge(second.opened);
  }

  // The broadened retry: with no direct rival so far, shorter queries go to every source once, and what is new is
  // opened and judged within the same cap. A failure here is reported, never allowed to throw away the first pass.
  let broadenedRetryRan = false;
  if (!rivals.some((r) => r.label === 'direct')) {
    if (fetchAttempts >= rivalPageCap) {
      trail.decision('broadened-retry', 'skipped', { outcome: 'skipped', reason: 'page cap already reached' });
      unchecked.push({ what: BROADENED_RETRY, reason: 'not run: --max-pages cap already reached' });
    } else {
      say('No direct rival yet, trying broader searches');
      let broad: Query[] | undefined;
      try {
        broad = capQueries(await broadenQueries(idea, model), preset.queriesPerSource);
      } catch (err) {
        if (isFatalModelError(err)) throw err;
        const reason = failureReason(err, opts.secrets);
        trail.decision('broadened-retry', 'queries', { outcome: 'failed', reason });
        unchecked.push({ what: BROADENED_RETRY, reason });
      }
      if (broad) {
        broadenedRetryRan = true;
        const wide = await searchAll(broad, opts.country, opts.sources, trail);
        searchCalls += wide.searchCalls;
        searchSpend.usd = searchCalls * opts.searchProvider.usdPerCall;
        mergeUnavailable(sourcesUnavailable, wide.unavailable);
        const fresh = toCandidates(wide.hits, trail, unchecked).filter((c) => !known.has(c.key));
        for (const c of fresh) known.add(c.key);
        trail.decision('broadened-retry', 'ran', {
          queries: broad.map((q) => q.text),
          hits: wide.hits.length,
          newCandidates: fresh.length,
        });
        say(`Opening ${fresh.length} new candidates from the broader searches`);
        const third = await openCandidates(fresh, { maxPages: rivalPageCap, fetchAttemptsSoFar: fetchAttempts, fetch: opts.fetch, trail });
        unchecked.push(...third.unchecked);
        opened.push(...third.opened);
        fetchAttempts += third.fetchAttempts;
        cappedAt ??= third.cappedAt;
        await judge(third.opened);
      }
    }
  }

  // Extract: facts for each direct or partial rival, read from the page it was judged on. A rival whose facts
  // cannot be read stays in the report with none, and the report says so.
  if (rivals.length > 0) {
    say(`Reading facts for ${rivals.length} rivals`);
    const outcomes = await mapLimit(
      rivals,
      async (rival): Promise<{ facts: Facts; unchecked?: Unchecked }> => {
        const page = rivalPages.get(rival);
        if (!page) return { facts: {} };
        try {
          return await extractForRival(rival.name, page, model, trail);
        } catch (err) {
          // As in classify: one failed call does not throw away the rest, but a rejected key would fail them all.
          if (isFatalModelError(err)) throw err;
          const reason = `${EXTRACT_FAILED}: ${failureReason(err, opts.secrets)}`;
          trail.decision('extract', page.finalUrl, { outcome: 'unchecked', reason });
          return { facts: {}, unchecked: { what: rival.name, reason } };
        }
      },
      { concurrency },
    );
    outcomes.forEach((out, i) => {
      const rival = rivals[i];
      if (rival) rival.facts = out.facts;
      if (out.unchecked) unchecked.push(out.unchecked);
    });
  }

  // The rival passes stopped at their share of the cap: the report gives the cap the user set, and says how it was split.
  if (cappedAt !== undefined) {
    cappedAt = maxPages;
    if (reserved > 0) {
      unchecked.push({
        what: 'pages kept for the earnings search',
        reason: `${reserved} of the ${maxPages} pages were kept for the earnings search, so at most ${rivalPageCap} went to rival candidates`,
      });
    }
  }

  // Earnings: the web is searched for revenue listings and founders' own figures, and the pages found are read. These
  // pages share the run's cap and count as opened, so honesty rule 1 accepts the links on the earnings lines.
  let earnings: Earning[] = [];
  let earningsPages: OpenedPage[] = [];
  const webSources = opts.sources.filter((s) => s.id === 'web');
  if (!preset.earnings) {
    trail.decision('earnings', 'skipped', { outcome: 'skipped', reason: `not part of --depth ${opts.depth}` });
    unchecked.push({ what: 'earnings search', reason: `not run: not part of --depth ${opts.depth}` });
  } else if (webSources.length === 0) {
    unchecked.push({ what: 'earnings search', reason: 'not run: no web search source is configured' });
  } else if (fetchAttempts >= maxPages) {
    // As with the broadened retry: no billed search whose pages could only be listed as not opened.
    trail.decision('earnings', 'skipped', { outcome: 'skipped', reason: 'page cap already reached' });
    unchecked.push({ what: 'earnings search', reason: 'not run: --max-pages cap already reached' });
  } else {
    say('Looking for what small makers earn');
    const found = await searchAll(earningsQueries(idea), opts.country, webSources, trail);
    searchCalls += found.searchCalls;
    searchSpend.usd = searchCalls * opts.searchProvider.usdPerCall;
    mergeUnavailable(sourcesUnavailable, found.unavailable);
    const result = await findEarnings(idea, found.hits, {
      fetch: opts.fetch,
      model,
      trail,
      maxPages,
      fetchAttemptsSoFar: fetchAttempts,
      reuse: opened.map((o) => o.page),
      concurrency,
      onModelError: (err) => {
        // As in classify: one failed call does not throw away the rest, but a rejected key would fail them all.
        if (isFatalModelError(err)) throw err;
        return failureReason(err, opts.secrets);
      },
    });
    earnings = result.earnings;
    earningsPages = result.opened;
    unchecked.push(...result.unchecked);
    cappedAt ??= result.cappedAt;
  }

  unchecked.push(...(opts.notes?.() ?? []));

  const openedUrls = new Set<string>();
  for (const { page } of opened) {
    openedUrls.add(page.url);
    openedUrls.add(page.finalUrl);
  }
  for (const page of earningsPages) {
    openedUrls.add(page.url);
    openedUrls.add(page.finalUrl);
  }

  const pagesOpened = opened.length + earningsPages.length;
  // A main source that could not be searched fully lowers confidence. Entries read '<id>: <reason>'.
  const mainIds = new Set(opts.sources.filter((s) => s.main).map((s) => s.id as string));
  const mainSourceUnavailable = sourcesUnavailable.some((u) => mainIds.has(u.split(':')[0] ?? ''));
  const verdict = decideVerdict({
    direct: rivals.filter((r) => r.label === 'direct'),
    earnings,
    pagesOpened,
    mainSourceUnavailable,
    broadenedRetryRan,
    thresholds: opts.thresholds,
  });
  trail.decision('verdict', verdict.name, { reason: verdict.reason, flags: verdict.flags });

  // Secrets come out of the report's data before anything renders it: markdown escaping would change a key that
  // contains `_` or `*`, and the markdown the CLI prints is not passed through the trail's redaction.
  const report = redactDeep(buildReport({
    idea: opts.idea,
    understood: idea,
    country: opts.country,
    rivals,
    earnings,
    unchecked,
    sourcesUnavailable,
    broadenedRetry: broadenedRetryRan,
    openedUrls,
    pagesOpened,
    verdict,
    ...(cappedAt !== undefined ? { cappedAt } : {}),
    thresholds: opts.thresholds,
    model: opts.model.model,
    searchProvider: opts.searchProvider.name,
  }), opts.secrets);

  trail.report(renderMarkdown(report), renderJson(report));
  say(`Report written: ${report.direct.length} direct and ${report.partial.length} partial rivals`);

  const modelCost = modelUsd();
  const searchCost = searchSpend.usd;
  return {
    report,
    runDir: trail.dir,
    cost: {
      modelUsd: modelCost,
      searchUsd: searchCost,
      usd: modelCost + searchCost,
      searchCalls,
      seconds: (Date.now() - started) / 1000,
    },
  };
}
