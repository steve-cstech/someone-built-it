import { randomBytes } from 'node:crypto';
import { mapLimit } from '../limit.js';
import { rivalKey, storeIds } from '../match.js';
import type { CompleteRequest, ModelProvider, ModelUsage } from '../providers/model.js';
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
  Facts,
  OpenedPage,
  RunResult,
  Rival,
  Thresholds,
  Unchecked,
} from '../types.js';
import { classify, type ClassifyResult } from './classify.js';
import { openCandidates, OPEN_CONCURRENCY, toCandidates } from './open.js';
import { writeQueries } from './queries.js';
import { searchAll } from './search.js';
import { understand } from './understand.js';

/** Spec: --max-pages is 40 for quick and 120 for full. */
export function defaultMaxPages(depth: Depth): number {
  return depth === 'full' ? 120 : 40;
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
      const out = await model.complete(req);
      total += out.usage.usd;
      return out;
    },
  };
  return { provider, usd: () => total };
}

/**
 * The pipeline: understand, queries, search, open, classify, page discovery, then the report.
 * (Extract, earnings and the verdict rules arrive in Milestone 4; the report carries the placeholder verdict.)
 */
export async function runPipeline(opts: RunOptions): Promise<RunResult> {
  const started = Date.now();
  const say = (line: string): void => opts.onProgress?.(line);
  const maxPages = opts.maxPages ?? defaultMaxPages(opts.depth);
  const concurrency = opts.concurrency ?? OPEN_CONCURRENCY;
  const { provider: model, usd: modelUsd } = metered(opts.model);
  const trail = new TrailWriter(opts.runsDir, newRunId(), opts.secrets);

  say('Reading the idea');
  const idea = await understand(opts.idea, opts.country, model);
  trail.decision('understand', opts.idea, idea);

  say('Writing searches');
  const queries = await writeQueries(idea, opts.country, model);

  say(`Searching (${queries.length} queries, ${opts.sources.length} sources)`);
  const searched = await searchAll(queries, opts.country, opts.sources, trail);
  const candidates = toCandidates(searched.hits);
  say(`Found ${candidates.length} candidate products`);

  const unchecked: Unchecked[] = [];
  const opened: { candidate: Candidate; page: OpenedPage }[] = [];
  const rivals: Rival[] = [];

  const judge = async (batch: { candidate: Candidate; page: OpenedPage }[]): Promise<ClassifyResult[]> => {
    const results = await mapLimit(batch, (item) => classify(idea, opts.country, item, model, trail), { concurrency });
    for (const r of results) {
      if ('unchecked' in r) unchecked.push(r.unchecked);
      else if (r.classification.label !== 'not-relevant') rivals.push(toRival(r.candidate, r.page, r.classification));
    }
    return results;
  };

  say(`Opening up to ${maxPages} pages`);
  const first = await openCandidates(candidates, { maxPages, fetchAttemptsSoFar: 0, fetch: opts.fetch, trail });
  unchecked.push(...first.unchecked);
  opened.push(...first.opened);
  say(`Opened ${first.opened.length} pages, judging them`);
  const firstResults = await judge(first.opened);

  // Page discovery: products a page names (a comparison or "alternatives" page) become candidates, once,
  // within the same cap. No discovery from the pages found this way.
  const known = new Set(candidates.map((c) => c.key));
  const discovered: Candidate[] = [];
  for (const r of firstResults) {
    if (!('classification' in r)) continue;
    const found: string[] = [];
    for (const named of r.classification.namedProducts) {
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
  if (discovered.length > 0) {
    say(`Opening ${discovered.length} products named on those pages`);
    const second = await openCandidates(discovered, {
      maxPages,
      fetchAttemptsSoFar: first.fetchAttempts,
      fetch: opts.fetch,
      trail,
    });
    unchecked.push(...second.unchecked);
    opened.push(...second.opened);
    cappedAt ??= second.cappedAt;
    await judge(second.opened);
  }

  const openedUrls = new Set<string>();
  for (const { page } of opened) {
    openedUrls.add(page.url);
    openedUrls.add(page.finalUrl);
  }

  const report = buildReport({
    idea: opts.idea,
    understood: idea,
    country: opts.country,
    rivals,
    earnings: [],
    unchecked,
    sourcesUnavailable: searched.unavailable,
    openedUrls,
    pagesOpened: opened.length,
    ...(cappedAt !== undefined ? { cappedAt } : {}),
    thresholds: opts.thresholds,
    model: opts.model.model,
    searchProvider: opts.searchProvider.name,
  });

  trail.report(renderMarkdown(report), renderJson(report));
  say(`Report written: ${report.direct.length} direct and ${report.partial.length} partial rivals`);

  const modelCost = modelUsd();
  const searchCost = searched.searchCalls * opts.searchProvider.usdPerCall;
  return {
    report,
    runDir: trail.dir,
    cost: {
      modelUsd: modelCost,
      searchUsd: searchCost,
      usd: modelCost + searchCost,
      searchCalls: searched.searchCalls,
      seconds: (Date.now() - started) / 1000,
    },
  };
}
