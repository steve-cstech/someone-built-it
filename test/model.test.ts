import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { SchemaError, requestKey, withSchemaRetry } from '../src/providers/model.js';
import { FakeModelProvider } from './helpers/fakes.js';

const schema = z.object({ n: z.number() });

describe('withSchemaRetry', () => {
  it('returns the parsed value on first success without a second call', async () => {
    let calls = 0;
    const value = await withSchemaRetry(
      async () => {
        calls += 1;
        return { n: 1 };
      },
      schema,
      'x',
    );
    expect(value).toEqual({ n: 1 });
    expect(calls).toBe(1);
  });

  it('returns the second reply when the first fails the schema', async () => {
    const replies: unknown[] = [{ n: 'nope' }, { n: 2 }];
    const value = await withSchemaRetry(async () => replies.shift(), schema, 'x');
    expect(value).toEqual({ n: 2 });
  });

  it('parses a JSON string reply, and counts bad JSON as a schema failure', async () => {
    const replies: unknown[] = ['not json', '{"n": 3}'];
    const value = await withSchemaRetry(async () => replies.shift(), schema, 'x');
    expect(value).toEqual({ n: 3 });
  });

  it('returns the second reply when the first parses but validate rejects it', async () => {
    const replies: unknown[] = [{ n: 1 }, { n: 2 }];
    const value = await withSchemaRetry(
      async () => replies.shift(),
      schema,
      'x',
      (v) => (v.n < 2 ? 'n too small' : undefined),
    );
    expect(value).toEqual({ n: 2 });
  });

  it('throws SchemaError with attempts 2 and the label when both fail', async () => {
    let calls = 0;
    const err = await withSchemaRetry(
      async () => {
        calls += 1;
        return { n: 'bad' };
      },
      schema,
      'classify',
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SchemaError);
    expect((err as SchemaError).attempts).toBe(2);
    expect((err as SchemaError).label).toBe('classify');
    expect(calls).toBe(2);
  });

  it('throws SchemaError when validate rejects both replies', async () => {
    const err = await withSchemaRetry(async () => ({ n: 1 }), schema, 'x', () => 'always bad').catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(SchemaError);
    expect((err as SchemaError).message).toContain('always bad');
  });
});

describe('requestKey', () => {
  it('is label#16 hex chars and depends on system and user', () => {
    const key = requestKey('classify', 'sys', 'usr');
    expect(key).toMatch(/^classify#[0-9a-f]{16}$/);
    expect(requestKey('classify', 'sys', 'usr')).toBe(key);
    expect(requestKey('classify', 'sys', 'usr2')).not.toBe(key);
    expect(requestKey('classify', 'sys2', 'usr')).not.toBe(key);
  });
});

describe('FakeModelProvider', () => {
  it('prefers a requestKey entry over a bare label entry', async () => {
    const fake = new FakeModelProvider(
      new Map<string, unknown[]>([
        ['classify', [{ n: 1 }]],
        [requestKey('classify', 's', 'u'), [{ n: 2 }]],
      ]),
    );
    const out = await fake.complete({ system: 's', user: 'u', schema, label: 'classify' });
    expect(out.value).toEqual({ n: 2 });
    const other = await fake.complete({ system: 's', user: 'other', schema, label: 'classify' });
    expect(other.value).toEqual({ n: 1 });
  });

  it('serves a retry from the next canned reply and reports zero usage', async () => {
    const fake = new FakeModelProvider(new Map([['x', [{ n: 'bad' }, { n: 5 }]]]));
    const out = await fake.complete({ system: 's', user: 'u', schema, label: 'x' });
    expect(out.value).toEqual({ n: 5 });
    expect(out.usage).toEqual({ inputTokens: 0, outputTokens: 0, usd: 0 });
  });

  it('throws when no reply is canned', async () => {
    const fake = new FakeModelProvider(new Map());
    await expect(fake.complete({ system: 's', user: 'u', schema, label: 'x' })).rejects.toThrow(
      /no canned reply/,
    );
  });
});
