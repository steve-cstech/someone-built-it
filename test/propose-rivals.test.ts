import { describe, expect, it } from 'vitest';
import type { DraftCase } from '../benchmark/cases.js';
import { proposeRivals, PROPOSE_LABEL } from '../benchmark/propose-rivals.js';
import { FakeModelProvider } from '../src/providers/model.js';

function draft(evidence: string[]): DraftCase {
  return {
    id: 'L7-2',
    idea: 'Retirement planning with built-in UK tax and pension rules',
    audience: 'UK do-it-yourself investors',
    country: 'gb',
    known_rivals: [],
    evidence,
  };
}

function modelReplying(rivals: unknown[]): FakeModelProvider {
  return new FakeModelProvider(new Map([[PROPOSE_LABEL, [{ rivals }]]]));
}

describe('proposeRivals', () => {
  it('keeps the product and drops the Reddit thread', async () => {
    const d = draft([
      'https://www.reddit.com/r/UKPersonalFinance/comments/abc',
      'https://projectionlab.com/pricing',
    ]);
    const model = modelReplying([
      { name: 'r/UKPersonalFinance thread', url: 'https://www.reddit.com/r/UKPersonalFinance/comments/abc', isProduct: false, why: 'a forum thread' },
      { name: 'ProjectionLab', url: 'https://projectionlab.com/pricing', isProduct: true, why: 'a pricing page for a planner' },
    ]);
    const { rivals, rejected } = await proposeRivals(d, model);
    expect(rivals).toEqual([
      { name: 'ProjectionLab', url: 'https://projectionlab.com/pricing', source: 'spreadsheet' },
    ]);
    expect(rejected).toEqual([]);
  });

  it('sets appStoreId from the url, never from the model', async () => {
    const url = 'https://apps.apple.com/gb/app/x/id123456';
    const model = modelReplying([
      { name: 'X', url, isProduct: true, why: 'an app', appStoreId: '999' },
    ]);
    const { rivals } = await proposeRivals(draft([url]), model);
    expect(rivals).toHaveLength(1);
    expect(rivals[0].appStoreId).toBe('123456');
  });

  it('rejects a proposed url that is not in the evidence', async () => {
    const model = modelReplying([
      { name: 'Invented', url: 'https://invented.example/app', isProduct: true, why: 'made up' },
    ]);
    const { rivals, rejected } = await proposeRivals(draft(['https://projectionlab.com/pricing']), model);
    expect(rivals).toEqual([]);
    expect(rejected).toEqual([
      { name: 'Invented', url: 'https://invented.example/app', reason: 'url not in the row evidence' },
    ]);
  });

  it('matches evidence after normalising (www, trailing slash, utm, http)', async () => {
    const model = modelReplying([
      { name: 'ProjectionLab', url: 'http://www.projectionlab.com/pricing/?utm_source=x', isProduct: true, why: 'planner' },
    ]);
    const { rivals, rejected } = await proposeRivals(draft(['https://projectionlab.com/pricing']), model);
    expect(rejected).toEqual([]);
    expect(rivals).toEqual([
      { name: 'ProjectionLab', url: 'https://projectionlab.com/pricing', source: 'spreadsheet' },
    ]);
  });

  it('rejects a product with no url, since it cannot be checked against the evidence', async () => {
    const model = modelReplying([{ name: 'NoLink', isProduct: true, why: 'unsure' }]);
    const { rivals, rejected } = await proposeRivals(draft(['https://projectionlab.com/pricing']), model);
    expect(rivals).toEqual([]);
    expect(rejected).toEqual([{ name: 'NoLink', url: '', reason: 'url not in the row evidence' }]);
  });

  it('makes no model call and returns nothing for a row with no evidence links', async () => {
    const model = new FakeModelProvider(new Map());
    const result = await proposeRivals(draft([]), model);
    expect(result).toEqual({ rivals: [], rejected: [] });
  });

  it('keeps one rival when the model proposes the same product twice', async () => {
    const model = modelReplying([
      { name: 'ProjectionLab', url: 'https://projectionlab.com/pricing', isProduct: true, why: 'a' },
      { name: 'ProjectionLab', url: 'https://projectionlab.com/', isProduct: true, why: 'b' },
    ]);
    const { rivals } = await proposeRivals(draft(['https://projectionlab.com/pricing', 'https://projectionlab.com/']), model);
    expect(rivals).toHaveLength(1);
  });

  it('puts the idea, audience and evidence links in the prompt and says forums are not rivals', async () => {
    let seen = { system: '', user: '' };
    const model = {
      name: 'spy',
      model: 'spy',
      async complete<T>(req: { system: string; user: string }) {
        seen = req;
        return { value: { rivals: [] } as T, usage: { inputTokens: 0, outputTokens: 0, usd: 0 } };
      },
    };
    await proposeRivals(draft(['https://projectionlab.com/pricing']), model);
    expect(seen.system).toMatch(/forum threads, review pages and news articles are sources, not rivals/i);
    expect(seen.user).toContain('Retirement planning');
    expect(seen.user).toContain('UK do-it-yourself investors');
    expect(seen.user).toContain('https://projectionlab.com/pricing');
  });
});
