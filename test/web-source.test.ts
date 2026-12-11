import { describe, expect, it } from 'vitest';
import { FakeSearchProvider, SearchProviderError, type SearchProvider } from '../src/providers/search.js';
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
    expect(result).toEqual({ hits: [] });
  });

  it('a query the fake has no entry for yields no hits, not an error', async () => {
    const result = await createWebSource(new FakeSearchProvider(new Map())).search([q('unknown')], 'gb');
    expect(result.hits).toEqual([]);
    expect(result.unavailable).toBeUndefined();
  });

  // Review Focus 1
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

  it('stops after a failure that cannot be retried (quota or bad key) instead of spending more calls', async () => {
    const provider = new ThrowingProvider(new SearchProviderError('429 Too Many Requests (monthly quota used)', 429, false));
    const result = await createWebSource(provider).search([q('a'), q('b'), q('c')], 'gb');
    expect(provider.calls).toBe(1);
    expect(result.unavailable).toMatch(/^web: 429 /);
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
