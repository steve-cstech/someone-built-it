import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { copyRunForReplay } from '../src/record.js';
import { TrailWriter } from '../src/trail/writer.js';
import type { OpenedPage, SearchHit } from '../src/types.js';
import { urlHash } from '../src/sources/cache.js';

const hit = (source: SearchHit['source'], query: string, url: string): SearchHit => ({ title: url, url, snippet: 's', source, query });
const page = (url: string): OpenedPage => ({
  url,
  finalUrl: url,
  status: 200,
  title: 'T',
  text: 'some page text',
  links: ['https://x.example/'],
  fetchedAt: '2026-12-11T10:00:00.000Z',
  fromCache: false,
  empty: false,
});

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sbi-record-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('copyRunForReplay', () => {
  it('turns a trail into hits.json by source and query, and copies the pages', () => {
    const trail = new TrailWriter(join(root, 'runs'), 'run1', ['sk-secret-1']);
    trail.hits('web', 'q one', [hit('web', 'q one', 'https://a.example/')]);
    trail.hits('web', 'q two', []);
    trail.hits('appstore', 'q one', [hit('appstore', 'q one', 'https://apps.apple.com/gb/app/a/id1')]);
    trail.hits('web', 'q three', [], 'web: 429 slow down');
    trail.page(page('https://a.example/'));
    trail.page(page('https://b.example/pricing'));

    const out = join(root, 'rec');
    const copied = copyRunForReplay(trail.dir, out);

    const hits = JSON.parse(readFileSync(join(out, 'hits.json'), 'utf8')) as Record<string, Record<string, SearchHit[]>>;
    expect(Object.keys(hits).sort()).toEqual(['appstore', 'web']);
    expect(Object.keys(hits.web ?? {})).toEqual(['q one', 'q two', 'q three']);
    expect(hits.web?.['q one']?.[0]?.url).toBe('https://a.example/');
    expect(hits.web?.['q two']).toEqual([]);
    expect(hits.appstore?.['q one']?.[0]?.appStoreId).toBeUndefined();

    expect(readdirSync(join(out, 'pages')).sort()).toEqual(
      [`${urlHash('https://a.example/')}.json`, `${urlHash('https://b.example/pricing')}.json`].sort(),
    );
    const saved = JSON.parse(readFileSync(join(out, 'pages', `${urlHash('https://a.example/')}.json`), 'utf8')) as OpenedPage;
    expect(saved.text).toBe('some page text');
    expect(copied).toEqual({ queries: 4, pages: 2 });
  });

  it('copies what the trail already redacted, so a key never reaches a fixture', () => {
    const trail = new TrailWriter(join(root, 'runs'), 'run1', ['sk-secret-1']);
    trail.hits('web', 'q sk-secret-1', []);
    trail.page({ ...page('https://a.example/'), text: 'echoes sk-secret-1 back' });
    const out = join(root, 'rec');
    copyRunForReplay(trail.dir, out);
    for (const f of [join(out, 'hits.json'), join(out, 'pages', `${urlHash('https://a.example/')}.json`)]) {
      expect(readFileSync(f, 'utf8')).not.toContain('sk-secret-1');
    }
  });

  it('works on a trail with no pages and no hits', () => {
    const runDir = join(root, 'empty-run');
    mkdirSync(runDir, { recursive: true });
    const out = join(root, 'rec');
    expect(copyRunForReplay(runDir, out)).toEqual({ queries: 0, pages: 0 });
    expect(JSON.parse(readFileSync(join(out, 'hits.json'), 'utf8'))).toEqual({});
    expect(readdirSync(join(out, 'pages'))).toEqual([]);
  });
});
