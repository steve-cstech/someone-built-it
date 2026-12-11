import { describe, expect, it } from 'vitest';
import { SchemaError } from '../src/providers/model.js';
import { FakeModelProvider } from './helpers/fakes.js';
import { broadenQueries, writeQueries } from '../src/pipeline/queries.js';
import type { Idea, Query, QueryAngle } from '../src/types.js';

const idea: Idea = {
  raw: 'An app that tells church bell ringers which practice night their tower is free',
  job: 'show free bell tower practice nights',
  audience: 'church bell ringers',
  where: 'unspecified',
  platform: 'app',
};

const ANGLES: QueryAngle[] = ['job', 'audience', 'alternative-to', 'app-for', 'country'];

function reply(n: number, angles: QueryAngle[] = ANGLES) {
  return {
    queries: Array.from({ length: n }, (_, i) => ({
      text: `tower practice query ${i + 1}`,
      angle: angles[i % angles.length]!,
    })),
  };
}

function fake(label: string, ...replies: unknown[]) {
  return new FakeModelProvider(new Map([[label, replies]]));
}

describe('writeQueries', () => {
  it('adds the user wording to a reply of 5, giving 6', async () => {
    const out = await writeQueries(idea, 'gb', fake('queries', reply(5)));
    expect(out).toHaveLength(6);
    expect(out.filter((q) => q.angle === 'user-wording')).toEqual([{ text: idea.raw, angle: 'user-wording' }]);
  });

  it('truncates a reply of 14 to 12 and still includes the user wording', async () => {
    const out = await writeQueries(idea, 'gb', fake('queries', reply(14)));
    expect(out).toHaveLength(12);
    expect(out.some((q) => q.angle === 'user-wording' && q.text === idea.raw)).toBe(true);
  });

  it('keeps every spec angle the reply covers', async () => {
    const out = await writeQueries(idea, 'gb', fake('queries', reply(8)));
    const angles = new Set(out.map((q) => q.angle));
    for (const a of ANGLES) expect(angles.has(a)).toBe(true);
    expect(angles.has('user-wording')).toBe(true);
  });

  it('retries once on a reply of 4 (5 with the user wording) and then throws SchemaError', async () => {
    const model = fake('queries', reply(4), reply(4));
    await expect(writeQueries(idea, 'gb', model)).rejects.toBeInstanceOf(SchemaError);
  });

  it('uses the second reply when the first is too short', async () => {
    const out = await writeQueries(idea, 'gb', fake('queries', reply(4), reply(7)));
    expect(out).toHaveLength(8);
  });

  it('does not count a repeat of the user wording twice', async () => {
    const r = reply(5);
    r.queries.push({ text: `  ${idea.raw.toUpperCase()}  `, angle: 'job' });
    const out = await writeQueries(idea, 'gb', fake('queries', r));
    expect(out).toHaveLength(6);
    expect(out.filter((q) => q.text.toLowerCase().trim() === idea.raw.toLowerCase())).toHaveLength(1);
    expect(out.filter((q) => q.angle === 'user-wording')).toHaveLength(1);
  });

  it('fails the minimum when the only extra query repeats the user wording', async () => {
    const r = reply(4);
    r.queries.push({ text: idea.raw, angle: 'job' });
    await expect(writeQueries(idea, 'gb', fake('queries', r, r))).rejects.toBeInstanceOf(SchemaError);
  });

  it('removes duplicate model queries that differ only by case, spacing or punctuation', async () => {
    const r = { queries: [...reply(6).queries, { text: 'Tower  practice QUERY 1!', angle: 'job' as const }] };
    const out = await writeQueries(idea, 'gb', fake('queries', r));
    expect(out).toHaveLength(7);
  });

  it('keeps distinct non-Latin queries that differ only by a combining vowel sign', async () => {
    const r = {
      queries: [
        ...reply(4).queries,
        { text: '\u0916\u0947\u0924\u0940 \u0910\u092a', angle: 'country' as const },
        { text: '\u0916\u093e\u0924\u0940 \u0910\u092a', angle: 'country' as const },
      ],
    };
    const out = await writeQueries(idea, 'in', fake('queries', r));
    expect(out).toHaveLength(7);
  });

  it('treats composed and decomposed forms of the same text as one query', async () => {
    const r = {
      queries: [
        ...reply(5).queries,
        { text: 'caf\u00e9 rota', angle: 'job' as const },
        { text: 'cafe\u0301 rota', angle: 'job' as const },
      ],
    };
    const out = await writeQueries(idea, 'gb', fake('queries', r));
    expect(out).toHaveLength(7);
  });

  it('rejects an angle the model may not use (user-wording and broadened are added by code)', async () => {
    const r = reply(8);
    r.queries[0]!.angle = 'user-wording';
    await expect(writeQueries(idea, 'gb', fake('queries', r, r))).rejects.toBeInstanceOf(SchemaError);
  });

  it('puts the idea fields and the country in the prompt', async () => {
    const seen: { system: string; user: string }[] = [];
    const model = {
      name: 'spy',
      model: 'spy',
      async complete<T>(req: { system: string; user: string }) {
        seen.push({ system: req.system, user: req.user });
        return { value: reply(7) as T, usage: { inputTokens: 0, outputTokens: 0, usd: 0 } };
      },
    };
    await writeQueries(idea, 'gb', model);
    expect(seen[0]!.user).toContain(idea.raw);
    expect(seen[0]!.user).toContain('church bell ringers');
    expect(seen[0]!.user.toLowerCase()).toContain('gb');
    for (const a of ANGLES) expect(seen[0]!.system).toContain(a);
  });
});

describe('broadenQueries', () => {
  const short = (n: number) => ({ queries: Array.from({ length: n }, (_, i) => `ringing rota ${i + 1}`) });

  it('returns 3 queries tagged broadened', async () => {
    const out: Query[] = await broadenQueries(idea, fake('broaden-queries', short(3)));
    expect(out).toHaveLength(3);
    expect(out.every((q) => q.angle === 'broadened')).toBe(true);
  });

  it('truncates a reply of 6 to 4', async () => {
    const out = await broadenQueries(idea, fake('broaden-queries', short(6)));
    expect(out).toHaveLength(4);
  });

  it('retries a reply of 1 once, then throws SchemaError', async () => {
    await expect(broadenQueries(idea, fake('broaden-queries', short(1), short(1)))).rejects.toBeInstanceOf(SchemaError);
  });

  it('removes duplicates before counting', async () => {
    const dup = { queries: ['ringing rota', 'Ringing Rota!', 'ringing  rota'] };
    await expect(broadenQueries(idea, fake('broaden-queries', dup, dup))).rejects.toBeInstanceOf(SchemaError);
  });
});
