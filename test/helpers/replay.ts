import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createWebSource } from '../../src/sources/web.js';
import { normaliseUrl } from '../../src/match.js';
import { packagePath } from '../../src/paths.js';
import type { CompleteRequest, ModelProvider, ModelUsage } from '../../src/providers/model.js';
import type { SearchProvider } from '../../src/providers/search.js';
import { FakeModelProvider, FakeSearchProvider } from './fakes.js';
import type { Source } from '../../src/sources/source.js';
import type { OpenedPage, SearchHit } from '../../src/types.js';

/** Where the hand-written fixtures live. */
export function replayDir(name: string): string {
  return packagePath(`test/fixtures/replay/${name}`);
}

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

export interface Replay {
  searchProvider: SearchProvider;
  sources: Source[];
  model: ModelProvider;
  fetch: (url: string) => Promise<OpenedPage>;
  /** Every address fetch was asked for, in order. */
  fetched: string[];
  /** The pages that exist in the fixture, as saved. */
  pages: OpenedPage[];
}

/**
 * Wires a fixture folder (hits.json, pages/*.json, model.json) into fakes. Nothing here touches the network.
 * - hits.json: { web: { "<query text>": SearchHit[] } }
 * - pages/*.json: one OpenedPage each; fetch finds them by normalised address and answers 404 for any other
 * - model.json: replies by label; classify and extract replies are keyed `classify:<address opened>` and `extract:<address opened>` so the order the
 *   concurrent calls arrive in does not matter.
 */
export function loadReplay(name: string, opts: { usdPerCall?: number; usdPerModelCall?: number } = {}): Replay {
  const dir = replayDir(name);
  const hits = readJson<{ web?: Record<string, SearchHit[]> }>(join(dir, 'hits.json'));
  const web = new FakeSearchProvider(new Map(Object.entries(hits.web ?? {})));
  const searchProvider: SearchProvider = {
    name: 'fake',
    usdPerCall: opts.usdPerCall ?? 0,
    search: (q, o) => web.search(q, o),
  };

  const pages = readdirSync(join(dir, 'pages'))
    .filter((f) => f.endsWith('.json'))
    .map((f) => readJson<OpenedPage>(join(dir, 'pages', f)));
  const byUrl = new Map(pages.map((p) => [normaliseUrl(p.url), p]));
  const fetched: string[] = [];
  const fetchFixture = async (url: string): Promise<OpenedPage> => {
    fetched.push(url);
    const page = byUrl.get(normaliseUrl(url));
    if (page) return { ...page };
    return { url, finalUrl: url, status: 404, title: '', text: '', links: [], fetchedAt: '2026-12-11T10:00:00.000Z', fromCache: false, empty: true };
  };

  const replies = new Map(Object.entries(readJson<Record<string, unknown[]>>(join(dir, 'model.json'))));
  const fake = new FakeModelProvider(replies);
  const usd = opts.usdPerModelCall ?? 0;
  const model: ModelProvider = {
    name: 'fake',
    model: 'fake-model',
    async complete<T>(req: CompleteRequest<T>): Promise<{ value: T; usage: ModelUsage }> {
      const keyed = req.label === 'classify' || req.label === 'extract';
      const opened = keyed ? /^Address opened: (.+)$/m.exec(req.user)?.[1] : undefined;
      const out = await fake.complete(opened ? { ...req, label: `${req.label}:${opened}` } : req);
      return { value: out.value, usage: { inputTokens: 10, outputTokens: 5, usd } };
    },
  };

  return { searchProvider, sources: [createWebSource(searchProvider)], model, fetch: fetchFixture, fetched, pages };
}
