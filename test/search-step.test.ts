import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { searchAll } from '../src/pipeline/search.js';
import type { Source, SourceResult } from '../src/sources/source.js';
import { TrailWriter } from '../src/trail/writer.js';
import type { Query, SearchHit, SourceId } from '../src/types.js';

let runsDir: string;
let trail: TrailWriter;
beforeEach(() => {
  runsDir = mkdtempSync(join(tmpdir(), 'sbi-search-'));
  trail = new TrailWriter(runsDir, 'run1', []);
});
afterEach(() => rmSync(runsDir, { recursive: true, force: true }));

const q = (text: string): Query => ({ text, angle: 'job' });
const hit = (id: SourceId, url: string, query: string): SearchHit => ({ title: url, url, snippet: '', source: id, query });

function fakeSource(id: SourceId, byQuery: Record<string, SearchHit[]>, extra: Partial<SourceResult> = {}): Source {
  return {
    id,
    main: id === 'web',
    async search(queries) {
      const perQuery = queries.map((query) => ({ query: query.text, hits: byQuery[query.text] ?? [] }));
      const seen = new Set<string>();
      const hits = perQuery.flatMap((p) => p.hits).filter((h) => (seen.has(h.url) ? false : (seen.add(h.url), true)));
      return { hits, calls: queries.length, perQuery, ...extra };
    },
  };
}

function trailLines(file: string): Array<Record<string, unknown>> {
  return readFileSync(join(trail.dir, file), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('searchAll', () => {
  it('returns the union of hits from every source and trails one hits entry per source per query', async () => {
    const web = fakeSource('web', { one: [hit('web', 'https://a.example/', 'one')], two: [] });
    const store = fakeSource('appstore', { one: [], two: [hit('appstore', 'https://apps.apple.com/gb/app/x/id1', 'two')] });
    const result = await searchAll([q('one'), q('two')], 'gb', [web, store], trail);
    expect(result.hits.map((h) => h.url)).toEqual(['https://a.example/', 'https://apps.apple.com/gb/app/x/id1']);
    expect(result.unavailable).toEqual([]);

    const entries = trailLines('hits.jsonl');
    expect(entries).toHaveLength(4);
    expect(entries.map((e) => `${String(e.source)}:${String(e.query)}`).sort()).toEqual(['appstore:one', 'appstore:two', 'web:one', 'web:two']);
    // A query that found nothing is still on record.
    expect(entries.find((e) => e.source === 'web' && e.query === 'two')?.hits).toEqual([]);
    expect(trailLines('queries.jsonl').map((e) => e.text)).toEqual(['one', 'two']);
  });

  it('lists an unavailable source, keeps the other sources hits and still trails what was found', async () => {
    const web = fakeSource('web', { one: [hit('web', 'https://a.example/', 'one')] });
    const store = fakeSource('appstore', {}, { unavailable: 'appstore: 429 Too Many Requests' });
    const result = await searchAll([q('one')], 'gb', [web, store], trail);
    expect(result.unavailable).toEqual(['appstore: 429 Too Many Requests']);
    expect(result.hits).toHaveLength(1);
    expect(trailLines('decisions.jsonl').some((d) => d.step === 'search' && d.subject === 'appstore')).toBe(true);
  });

  it('survives a source that throws despite its contract', async () => {
    const broken: Source = {
      id: 'appstore',
      main: true,
      async search() {
        throw new Error('network down');
      },
    };
    const web = fakeSource('web', { one: [hit('web', 'https://a.example/', 'one')] });
    const result = await searchAll([q('one')], 'gb', [broken, web], trail);
    expect(result.unavailable).toEqual(['appstore: network down']);
    expect(result.hits).toHaveLength(1);
  });

  it('records a failed query in the trail with its error, apart from a query that found nothing', async () => {
    const flaky: Source = {
      id: 'web',
      main: true,
      async search(queries) {
        const perQuery = queries.map((query) =>
          query.text === 'bad' ? { query: query.text, hits: [], error: 'HTTP 500 from provider' } : { query: query.text, hits: [] },
        );
        return { hits: [], calls: queries.length, perQuery, unavailable: 'web: 1 of 2 searches failed (HTTP 500 from provider)' };
      },
    };
    await searchAll([q('bad'), q('empty')], 'gb', [flaky], trail);
    const entries = trailLines('hits.jsonl');
    const bad = entries.find((e) => e.query === 'bad');
    const empty = entries.find((e) => e.query === 'empty');
    expect(bad?.error).toBe('HTTP 500 from provider');
    expect(bad?.hits).toEqual([]);
    expect(empty).not.toHaveProperty('error');
  });

  it('counts only the search provider calls that are billed (the web source), and reports calls per source', async () => {
    const web = fakeSource('web', {});
    const store = fakeSource('appstore', {});
    const result = await searchAll([q('one'), q('two'), q('three')], 'gb', [web, store], trail);
    expect(result.searchCalls).toBe(3);
    expect(result.callsBySource).toEqual({ web: 3, appstore: 3 });
  });

  it('does nothing and returns empty results for no sources', async () => {
    const result = await searchAll([q('one')], 'gb', [], trail);
    expect(result).toEqual({ hits: [], unavailable: [], searchCalls: 0, callsBySource: {} });
  });
});
