import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import type { Config } from '../config.js';
import { attachUsage, withSchemaRetry, type CompleteRequest, type ModelProvider, type ModelUsage } from './model.js';

/** Haiku 5.5 since 11 Dec 2026: about 12p a quick run against an estimated $3.80 on Opus. See docs/providers.md, "Choosing the model". */
export const DEFAULT_MODEL = 'claude-haiku-5-5';

export interface ModelPrice {
  inputPerMTok: number;
  outputPerMTok: number;
  /** A request whose prompt is over `overInputTokens` is billed at these rates instead, input and output. */
  longPrompt?: { overInputTokens: number; inputPerMTok: number; outputPerMTok: number };
}

/**
 * USD per million tokens for the models the tool can run on, copied from the dated entries in docs/providers.md
 * (pricing page read 2026-12-10, re-checked against the claude-api skill on 2026-12-11).
 */
export const MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  'claude-opus-5-5': { inputPerMTok: 4, outputPerMTok: 20 },
  'claude-sonnet-5-5': { inputPerMTok: 2, outputPerMTok: 10 },
  'claude-haiku-5-5': { inputPerMTok: 0.1, outputPerMTok: 0.5, longPrompt: { overInputTokens: 100_000, inputPerMTok: 0.5, outputPerMTok: 2.5 } },
};

export const KNOWN_MODELS: readonly string[] = Object.keys(MODEL_PRICES);

/** The default model's prices. */
export const PRICES = MODEL_PRICES[DEFAULT_MODEL] as ModelPrice;

/** Returns the model id when the tool knows its prices, and throws otherwise, so no run is priced as the wrong model. */
export function checkModel(model: string): string {
  if (Object.hasOwn(MODEL_PRICES, model)) return model;
  throw new Error(`Unknown model "${model}". Use one of: ${KNOWN_MODELS.join(', ')}.`);
}

// Opus 5.5 always thinks (Haiku 5.5 and Sonnet 5.5 think by default), and thinking tokens count against max_tokens, so leave room.
export const MAX_TOKENS = 16000;

export type MessagesClient = Pick<Anthropic, 'messages'>;

/** The cost of one request. Price tiers depend on the prompt length of each request, so price requests one at a time. */
export function usdFor(inputTokens: number, outputTokens: number, model: string = DEFAULT_MODEL): number {
  const price = MODEL_PRICES[checkModel(model)] as ModelPrice;
  const rate = price.longPrompt && inputTokens > price.longPrompt.overInputTokens ? price.longPrompt : price;
  return (inputTokens * rate.inputPerMTok + outputTokens * rate.outputPerMTok) / 1_000_000;
}

/** `client` is injectable so tests can mock the SDK; production passes only cfg. */
export function createAnthropicProvider(cfg: Config, client?: MessagesClient): ModelProvider {
  if (!client && !cfg.anthropicKey) throw new Error('ANTHROPIC_API_KEY is not set');
  const model = checkModel(cfg.model ?? DEFAULT_MODEL);
  const sdk: MessagesClient = client ?? new Anthropic({ apiKey: cfg.anthropicKey });

  return {
    name: 'anthropic',
    model,
    async complete<T>(req: CompleteRequest<T>): Promise<{ value: T; usage: ModelUsage }> {
      let inputTokens = 0;
      let outputTokens = 0;
      let usd = 0;
      const spent = (): ModelUsage => ({ inputTokens, outputTokens, usd });
      let value: T;
      try {
        value = await withSchemaRetry(
          async () => {
            const response = await sdk.messages.create({
              model,
              max_tokens: MAX_TOKENS,
              system: req.system,
              messages: [{ role: 'user', content: req.user }],
              output_config: { format: zodOutputFormat(req.schema) },
            });
            inputTokens += response.usage.input_tokens;
            outputTokens += response.usage.output_tokens;
            usd += usdFor(response.usage.input_tokens, response.usage.output_tokens, model);
            // A refusal or a cut-off reply has no usable text: returning '' fails the schema and is retried once.
            return response.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
          },
          req.schema,
          req.label,
          req.validate,
        );
      } catch (err) {
        // Calls that came back before the failure were still billed, so the error carries what they cost.
        throw attachUsage(err, spent());
      }
      return { value, usage: spent() };
    },
  };
}
