import { z } from 'zod';
import type { Report } from '../types.js';

const nonEmpty = z.string().min(1);

const ideaSchema = z.object({
  raw: z.string(),
  job: z.string(),
  audience: z.string(),
  where: z.string(),
  platform: z.string(),
});

const factsSchema = z.object({
  price: z.string().optional(),
  isFree: z.boolean().optional(),
  freeTier: z.boolean().optional(),
  based: z.string().optional(),
  platform: z.string().optional(),
  lastUpdate: z.string().optional(),
  ratingsCount: z.number().int().nonnegative().optional(),
});

const rivalSchema = z.object({
  name: nonEmpty,
  url: nonEmpty,
  label: z.enum(['direct', 'partial']),
  evidence: z.string(),
  facts: factsSchema,
  appStoreId: z.string().optional(),
  firstFoundIn: z.object({ source: z.enum(['web', 'appstore', 'github', 'page']), query: z.string() }),
});

const earningSchema = z
  .object({
    who: nonEmpty,
    amount: z.string().optional(),
    kind: z.enum(['verified', 'self-reported']),
    verifier: z.string().optional(),
    teamSize: z.number().int().positive().optional(),
    url: nonEmpty,
  })
  .refine((e) => e.kind !== 'verified' || (e.verifier ?? '').trim().length > 0, {
    message: 'a verified earning must name the verifying service',
    path: ['verifier'],
  });

/** Mirrors `Report` in src/types.ts. It is also the shape of the --json output. */
export const ReportSchema = z.object({
  idea: z.string(),
  understood: ideaSchema,
  country: nonEmpty,
  checkedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'checkedOn must be an ISO date (YYYY-MM-DD)'),
  pagesOpened: z.number().int().nonnegative(),
  sourcesUnavailable: z.array(z.string()),
  direct: z.array(rivalSchema),
  partial: z.array(rivalSchema),
  earnings: z.array(earningSchema),
  unchecked: z.array(z.object({ what: z.string(), reason: z.string() })),
  verdict: z.enum(['CROWDED', 'CONTESTED', 'OPEN ON THESE SOURCES']),
  verdictReason: z.string(),
  flags: z.object({ freeIncumbent: z.boolean(), someoneSmallEarns: z.boolean(), lowConfidence: z.boolean() }),
  thresholds: z.object({
    crowdedDirectRivals: z.number().int().positive(),
    crowdedFreeRatings: z.number().int().nonnegative(),
    lowConfidenceMinPages: z.number().int().nonnegative(),
  }),
  cappedAt: z.number().int().positive().optional(),
  model: z.string(),
  searchProvider: z.string(),
});

// Compile-time check that the schema and the Report type say the same thing, in both directions.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
export type SchemaMatchesReport = Same<z.infer<typeof ReportSchema>, Report> extends true ? true : never;
export const schemaMatchesReport: SchemaMatchesReport = true;
