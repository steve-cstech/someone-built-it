import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { packagePath } from '../src/paths.js';
import { SPLIT_PATH, loadDrafts } from './cases.js';

export const DEFAULT_SEED = 20261210;
export const DEVELOPMENT_SIZE = 50;

/** Mulberry32: a small seeded generator, so the split is the same on every machine. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Seeded split: the first 50 ids of a seeded shuffle are development, the rest are held back
 * (29 of 79). The ids are sorted first, so the result does not depend on input order.
 */
export function makeSplit(ids: string[], seed: number = DEFAULT_SEED): { development: string[]; heldBack: string[] } {
  if (new Set(ids).size !== ids.length) throw new Error('makeSplit: duplicate ids');
  if (ids.length < DEVELOPMENT_SIZE) throw new Error(`makeSplit: need at least ${DEVELOPMENT_SIZE} ids, got ${ids.length}`);
  const shuffled = [...ids].sort();
  const random = mulberry32(seed);
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return { development: shuffled.slice(0, DEVELOPMENT_SIZE), heldBack: shuffled.slice(DEVELOPMENT_SIZE) };
}

function main(): void {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: {
      out: { type: 'string', default: packagePath(SPLIT_PATH) },
      seed: { type: 'string', default: String(DEFAULT_SEED) },
      force: { type: 'boolean', default: false },
    },
    allowPositionals: true,
  });
  const input = positionals[0] ?? packagePath('benchmark/proposed.jsonl');
  const seed = Number(values.seed);
  if (!Number.isInteger(seed)) {
    console.error('--seed must be an integer');
    process.exit(2);
  }
  const outPath = resolve(values.out);
  // The split is fixed once made: changing it would let held-back cases leak into tuning.
  if (existsSync(outPath) && !values.force) {
    console.error(`${values.out} already exists. The split is made once; use --force only if you are sure.`);
    process.exit(2);
  }
  const ids = loadDrafts(resolve(input)).map((d) => d.id);
  const { development, heldBack } = makeSplit(ids, seed);
  writeFileSync(outPath, JSON.stringify({ seed, development, heldBack }, null, 2) + '\n');
  console.log(`${development.length} development and ${heldBack.length} held back written to ${values.out} (seed ${seed}).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
