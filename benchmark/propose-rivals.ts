import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { loadConfig } from '../src/config.js';
import { normaliseUrl, sameRival, storeIds } from '../src/match.js';
import { packagePath } from '../src/paths.js';
import { createAnthropicProvider } from '../src/providers/anthropic.js';
import type { CompleteRequest, ModelProvider, ModelUsage } from '../src/providers/model.js';
import { redactSecrets } from '../src/redact.js';
import { type DraftCase, type DraftRival, loadDrafts, writeDrafts } from './cases.js';

export const PROPOSE_LABEL = 'propose-rivals';
export const NOT_IN_EVIDENCE = 'url not in the row evidence';

export interface RejectedRival {
  name: string;
  url: string;
  reason: string;
}

const Proposal = z.object({
  name: z.string(),
  url: z.string().url().optional(),
  isProduct: z.boolean(),
  why: z.string(),
});

// Structured output wants an object at the root, so the plan's array is wrapped in one.
const Reply = z.object({ rivals: z.array(Proposal) });

const SYSTEM = `You help build a test set for a tool that checks whether an app idea already exists.
You are given one idea, its audience, and the links a researcher collected as evidence for that idea.
Decide which of those links point at a product (an app, a website or a service that people use or pay for to do this job) and name it.
Forum threads, review pages and news articles are sources, not rivals: mark them isProduct false.
Use only links from the list. Copy the url exactly as listed. Never invent a link or a product.
For each link worth a decision give: name (the product's name), url, isProduct, and why (one short sentence).`;

function userPrompt(draft: DraftCase): string {
  return [
    `Idea: ${draft.idea}`,
    `Audience: ${draft.audience}`,
    'Evidence links:',
    ...draft.evidence.map((u) => `- ${u}`),
  ].join('\n');
}

/**
 * Proposes known rivals for one draft case from the links in its evidence. Two rules are enforced
 * here, not in the prompt: a proposed url must be one of the row's evidence links (after
 * normaliseUrl), and appStoreId comes from the url, never from the model.
 */
export async function proposeRivals(
  draft: DraftCase,
  model: ModelProvider,
): Promise<{ rivals: DraftRival[]; rejected: RejectedRival[] }> {
  // No links means nothing a proposal could be checked against, so no model call is made.
  if (draft.evidence.length === 0) return { rivals: [], rejected: [] };

  const { value } = await model.complete({
    system: SYSTEM,
    user: userPrompt(draft),
    schema: Reply,
    label: PROPOSE_LABEL,
  });

  // Keyed by normalised url; the value is the evidence link as written, which is what gets stored.
  const evidence = new Map<string, string>();
  for (const link of draft.evidence) {
    const key = normaliseUrl(link);
    if (!evidence.has(key)) evidence.set(key, link);
  }
  const rivals: DraftRival[] = [];
  const rejected: RejectedRival[] = [];
  for (const p of value.rivals) {
    if (!p.isProduct) continue;
    const link = p.url ? evidence.get(normaliseUrl(p.url)) : undefined;
    if (!link) {
      rejected.push({ name: p.name, url: p.url ?? '', reason: NOT_IN_EVIDENCE });
      continue;
    }
    const rival: DraftRival = { name: p.name, url: link, source: 'spreadsheet' };
    const { appStoreId } = storeIds(link);
    if (appStoreId) rival.appStoreId = appStoreId;
    if (!rivals.some((r) => sameRival(r, rival))) rivals.push(rival);
  }
  return { rivals, rejected };
}

/** Wraps a provider and adds up what its calls cost. */
function counting(model: ModelProvider): { model: ModelProvider; total: ModelUsage } {
  const total: ModelUsage = { inputTokens: 0, outputTokens: 0, usd: 0 };
  return {
    total,
    model: {
      name: model.name,
      model: model.model,
      async complete<T>(req: CompleteRequest<T>) {
        const result = await model.complete(req);
        total.inputTokens += result.usage.inputTokens;
        total.outputTokens += result.usage.outputTokens;
        total.usd += result.usage.usd;
        return result;
      },
    },
  };
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: {
      out: { type: 'string', default: packagePath('benchmark/proposed.jsonl') },
      force: { type: 'boolean', default: false },
    },
    allowPositionals: true,
  });
  const input = positionals[0];
  if (!input) {
    console.error('Usage: npx tsx benchmark/propose-rivals.ts benchmark/drafts.jsonl --out benchmark/proposed.jsonl [--force]');
    process.exit(2);
  }
  // The output file is hand-edited during the review, so it is never overwritten by accident.
  const outPath = resolve(values.out);
  if (existsSync(outPath) && !values.force) {
    console.error(`${values.out} already exists and may hold review edits. Use another --out, or --force to overwrite it.`);
    process.exit(2);
  }
  const cfg = loadConfig();
  const { model, total } = counting(createAnthropicProvider(cfg));
  const drafts = loadDrafts(resolve(input));

  const out: DraftCase[] = [];
  const failedIds: string[] = [];
  for (const draft of drafts) {
    console.log(`\n${draft.id}  ${draft.idea}`);
    try {
      const { rivals, rejected } = await proposeRivals(draft, model);
      for (const r of rivals) console.log(`  + ${r.name}  ${r.url ?? ''}`);
      for (const r of rejected) console.log(`  - ${r.name}  ${r.url}  (${r.reason})`);
      if (rivals.length === 0 && rejected.length === 0) console.log('  (no proposals)');
      out.push({ ...draft, known_rivals: rivals });
    } catch (err) {
      failedIds.push(draft.id);
      const message = err instanceof Error ? err.message : String(err);
      console.error(`  ! failed: ${redactSecrets(message, cfg.secrets())}`);
      // Keep whatever the input row already held, so a failed row is not mistaken for "no rivals".
      out.push(draft);
    }
  }
  writeDrafts(outPath, out);
  const rivalCount = out.reduce((n, d) => n + d.known_rivals.length, 0);
  console.log(
    `\n${out.length} rows written to ${values.out}; ${rivalCount} rivals proposed; ${failedIds.length} rows failed${failedIds.length ? ` (${failedIds.join(', ')}); re-run those rows only` : ''}.` +
      `\nModel cost: $${total.usd.toFixed(4)} (${total.inputTokens} tokens in, ${total.outputTokens} out).`,
  );
  if (failedIds.length > 0) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
