import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { BenchUsageError, parseBenchArgs } from '../benchmark/run.js';
import { runCli } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { runPipeline } from '../src/pipeline/run.js';
import {
  DEFAULT_MODEL,
  KNOWN_MODELS,
  MODEL_PRICES,
  checkModel,
  createAnthropicProvider,
  usdFor,
} from '../src/providers/anthropic.js';

// runPipeline is replaced by a spy that fails, so the CLI tests search and fetch nothing.
vi.mock('../src/pipeline/run.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/pipeline/run.js')>()),
  runPipeline: vi.fn(),
}));
const noticeSpy = vi.hoisted(() => vi.fn());
vi.mock('../src/privacy.js', () => ({ showPrivacyNoticeOnce: noticeSpy }));

const HAIKU = 'claude-haiku-5-5';
const schema = z.object({ answer: z.string() });
const reply = (inputTokens: number, outputTokens: number) => ({
  content: [{ type: 'text', text: '{"answer":"a"}' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: inputTokens, output_tokens: outputTokens },
});

describe('model prices', () => {
  it('lists Haiku 5.5 (the default), Opus 5.5 and Sonnet 5.5 with the dated prices in docs/providers.md', () => {
    expect(DEFAULT_MODEL).toBe('claude-haiku-5-5');
    expect(KNOWN_MODELS).toEqual(expect.arrayContaining(['claude-opus-5-5', 'claude-sonnet-5-5', HAIKU]));
    expect(MODEL_PRICES['claude-opus-5-5']).toMatchObject({ inputPerMTok: 4, outputPerMTok: 20 });
    expect(MODEL_PRICES['claude-sonnet-5-5']).toMatchObject({ inputPerMTok: 2, outputPerMTok: 10 });
    expect(MODEL_PRICES[HAIKU]).toMatchObject({ inputPerMTok: 0.1, outputPerMTok: 0.5 });
  });

  it('prices one Haiku request at the base rate up to 100K prompt tokens', () => {
    expect(usdFor(100_000, 1_000_000, HAIKU)).toBeCloseTo(0.01 + 0.5, 10);
  });

  it('prices a Haiku request whose prompt is over 100K tokens at the higher rate, input and output', () => {
    expect(usdFor(200_000, 1_000_000, HAIKU)).toBeCloseTo(0.1 + 2.5, 10);
  });

  it('prices Opus with no prompt-length tier, and defaults to Haiku', () => {
    expect(usdFor(2_000_000, 1_000_000, 'claude-opus-5-5')).toBeCloseTo(8 + 20, 10);
    // The default is Haiku, so a 2M-token prompt is billed at its over-100K rates: 2 x 0.50 + 1 x 2.50.
    expect(usdFor(2_000_000, 1_000_000)).toBeCloseTo(1 + 2.5, 10);
  });

  it('checkModel accepts a known id and rejects any other, naming the known ones', () => {
    expect(checkModel(HAIKU)).toBe(HAIKU);
    expect(() => checkModel('claude-haiku-5-5-20260101')).toThrow(/claude-opus-5-5.*claude-haiku-5-5|claude-haiku-5-5.*claude-opus-5-5/s);
    expect(() => checkModel('gpt-5')).toThrow();
  });
});

describe('createAnthropicProvider with a chosen model', () => {
  it('sends the chosen model, reports it, and prices each request with that model', async () => {
    const create = vi.fn(async () => reply(150_000, 1_000));
    const cfg = { ...loadConfig({ ANTHROPIC_API_KEY: 'test-key-not-real' }), model: HAIKU };
    const provider = createAnthropicProvider(cfg, { messages: { create } } as never);
    expect(provider.model).toBe(HAIKU);
    const out = await provider.complete({ system: 's', user: 'u', schema, label: 't' });
    const body = (create.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(body.model).toBe(HAIKU);
    // 150K prompt tokens is over the 100K tier: $0.50 in and $2.50 out per million.
    expect(out.usage.usd).toBeCloseTo((150_000 * 0.5 + 1_000 * 2.5) / 1_000_000, 10);
  });

  it('prices each request on its own, so one long prompt does not reprice a short one', async () => {
    const replies = [
      { content: [{ type: 'text', text: '{"wrong":1}' }], stop_reason: 'end_turn', usage: { input_tokens: 150_000, output_tokens: 0 } },
      reply(50_000, 0),
    ];
    const create = vi.fn(async () => replies.shift());
    const cfg = { ...loadConfig({ ANTHROPIC_API_KEY: 'test-key-not-real' }), model: HAIKU };
    const provider = createAnthropicProvider(cfg, { messages: { create } } as never);
    const out = await provider.complete({ system: 's', user: 'u', schema, label: 't' });
    expect(out.usage.inputTokens).toBe(200_000);
    expect(out.usage.usd).toBeCloseTo((150_000 * 0.5 + 50_000 * 0.1) / 1_000_000, 10);
  });

  it('refuses an unknown model', () => {
    const cfg = { ...loadConfig({ ANTHROPIC_API_KEY: 'test-key-not-real' }), model: 'claude-nope' };
    expect(() => createAnthropicProvider(cfg, { messages: { create: vi.fn() } } as never)).toThrow(/claude-nope/);
  });
});

describe('loadConfig model', () => {
  it('reads SBI_MODEL, and leaves the model unset without it', () => {
    expect(loadConfig({ SBI_MODEL: ` ${HAIKU} ` }).model).toBe(HAIKU);
    expect(loadConfig({}).model).toBeUndefined();
  });
});

describe('CLI --model', () => {
  const IDEA = 'A booking page where local bicycle repair workshops list open slots for walk-in customers';
  const ENV = { ANTHROPIC_API_KEY: 'sk-ant-test-stub-key', BRAVE_SEARCH_API_KEY: 'brave-test-stub-key' };
  let work: string;
  let previousCwd: string;
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'sbi-model-'));
    previousCwd = process.cwd();
    process.chdir(work);
    vi.mocked(runPipeline).mockReset();
    vi.mocked(runPipeline).mockRejectedValue(new Error('stop here'));
  });
  afterEach(() => {
    process.chdir(previousCwd);
    rmSync(work, { recursive: true, force: true });
  });

  async function run(args: string[], env: Record<string, string> = ENV) {
    vi.mocked(runPipeline).mockClear();
    const out: string[] = [];
    const code = await runCli([IDEA, ...args], { stdout: (t) => out.push(t), stderr: (t) => out.push(t), env });
    return { code, out: out.join(''), call: vi.mocked(runPipeline).mock.calls[0]?.[0] };
  }

  it('uses Haiku 5.5 by default', async () => {
    expect((await run([])).call?.model.model).toBe(HAIKU);
  });

  it('uses the model named by --model', async () => {
    expect((await run(['--model', HAIKU])).call?.model.model).toBe(HAIKU);
  });

  it('uses SBI_MODEL when there is no --model, and --model wins over it', async () => {
    expect((await run([], { ...ENV, SBI_MODEL: 'claude-opus-5-5' })).call?.model.model).toBe('claude-opus-5-5');
    expect((await run(['--model', 'claude-sonnet-5-5'], { ...ENV, SBI_MODEL: 'claude-opus-5-5' })).call?.model.model).toBe('claude-sonnet-5-5');
  });

  it('exits 2 for an unknown model without starting a run, even with no keys set', async () => {
    const r = await run(['--model', 'claude-nope'], {});
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/claude-nope/);
    expect(r.call).toBeUndefined();
  });
});

describe('benchmark --model', () => {
  it('accepts a known model and leaves it unset by default', () => {
    expect(parseBenchArgs(['--model', HAIKU]).model).toBe(HAIKU);
    expect(parseBenchArgs([]).model).toBeUndefined();
  });

  it('rejects an unknown model', () => {
    expect(() => parseBenchArgs(['--model', 'claude-nope'])).toThrow(BenchUsageError);
  });
});
