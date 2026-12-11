import { requestKey, withSchemaRetry, type CompleteRequest, type ModelProvider, type ModelUsage } from '../../src/providers/model.js';
import type { SearchOptions, SearchProvider } from '../../src/providers/search.js';
import type { SearchHit } from '../../src/types.js';

/**
 * Test double. Canned replies are looked up by requestKey first, then by bare label, so
 * hand-written tests key by label and recorded fixtures key by request. Each key serves its
 * replies in order (an array so the retry can be exercised).
 */
export class FakeModelProvider implements ModelProvider {
  readonly name = 'fake';
  readonly model = 'fake-model';
  private readonly next = new Map<string, number>();

  constructor(private readonly replies: Map<string, unknown[]>) {}

  async complete<T>(req: CompleteRequest<T>): Promise<{ value: T; usage: ModelUsage }> {
    const key = requestKey(req.label, req.system, req.user);
    const slot = this.replies.has(key) ? key : req.label;
    const queue = this.replies.get(slot);
    if (!queue) throw new Error(`FakeModelProvider: no canned reply for ${key} or "${req.label}"`);
    const value = await withSchemaRetry(
      async () => {
        const i = this.next.get(slot) ?? 0;
        if (i >= queue.length) throw new Error(`FakeModelProvider: no canned reply left for "${slot}"`);
        this.next.set(slot, i + 1);
        return queue[i];
      },
      req.schema,
      req.label,
      req.validate,
    );
    return { value, usage: { inputTokens: 0, outputTokens: 0, usd: 0 } };
  }
}

/** Test double: replies come from a Map keyed by query text. An unknown query has no hits. */
export class FakeSearchProvider implements SearchProvider {
  readonly name = 'fake';
  readonly usdPerCall = 0;

  constructor(private readonly replies: Map<string, SearchHit[]>) {}

  async search(q: string, opts: SearchOptions): Promise<SearchHit[]> {
    return (this.replies.get(q) ?? []).slice(0, opts.count);
  }
}
