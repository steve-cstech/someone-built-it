import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { loadConfig } from '../src/config.js';
import {
  DEFAULT_MODEL,
  PRICES,
  WEB_SEARCH_MAX_CONTINUATIONS,
  WEB_SEARCH_TOOL_TYPE,
  WEB_SEARCH_USD_PER_SEARCH,
  createAnthropicProvider,
} from '../src/providers/anthropic.js';
import { SchemaError, usageOf } from '../src/providers/model.js';

const schema = z.array(z.object({ name: z.string(), url: z.string().url() }));

interface Block {
  type: string;
  [k: string]: unknown;
}

function reply(content: Block[], opts: { stop?: string; input?: number; output?: number; searches?: number } = {}) {
  return {
    content,
    stop_reason: opts.stop ?? 'end_turn',
    usage: {
      input_tokens: opts.input ?? 1000,
      output_tokens: opts.output ?? 500,
      server_tool_use: { web_search_requests: opts.searches ?? 0 },
    },
  };
}

const text = (t: string, citations?: Block[]): Block => ({ type: 'text', text: t, citations: citations ?? null });
const cite = (url: string): Block => ({ type: 'web_search_result_location', url, title: 't', cited_text: 'x', encrypted_index: 'e' });

function setup(replies: unknown[]) {
  const create = vi.fn(() => Promise.resolve(replies.shift()));
  const provider = createAnthropicProvider(loadConfig({ ANTHROPIC_API_KEY: 'test-key-not-real' }), { messages: { create } } as never);
  return { create, provider };
}

const body = (create: ReturnType<typeof vi.fn>, n: number): Record<string, unknown> => (create.mock.calls[n] as unknown as [Record<string, unknown>])[0];

const answer = text('Two tools: Alpha (https://alpha.example/) and Beta (https://beta.example/).', [cite('https://alpha.example/')]);
const converted = (): Block => text(JSON.stringify({ result: [{ name: 'Alpha', url: 'https://alpha.example/' }, { name: 'Beta', url: 'https://beta.example/' }] }));

describe('completeWithWebSearch (Anthropic adapter)', () => {
  it('is offered by the adapter', () => {
    expect(typeof setup([]).provider.completeWithWebSearch).toBe('function');
  });

  it('searches first with the dated server tool, without a structured-output format, then converts the answer', async () => {
    const { create, provider } = setup([reply([answer], { searches: 2 }), reply([converted()])]);
    const out = await provider.completeWithWebSearch!({ system: 'SYS', user: 'USR', schema, label: 'baseline' });
    expect(out.value).toEqual([
      { name: 'Alpha', url: 'https://alpha.example/' },
      { name: 'Beta', url: 'https://beta.example/' },
    ]);
    expect(create).toHaveBeenCalledTimes(2);

    const first = body(create, 0);
    expect(first.model).toBe(DEFAULT_MODEL);
    expect(first.system).toBe('SYS');
    expect(first.messages).toEqual([{ role: 'user', content: 'USR' }]);
    // Structured outputs cannot be combined with citations, and web search citations are always on (docs/providers.md).
    expect(first.output_config).toBeUndefined();
    const tools = first.tools as Record<string, unknown>[];
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({ type: WEB_SEARCH_TOOL_TYPE, name: 'web_search', allowed_callers: ['direct'] });
    expect(WEB_SEARCH_TOOL_TYPE).toBe('web_search_20260318');
    expect(typeof tools[0]?.max_uses).toBe('number');

    const second = body(create, 1);
    expect(second.tools).toBeUndefined();
    const format = (second.output_config as { format: { type: string } }).format;
    expect(format.type).toBe('json_schema');
  });

  it('wraps the schema in an object so a root array is never sent as the output format', async () => {
    const { create, provider } = setup([reply([answer], { searches: 1 }), reply([converted()])]);
    await provider.completeWithWebSearch!({ system: 'SYS', user: 'USR', schema, label: 'baseline' });
    const sent = (body(create, 1).output_config as { format: { schema: { type?: string; properties?: Record<string, unknown> } } }).format.schema;
    expect(sent.type).toBe('object');
    expect(Object.keys(sent.properties ?? {})).toEqual(['result']);
  });

  it('gives the converting call the answer, the request and the cited addresses, and nothing else from the search', async () => {
    const { create, provider } = setup([reply([answer], { searches: 1 }), reply([converted()])]);
    await provider.completeWithWebSearch!({ system: 'LIST THEM', user: 'AN IDEA', schema, label: 'baseline' });
    const second = body(create, 1);
    const user = (second.messages as { content: string }[])[0]?.content ?? '';
    expect(user).toContain('Two tools: Alpha');
    expect(user).toContain('LIST THEM');
    expect(user).toContain('AN IDEA');
    expect(user).toContain('https://alpha.example/');
  });

  it('prices the call from both requests plus the per-search fee, and reports the searches', async () => {
    const { provider } = setup([
      reply([answer], { input: 2_000_000, output: 100_000, searches: 3 }),
      reply([converted()], { input: 1_000_000, output: 50_000 }),
    ]);
    const out = await provider.completeWithWebSearch!({ system: 's', user: 'u', schema, label: 'baseline' });
    expect(out.usage.searches).toBe(3);
    expect(out.usage.inputTokens).toBe(3_000_000);
    expect(out.usage.outputTokens).toBe(150_000);
    const tokens = (3_000_000 * PRICES.inputPerMTok + 150_000 * PRICES.outputPerMTok) / 1_000_000;
    expect(out.usage.usd).toBeCloseTo(tokens + 3 * WEB_SEARCH_USD_PER_SEARCH, 10);
    expect(WEB_SEARCH_USD_PER_SEARCH).toBe(0.01);
  });

  it('continues a paused turn with the paused content, the same tools, and sums every request', async () => {
    const paused = [{ type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'q' } }];
    const { create, provider } = setup([
      reply(paused, { stop: 'pause_turn', input: 100, output: 10, searches: 1 }),
      reply([answer], { input: 200, output: 20, searches: 1 }),
      reply([converted()], { input: 300, output: 30 }),
    ]);
    const out = await provider.completeWithWebSearch!({ system: 's', user: 'u', schema, label: 'baseline' });
    expect(create).toHaveBeenCalledTimes(3);
    const continued = body(create, 1);
    expect(continued.messages).toEqual([
      { role: 'user', content: 'u' },
      { role: 'assistant', content: paused },
    ]);
    expect(continued.tools).toEqual(body(create, 0).tools);
    expect(out.usage.searches).toBe(2);
    expect(out.usage.inputTokens).toBe(600);
  });

  it('stops after the continuation cap, and the error carries what was spent', async () => {
    const paused = (): unknown => reply([{ type: 'server_tool_use', id: 'x', name: 'web_search', input: {} }], { stop: 'pause_turn', input: 100, output: 10, searches: 1 });
    const replies = Array.from({ length: WEB_SEARCH_MAX_CONTINUATIONS + 5 }, paused);
    const { create, provider } = setup(replies);
    const err = await provider.completeWithWebSearch!({ system: 's', user: 'u', schema, label: 'baseline' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/pause_turn/);
    expect(create).toHaveBeenCalledTimes(WEB_SEARCH_MAX_CONTINUATIONS + 1);
    const usage = usageOf(err);
    const n = WEB_SEARCH_MAX_CONTINUATIONS + 1;
    expect(usage?.usd).toBeCloseTo((n * 100 * PRICES.inputPerMTok + n * 10 * PRICES.outputPerMTok) / 1_000_000 + n * WEB_SEARCH_USD_PER_SEARCH, 10);
  });

  it('fails, with the spend recorded, when the search reply has no text (a refusal), and never converts an empty answer', async () => {
    const { create, provider } = setup([reply([], { stop: 'refusal', input: 400, output: 0, searches: 1 })]);
    const err = await provider.completeWithWebSearch!({ system: 's', user: 'u', schema, label: 'baseline' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/refusal/);
    expect(create).toHaveBeenCalledTimes(1);
    expect(usageOf(err)?.usd).toBeCloseTo((400 * PRICES.inputPerMTok) / 1_000_000 + WEB_SEARCH_USD_PER_SEARCH, 10);
  });

  it.each(['refusal', 'max_tokens'])(
    'fails, with the spend recorded, on stop_reason %s even when some text came back, and never converts it',
    async (stop) => {
      const partial = text("I can't help with that. Alpha (https://alpha.example/)");
      const { create, provider } = setup([reply([partial], { stop, input: 400, output: 100, searches: 1 }), reply([text(JSON.stringify({ result: [] }))])]);
      const err = await provider.completeWithWebSearch!({ system: 's', user: 'u', schema, label: 'baseline' }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain(stop);
      expect(create).toHaveBeenCalledTimes(1);
      expect(usageOf(err)?.usd).toBeCloseTo((400 * PRICES.inputPerMTok + 100 * PRICES.outputPerMTok) / 1_000_000 + WEB_SEARCH_USD_PER_SEARCH, 10);
    },
  );

  it('retries the conversion once on a bad reply, billing both', async () => {
    const { create, provider } = setup([
      reply([answer], { searches: 1, input: 100, output: 10 }),
      reply([text('{"result":"nope"}')], { input: 200, output: 20 }),
      reply([converted()], { input: 300, output: 30 }),
    ]);
    const out = await provider.completeWithWebSearch!({ system: 's', user: 'u', schema, label: 'baseline' });
    expect(out.value).toHaveLength(2);
    expect(create).toHaveBeenCalledTimes(3);
    expect(out.usage.inputTokens).toBe(600);
  });

  it('throws SchemaError after the conversion fails twice, with the whole spend on it', async () => {
    const bad = (): unknown => reply([text('{"result":1}')], { input: 200, output: 20 });
    const { provider } = setup([reply([answer], { searches: 1, input: 100, output: 10 }), bad(), bad()]);
    const err = await provider.completeWithWebSearch!({ system: 's', user: 'u', schema, label: 'baseline' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SchemaError);
    expect(usageOf(err)?.usd).toBeCloseTo((500 * PRICES.inputPerMTok + 50 * PRICES.outputPerMTok) / 1_000_000 + WEB_SEARCH_USD_PER_SEARCH, 10);
  });

  it('reads the final text of a continued turn, not the earlier paused one', async () => {
    const { create, provider } = setup([
      reply([text("I'll search now."), { type: 'server_tool_use', id: 's', name: 'web_search', input: {} }], { stop: 'pause_turn', searches: 1 }),
      reply([answer], { searches: 0 }),
      reply([converted()]),
    ]);
    await provider.completeWithWebSearch!({ system: 's', user: 'u', schema, label: 'baseline' });
    const user = ((body(create, 2).messages as { content: string }[])[0]?.content) ?? '';
    expect(user).toContain('Two tools: Alpha');
    expect(user).not.toContain("I'll search now.");
  });

  it('lists the addresses the search results and citations gave, once each', async () => {
    const results: Block = {
      type: 'web_search_tool_result',
      tool_use_id: 's',
      content: [{ type: 'web_search_result', url: 'https://gamma.example/', title: 'g', encrypted_content: 'e', page_age: null }],
    };
    const failed: Block = { type: 'web_search_tool_result', tool_use_id: 't', content: { type: 'web_search_tool_result_error', error_code: 'unavailable' } };
    const dup = text('see also', [cite('https://alpha.example/')]);
    const { create, provider } = setup([reply([results, failed, answer, dup], { searches: 2 }), reply([converted()])]);
    await provider.completeWithWebSearch!({ system: 's', user: 'u', schema, label: 'baseline' });
    const user = ((body(create, 1).messages as { content: string }[])[0]?.content) ?? '';
    expect(user.match(/https:\/\/alpha\.example\//g)?.length).toBeGreaterThanOrEqual(1);
    expect(user).toContain('https://gamma.example/');
    const sourcesBlock = user.slice(user.indexOf('SOURCES'));
    expect(sourcesBlock.match(/https:\/\/alpha\.example\//g)?.length).toBe(1);
  });
});
