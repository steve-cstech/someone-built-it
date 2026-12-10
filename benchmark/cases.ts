import { readFileSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { packagePath } from '../src/paths.js';

export const CASES_PATH = 'benchmark/cases.jsonl';

const RivalFields = {
  name: z.string().min(1),
  url: z.string().optional(),
  appStoreId: z.string().optional(),
  added_on: z.string().optional(),
  source: z.enum(['spreadsheet', 'later-research', 'held-back-search', 'precision-check']),
};

/** A rival whose link has been confirmed live on `checked_on`. */
export const KnownRival = z.object({ ...RivalFields, checked_on: z.string().min(1) });
export type KnownRival = z.infer<typeof KnownRival>;

/** A rival before the link check: `checked_on` is not set yet. */
export const DraftRival = z.object({ ...RivalFields, checked_on: z.string().min(1).optional() });
export type DraftRival = z.infer<typeof DraftRival>;

const CaseFields = {
  id: z.string().min(1),
  idea: z.string().min(1),
  audience: z.string(),
  country: z.string().min(2),
};

export const Case = z.object({
  ...CaseFields,
  known_rivals: z.array(KnownRival),
  checked_on: z.string().min(1),
});
export type Case = z.infer<typeof Case>;

/**
 * `evidence` holds links kept for the proposal pass; it is never written to cases.jsonl, so it
 * defaults to empty and a published cases.jsonl can be read as drafts.
 */
export const DraftCase = z.object({
  ...CaseFields,
  known_rivals: z.array(DraftRival),
  evidence: z.array(z.string()).default([]),
});
export type DraftCase = z.infer<typeof DraftCase>;

function readJsonl<T>(path: string, schema: z.ZodType<T>): T[] {
  const out: T[] = [];
  readFileSync(path, 'utf8')
    .split('\n')
    .forEach((line, i) => {
      if (line.trim() === '') return;
      let json: unknown;
      try {
        json = JSON.parse(line);
      } catch {
        throw new Error(`${path} line ${i + 1}: not valid JSON`);
      }
      const parsed = schema.safeParse(json);
      if (!parsed.success) throw new Error(`${path} line ${i + 1}: ${parsed.error.message}`);
      out.push(parsed.data);
    });
  return out;
}

function writeJsonl<T>(path: string, schema: z.ZodType<T>, rows: T[]): void {
  const lines = rows.map((row) => JSON.stringify(schema.parse(row)));
  writeFileSync(path, lines.length > 0 ? lines.join('\n') + '\n' : '');
}

export function loadCases(path: string = packagePath(CASES_PATH)): Case[] {
  return readJsonl(path, Case);
}

export function writeCases(path: string, cases: Case[]): void {
  writeJsonl(path, Case, cases);
}

export const SPLIT_PATH = 'benchmark/split.json';

/** The seeded development / held-back split. Held-back ids are read only by the release score. */
export const Split = z.object({
  seed: z.number().int().optional(),
  development: z.array(z.string().min(1)),
  heldBack: z.array(z.string().min(1)),
});
export type Split = z.infer<typeof Split>;

export function loadSplit(path: string = packagePath(SPLIT_PATH)): Split {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`${path}: cannot read split`, { cause: err });
  }
  const parsed = Split.safeParse(json);
  if (!parsed.success) throw new Error(`${path}: not a valid split: ${parsed.error.message}`);
  return parsed.data;
}

export function loadDrafts(path: string): DraftCase[] {
  return readJsonl(path, DraftCase);
}

export function writeDrafts(path: string, drafts: DraftCase[]): void {
  writeJsonl(path, DraftCase, drafts);
}
