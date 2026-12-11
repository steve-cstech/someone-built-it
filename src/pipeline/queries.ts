import { z } from 'zod';
import type { ModelProvider } from '../providers/model.js';
import type { Country, Idea, Query } from '../types.js';
import { EARNINGS_LISTING_SITES } from './earnings.js';

export const MIN_QUERIES = 6;
export const MAX_QUERIES = 12;
export const MIN_BROADENED = 2;
export const MAX_BROADENED = 4;

// Angles the model may use. 'user-wording' and 'broadened' are set by code, never by the model.
const MODEL_ANGLES = ['job', 'audience', 'alternative-to', 'app-for', 'country'] as const;

// Plain strings, enums and arrays only: the schema is also sent to the provider as a structured-output format.
// Counts are checked by `validate`, which counts as a schema failure and so gets the one retry.
const queriesSchema = z.object({
  queries: z.array(z.object({ text: z.string(), angle: z.enum(MODEL_ANGLES) })),
});

const broadenSchema = z.object({ queries: z.array(z.string()) });

const QUERIES_SYSTEM = [
  'You write web and app store search queries to find products that already do what an app idea does.',
  `Write 8 to 11 short queries, each a phrase a person would type into a search box. Give each one an angle:`,
  '- job: what the product does, in plain words, without the audience.',
  '- audience: the same job, worded for the people it is for.',
  '- alternative-to: "alternative to <well-known product>" style, naming a likely incumbent only if you are sure it exists.',
  '- app-for: "app for <job>" or "<job> software" style.',
  '- country: the job with the country or its place names, spelling and currency words people there use.',
  'Cover every angle at least once. Do not repeat the idea sentence word for word; it is searched separately.',
  'Do not invent product names. Queries only, no commentary.',
].join('\n');

const BROADEN_SYSTEM = [
  'A first round of searches for an app idea found no product that does the same job for the same people.',
  'Write 2 to 4 shorter, broader search queries that drop the audience and the niche detail and keep the core job,',
  'so that a product serving a wider group, or a general tool that could be used for this, would show up.',
  'Each query is a short phrase a person would type into a search box. Do not invent product names. Queries only.',
].join('\n');

/**
 * Composed (NFC) form, lower case, punctuation to spaces, whitespace collapsed: the form used to spot repeated queries.
 * Combining marks (\p{M}) are kept: in Indic scripts and decomposed text they are part of the word.
 */
function queryKey(text: string): string {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .trim();
}

/** Trims, drops blanks and repeats (first one wins), and drops anything equal to `exclude`. */
function cleanQueries<T extends { text: string }>(items: T[], exclude?: string): T[] {
  const seen = new Set<string>(exclude === undefined ? [] : [queryKey(exclude)]);
  const out: T[] = [];
  for (const item of items) {
    const text = item.text.trim();
    const key = queryKey(text);
    if (key === '' || seen.has(key)) continue;
    seen.add(key);
    out.push({ ...item, text });
  }
  return out;
}

export async function writeQueries(idea: Idea, country: Country, model: ModelProvider): Promise<Query[]> {
  const fromModel = (value: z.infer<typeof queriesSchema>) => cleanQueries(value.queries, idea.raw);
  const { value } = await model.complete({
    label: 'queries',
    system: QUERIES_SYSTEM,
    user: [
      `Idea: ${idea.raw}`,
      `Job: ${idea.job}`,
      `Audience: ${idea.audience}`,
      `Where: ${idea.where}`,
      `Platform: ${idea.platform}`,
      `Country the user is checking (ISO code): ${country}`,
    ].join('\n'),
    schema: queriesSchema,
    validate: (v) => {
      const have = fromModel(v).length + 1; // +1: the user wording that code adds below
      return have < MIN_QUERIES
        ? `only ${have} distinct queries including the user's own wording; need at least ${MIN_QUERIES}`
        : undefined;
    },
  });
  // The user's own wording is added by code, so it is there whatever the model returned.
  const modelQueries: Query[] = fromModel(value).slice(0, MAX_QUERIES - 1);
  return [...modelQueries, { text: idea.raw.trim(), angle: 'user-wording' }];
}

export async function broadenQueries(idea: Idea, model: ModelProvider): Promise<Query[]> {
  const fromModel = (value: z.infer<typeof broadenSchema>) =>
    cleanQueries(
      value.queries.map((text) => ({ text })),
      idea.raw,
    );
  const { value } = await model.complete({
    label: 'broaden-queries',
    system: BROADEN_SYSTEM,
    user: [`Idea: ${idea.raw}`, `Job: ${idea.job}`, `Audience: ${idea.audience}`, `Platform: ${idea.platform}`].join('\n'),
    schema: broadenSchema,
    validate: (v) => {
      const have = fromModel(v).length;
      return have < MIN_BROADENED ? `only ${have} distinct queries; need at least ${MIN_BROADENED}` : undefined;
    },
  });
  return fromModel(value)
    .slice(0, MAX_BROADENED)
    .map((q): Query => ({ text: q.text, angle: 'broadened' }));
}

/** A phrase for a search query: no quote marks inside it, whitespace collapsed. */
function phrase(text: string): string {
  return text.replace(/["\u201c\u201d]/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * The two earnings searches (fixed templates, no model call): one aimed at the revenue-listing sites that were read
 * and allow automated fetching (`EARNINGS_LISTING_SITES`), one at founders writing about their own revenue.
 */
export function earningsQueries(idea: Idea): Query[] {
  const words = keyWords(idea.job).length > 0 ? keyWords(idea.job) : keyWords(idea.raw);
  const job = words.join(' ');
  const sites = EARNINGS_LISTING_SITES.map((site) => `site:${site}`).join(' OR ');
  return [
    { text: `${job} ${sites}`, angle: 'job' },
    { text: `${job} revenue indie founder`, angle: 'job' },
  ];
}

/** Words that carry no meaning in a search. */
const FILLER: ReadonlySet<string> = new Set([
  'a', 'an', 'and', 'or', 'the', 'to', 'of', 'for', 'in', 'on', 'at', 'by', 'with', 'from', 'into', 'their', 'your',
  'its', 'who', 'that', 'which', 'get', 'gets', 'help', 'helps', 'let', 'lets', 'make', 'makes', 'is', 'are',
]);
/** At most this many key words go into an earnings query. */
const EARNINGS_KEY_WORDS = 4;

/**
 * The first few meaningful words of a text, lower case, without quote marks or filler words. The earnings searches
 * use these rather than the whole job in quotes: a quoted sentence such as "log hive inspections and get varroa
 * treatment reminders" appears nowhere, so both searches came back empty on the third real run (11 Dec 2026).
 */
function keyWords(text: string): string[] {
  return phrase(text)
    .toLowerCase()
    .split(/[^\p{L}\p{N}'-]+/u)
    .filter((w) => w.length > 0 && !FILLER.has(w))
    .slice(0, EARNINGS_KEY_WORDS);
}
