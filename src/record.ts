import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SearchHit, SourceId } from './types.js';

interface HitsLine {
  source: SourceId;
  query: string;
  hits: SearchHit[];
}

/**
 * Turns a run's trail into replay data for `dir`: `hits.json` (`{ [source]: { [query]: SearchHit[] } }`,
 * which a fake search provider can serve) and `pages/` (the page files as the trail wrote them).
 * The trail has already redacted every configured key, so a recording never holds one.
 */
export function copyRunForReplay(runDir: string, dir: string): { queries: number; pages: number } {
  const hits: Record<string, Record<string, SearchHit[]>> = {};
  const hitsFile = join(runDir, 'hits.jsonl');
  if (existsSync(hitsFile)) {
    for (const line of readFileSync(hitsFile, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line) as HitsLine;
      (hits[entry.source] ??= {})[entry.query] = entry.hits;
    }
  }

  mkdirSync(join(dir, 'pages'), { recursive: true });
  writeFileSync(join(dir, 'hits.json'), `${JSON.stringify(hits, null, 2)}\n`);

  const pagesDir = join(runDir, 'pages');
  const pages = existsSync(pagesDir) ? readdirSync(pagesDir).filter((f) => f.endsWith('.json')) : [];
  for (const f of pages) copyFileSync(join(pagesDir, f), join(dir, 'pages', f));

  return { queries: Object.values(hits).reduce((n, perQuery) => n + Object.keys(perQuery).length, 0), pages: pages.length };
}
