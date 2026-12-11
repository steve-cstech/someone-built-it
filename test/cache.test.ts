import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PageCache } from '../src/sources/cache.js';
import type { OpenedPage } from '../src/types.js';

function page(overrides: Partial<OpenedPage> = {}): OpenedPage {
  return {
    url: 'https://www.example.com/pricing/?utm_source=x',
    finalUrl: 'https://www.example.com/pricing',
    status: 200,
    title: 'Pricing',
    text: 'Plans from five pounds a month.',
    links: ['https://www.example.com/signup'],
    fetchedAt: '2026-12-11T10:00:00.000Z',
    fromCache: false,
    empty: false,
    ...overrides,
  };
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sbi-cache-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('PageCache', () => {
  it('returns a stored page with fromCache true', () => {
    const cache = new PageCache(dir);
    cache.put(page());
    const got = cache.get('https://www.example.com/pricing/?utm_source=x');
    expect(got).toEqual(page({ fromCache: true }));
  });

  it('keys by normalised address, so www, slash, utm and http variants share one entry', () => {
    const cache = new PageCache(dir);
    cache.put(page());
    expect(cache.get('http://example.com/pricing')?.title).toBe('Pricing');
    expect(readdirSync(dir)).toHaveLength(1);
  });

  it('is a miss for an address never stored', () => {
    expect(new PageCache(dir).get('https://other.example/')).toBeUndefined();
  });

  it('treats a file older than the TTL as a miss', () => {
    const cache = new PageCache(dir, 1000);
    cache.put(page());
    const [file] = readdirSync(dir);
    const old = new Date(Date.now() - 5000);
    utimesSync(join(dir, file!), old, old);
    expect(cache.get(page().url)).toBeUndefined();
  });

  it('keeps a file younger than the TTL', () => {
    const cache = new PageCache(dir, 60_000);
    cache.put(page());
    const [file] = readdirSync(dir);
    const recent = new Date(Date.now() - 5000);
    utimesSync(join(dir, file!), recent, recent);
    expect(cache.get(page().url)).toBeDefined();
  });

  it('defaults the TTL to 24 hours', () => {
    const cache = new PageCache(dir);
    cache.put(page());
    const [file] = readdirSync(dir);
    const twentyThreeHours = new Date(Date.now() - 23 * 3600 * 1000);
    utimesSync(join(dir, file!), twentyThreeHours, twentyThreeHours);
    expect(cache.get(page().url)).toBeDefined();
    const twentyFiveHours = new Date(Date.now() - 25 * 3600 * 1000);
    utimesSync(join(dir, file!), twentyFiveHours, twentyFiveHours);
    expect(cache.get(page().url)).toBeUndefined();
  });

  it('treats a file with invalid JSON as a miss', () => {
    const cache = new PageCache(dir);
    cache.put(page());
    const [file] = readdirSync(dir);
    writeFileSync(join(dir, file!), '{"url": "https://www.exam');
    expect(cache.get(page().url)).toBeUndefined();
  });

  it('treats valid JSON of the wrong shape as a miss', () => {
    const cache = new PageCache(dir);
    cache.put(page());
    const [file] = readdirSync(dir);
    writeFileSync(join(dir, file!), JSON.stringify({ url: 'https://www.example.com/pricing', text: 5 }));
    expect(cache.get(page().url)).toBeUndefined();
  });

  it('creates the cache directory on first put', () => {
    const nested = join(dir, 'a', 'b');
    const cache = new PageCache(nested);
    cache.put(page());
    expect(cache.get(page().url)?.title).toBe('Pricing');
  });
});
