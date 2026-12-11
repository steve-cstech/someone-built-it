import { describe, expect, it } from 'vitest';
import { SearchProviderError, type SearchProvider } from '../src/providers/search.js';
import { FakeSearchProvider } from './helpers/fakes.js';
import { createWebSource } from '../src/sources/web.js';
import type { Query, SearchHit } from '../src/types.js';

function hit(url: string, query: string, title = url): SearchHit {
  return { title, url, snippet: '', source: 'web', query };
}

const q = (text: string): Query => ({ text, angle: 'job' });

class ThrowingProvider implements SearchProvider {
  readonly name = 'throwing';
  readonly usdPerCall = 0;
  calls = 0;
  constructor(private readonly error: Error) {}
  async search(): Promise<SearchHit[]> {
    this.calls += 1;
    throw this.error;
  }
}

describe('createWebSource', () => {
  it('is the main source with id web', () => {
    const source = createWebSource(new FakeSearchProvider(new Map()));
    expect(source.id).toBe('web');
    expect(source.main).toBe(true);
  });

  it('returns the union of hits for two queries with duplicate urls removed', async () => {
    const provider = new FakeSearchProvider(
      new Map([
        ['alpha', [hit('https://a.example/', 'alpha'), hit('https://b.example/', 'alpha')]],
        ['beta', [hit('https://b.example/', 'beta'), hit('https://c.example/', 'beta')]],
      ]),
    );
    const result = await createWebSource(provider).search([q('alpha'), q('beta')], 'gb');
    expect(result.unavailable).toBeUndefined();
    expect(result.hits.map((h) => h.url)).toEqual(['https://a.example/', 'https://b.example/', 'https://c.example/']);
    // The first query that found a page keeps the credit for it.
    expect(result.hits.find((h) => h.url === 'https://b.example/')?.query).toBe('alpha');
  });

  it('passes the country and a result count to the provider', async () => {
    const seen: Array<{ q: string; country: string; count: number }> = [];
    const provider: SearchProvider = {
      name: 'spy',
      usdPerCall: 0,
      async search(text, opts) {
        seen.push({ q: text, ...opts });
        return [];
      },
    };
    await createWebSource(provider).search([q('one')], 'gb');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ q: 'one', country: 'gb' });
    expect(seen[0]!.count).toBeGreaterThan(0);
  });

  it('returns no hits and no unavailable for an empty query list', async () => {
    const result = await createWebSource(new FakeSearchProvider(new Map())).search([], 'gb');
    expect(result).toEqual({ hits: [], calls: 0, perQuery: [] });
  });

  it('a query the fake has no entry for yields no hits, not an error', async () => {
    const result = await createWebSource(new FakeSearchProvider(new Map())).search([q('unknown')], 'gb');
    expect(result.hits).toEqual([]);
    expect(result.unavailable).toBeUndefined();
  });

  it('a provider that throws 429 on every call returns unavailable and no hits, without throwing', async () => {
    const provider = new ThrowingProvider(new SearchProviderError('429 Too Many Requests', 429, true));
    const result = await createWebSource(provider).search([q('a'), q('b'), q('c')], 'gb');
    expect(result.hits).toEqual([]);
    expect(result.unavailable).toMatch(/^web: 429 /);
  });

  it('a provider that throws a 5xx or a non-provider error is also reported as unavailable', async () => {
    const five = await createWebSource(new ThrowingProvider(new SearchProviderError('503 Service Unavailable', 503, true))).search([q('a')], 'gb');
    expect(five.unavailable).toMatch(/^web: 503 /);
    const odd = await createWebSource(new ThrowingProvider(new Error('boom'))).search([q('a')], 'gb');
    expect(odd.hits).toEqual([]);
    expect(odd.unavailable).toBe('web: boom');
  });

  it('stops after a fatal failure (quota or bad key) instead of spending more calls', async () => {
    const provider = new ThrowingProvider(new SearchProviderError('429 Too Many Requests (monthly quota used)', 429, false, true));
    const result = await createWebSource(provider).search([q('a'), q('b'), q('c')], 'gb');
    expect(provider.calls).toBe(1);
    expect(result.calls).toBe(1);
    expect(result.unavailable).toMatch(/^web: 429 /);
  });

  it('keeps going after a 422 for one query: later queries still run and their hits are kept', async () => {
    const seenQueries: string[] = [];
    const provider: SearchProvider = {
      name: 'picky',
      usdPerCall: 0,
      async search(text) {
        seenQueries.push(text);
        if (text === 'too long') throw new SearchProviderError('422 Unprocessable Entity from Brave Search', 422, false);
        return [hit(`https://${text}.example/`, text)];
      },
    };
    const result = await createWebSource(provider).search([q('too long'), q('b'), q('c')], 'gb');
    expect(seenQueries).toEqual(['too long', 'b', 'c']);
    expect(result.hits.map((h) => h.url)).toEqual(['https://b.example/', 'https://c.example/']);
    expect(result.unavailable).toMatch(/^web: 1 of 3 searches failed \(422 /);
  });

  it('stops after three failures in a row so a provider that is down is not waited on for every query', async () => {
    const provider = new ThrowingProvider(new SearchProviderError('0 timed out calling Brave Search', 0, true));
    const result = await createWebSource(provider).search([q('a'), q('b'), q('c'), q('d'), q('e')], 'gb');
    expect(provider.calls).toBe(3);
    expect(result.calls).toBe(3);
    expect(result.unavailable).toMatch(/^web: 0 timed out/);
  });

  it('reports the number of provider calls and one entry per query run, including empty and duplicate-only ones', async () => {
    const provider = new FakeSearchProvider(
      new Map([
        ['alpha', [hit('https://a.example/', 'alpha')]],
        ['beta', [hit('https://a.example/', 'beta')]],
      ]),
    );
    const result = await createWebSource(provider).search([q('alpha'), q('beta'), q('gamma')], 'gb');
    expect(result.calls).toBe(3);
    expect(result.perQuery.map((p) => [p.query, p.hits.length])).toEqual([['alpha', 1], ['beta', 1], ['gamma', 0]]);
    expect(result.hits).toHaveLength(1);
  });

  it('keeps the hits it got when only some queries fail, and says so as unavailable', async () => {
    let n = 0;
    const provider: SearchProvider = {
      name: 'flaky',
      usdPerCall: 0,
      async search(text) {
        n += 1;
        if (n === 2) throw new SearchProviderError('429 Too Many Requests', 429, true);
        return [hit(`https://${text}.example/`, text)];
      },
    };
    const result = await createWebSource(provider).search([q('a'), q('b'), q('c')], 'gb');
    expect(result.hits.map((h) => h.url)).toEqual(['https://a.example/', 'https://c.example/']);
    expect(result.unavailable).toMatch(/^web: 1 of 3 searches failed \(429 /);
  });
});
