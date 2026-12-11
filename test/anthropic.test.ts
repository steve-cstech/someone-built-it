import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { loadConfig } from '../src/config.js';
import { DEFAULT_MODEL, PRICES, createAnthropicProvider } from '../src/providers/anthropic.js';
import { SchemaError, usageOf } from '../src/providers/model.js';

const schema = z.object({ answer: z.string() });

function reply(text: string, inputTokens = 1000, outputTokens = 500) {
  return {
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
  };
}

function setup(replies: unknown[]) {
  const create = vi.fn(async () => replies.shift());
  const client = { messages: { create } };
  const cfg = loadConfig({ ANTHROPIC_API_KEY: 'test-key-not-real' });
  // The mock stands in for the SDK client; no network call is made.
  const provider = createAnthropicProvider(cfg, client as never);
  return { create, provider };
}

describe('createAnthropicProvider', () => {
  it('identifies itself and the default model', () => {
    const { provider } = setup([]);
    expect(provider.name).toBe('anthropic');
    expect(provider.model).toBe(DEFAULT_MODEL);
  });

  it('sends system and user, asks for a JSON schema, and maps the reply through the schema', async () => {
    const { create, provider } = setup([reply('{"answer":"yes"}')]);
    const out = await provider.complete({ system: 'SYS', user: 'USR', schema, label: 't' });
    expect(out.value).toEqual({ answer: 'yes' });
    expect(create).toHaveBeenCalledTimes(1);
    const args = create.mock.calls[0] as unknown as [Record<string, unknown>];
    const body = args[0];
    expect(body.model).toBe(DEFAULT_MODEL);
    expect(body.system).toBe('SYS');
    expect(body.messages).toEqual([{ role: 'user', content: 'USR' }]);
    const format = (body.output_config as { format: { type: string; schema: unknown } }).format;
    expect(format.type).toBe('json_schema');
    expect(format.schema).toBeTruthy();
  });

  it('computes usd from the token counts and PRICES', async () => {
    const { provider } = setup([reply('{"answer":"a"}', 20_000, 10_000)]);
    const out = await provider.complete({ system: 's', user: 'u', schema, label: 't' });
    expect(out.usage.inputTokens).toBe(20_000);
    expect(out.usage.outputTokens).toBe(10_000);
    expect(out.usage.usd).toBeCloseTo((20_000 * PRICES.inputPerMTok + 10_000 * PRICES.outputPerMTok) / 1_000_000, 10);
  });

  it('retries once on a bad reply and sums usage over both calls', async () => {
    const { create, provider } = setup([reply('{"wrong":1}', 100, 10), reply('{"answer":"ok"}', 200, 20)]);
    const out = await provider.complete({ system: 's', user: 'u', schema, label: 't' });
    expect(out.value).toEqual({ answer: 'ok' });
    expect(create).toHaveBeenCalledTimes(2);
    expect(out.usage.inputTokens).toBe(300);
    expect(out.usage.outputTokens).toBe(30);
  });

  it('applies validate and throws SchemaError after the retry fails', async () => {
    const { provider } = setup([reply('{"answer":"x"}'), reply('{"answer":"x"}')]);
    const err = await provider
      .complete({ system: 's', user: 'u', schema, label: 'lbl', validate: () => 'not on the page' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SchemaError);
    expect((err as SchemaError).attempts).toBe(2);
    expect((err as SchemaError).label).toBe('lbl');
  });

  it('puts what the failed attempts cost on the SchemaError, so the caller can still count it', async () => {
    const { provider } = setup([reply('{"wrong":1}', 10_000, 1_000), reply('{"wrong":2}', 10_000, 1_000)]);
    const err = await provider.complete({ system: 's', user: 'u', schema, label: 't' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SchemaError);
    expect(usageOf(err)).toEqual({
      inputTokens: 20_000,
      outputTokens: 2_000,
      usd: (20_000 * PRICES.inputPerMTok + 2_000 * PRICES.outputPerMTok) / 1_000_000,
    });
  });

  it('puts the cost of the first call on a network error thrown by the second', async () => {
    const boom = new Error('socket hang up');
    const replies: unknown[] = [reply('{"wrong":1}', 10_000, 0), boom];
    const create = vi.fn(async () => {
      const next = replies.shift();
      if (next instanceof Error) throw next;
      return next;
    });
    const provider = createAnthropicProvider(loadConfig({ ANTHROPIC_API_KEY: 'test-key-not-real' }), { messages: { create } } as never);
    const err = await provider.complete({ system: 's', user: 'u', schema, label: 't' }).catch((e: unknown) => e);
    expect(err).toBe(boom);
    expect(usageOf(err)?.usd).toBeCloseTo((10_000 * PRICES.inputPerMTok) / 1_000_000, 10);
  });

  it('treats a reply with no text (a refusal) as a schema failure', async () => {
    const empty = { content: [], stop_reason: 'refusal', usage: { input_tokens: 5, output_tokens: 0 } };
    const { provider } = setup([empty, empty]);
    await expect(provider.complete({ system: 's', user: 'u', schema, label: 't' })).rejects.toBeInstanceOf(
      SchemaError,
    );
  });

  it('refuses to build a provider with no key', () => {
    expect(() => createAnthropicProvider(loadConfig({}))).toThrow(/ANTHROPIC_API_KEY/);
  });
});
