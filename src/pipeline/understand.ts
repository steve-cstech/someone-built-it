import { z } from 'zod';
import type { ModelProvider } from '../providers/model.js';
import type { Country, Idea } from '../types.js';

// Plain strings only: the schema is also sent to the provider as a structured-output format.
const understandSchema = z.object({
  job: z.string(),
  audience: z.string(),
  where: z.string(),
  platform: z.string(),
});

const SYSTEM = [
  'You read a one-sentence app idea and say back what it is, in four short fields.',
  '- job: what the product does for its user, as one short phrase.',
  '- audience: who it is for, as one short phrase.',
  '- where: the place or market the idea is about, as one short phrase.',
  '- platform: the kind of product (for example mobile app, web app, browser extension, plugin).',
  'Use one short phrase per field, no full sentences.',
  'Use exactly "unspecified" for any field the sentence does not say. Do not guess or invent details.',
  'Reply with the four fields only.',
].join('\n');

function blankField(value: z.infer<typeof understandSchema>): string | undefined {
  for (const [field, text] of Object.entries(value)) {
    if (text.trim() === '') return `${field} is blank; use "unspecified" when the sentence does not say`;
  }
  return undefined;
}

export async function understand(raw: string, country: Country, model: ModelProvider): Promise<Idea> {
  const { value } = await model.complete({
    label: 'understand',
    system: SYSTEM,
    user: `Idea: ${raw}\nCountry the user is checking (ISO code): ${country}`,
    schema: understandSchema,
    validate: blankField,
  });
  return {
    raw,
    job: value.job.trim(),
    audience: value.audience.trim(),
    where: value.where.trim(),
    platform: value.platform.trim(),
  };
}
