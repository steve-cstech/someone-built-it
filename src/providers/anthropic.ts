import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import type { Config } from '../config.js';
import { attachUsage, withSchemaRetry, type CompleteRequest, type ModelProvider, type ModelUsage } from './model.js';

/** Looked up 2026-12-10, see docs/providers.md. */
export const DEFAULT_MODEL = 'claude-opus-5-5';

/** USD per million tokens, copied from the 2026-12-10 entry in docs/providers.md. */
export const PRICES = { inputPerMTok: 4, outputPerMTok: 20 } as const;

// Opus 5.5 always thinks and thinking tokens count against max_tokens, so leave room.
const MAX_TOKENS = 16000;

type MessagesClient = Pick<Anthropic, 'messages'>;

export function usdFor(inputTokens: number, outputTokens: number): number {
  return (inputTokens * PRICES.inputPerMTok + outputTokens * PRICES.outputPerMTok) / 1_000_000;
}

/** `client` is injectable so tests can mock the SDK; production passes only cfg. */
export function createAnthropicProvider(cfg: Config, client?: MessagesClient): ModelProvider {
  if (!client && !cfg.anthropicKey) throw new Error('ANTHROPIC_API_KEY is not set');
  const sdk: MessagesClient = client ?? new Anthropic({ apiKey: cfg.anthropicKey });

  return {
    name: 'anthropic',
    model: DEFAULT_MODEL,
    async complete<T>(req: CompleteRequest<T>): Promise<{ value: T; usage: ModelUsage }> {
      let inputTokens = 0;
      let outputTokens = 0;
      const spent = (): ModelUsage => ({ inputTokens, outputTokens, usd: usdFor(inputTokens, outputTokens) });
      let value: T;
      try {
        value = await withSchemaRetry(
          async () => {
            const response = await sdk.messages.create({
              model: DEFAULT_MODEL,
              max_tokens: MAX_TOKENS,
              system: req.system,
              messages: [{ role: 'user', content: req.user }],
              output_config: { format: zodOutputFormat(req.schema) },
            });
            inputTokens += response.usage.input_tokens;
            outputTokens += response.usage.output_tokens;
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
