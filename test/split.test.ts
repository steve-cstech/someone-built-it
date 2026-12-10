import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadSplit } from '../benchmark/cases.js';
import { makeSplit } from '../benchmark/split.js';

const ids = Array.from({ length: 79 }, (_, i) => `L${i + 1}`);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'split-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('makeSplit', () => {
  it('splits 79 ids into 50 development and 29 held back with no overlap', () => {
    const { development, heldBack } = makeSplit(ids);
    expect(development).toHaveLength(50);
    expect(heldBack).toHaveLength(29);
    expect(development.filter((id) => heldBack.includes(id))).toEqual([]);
    expect([...development, ...heldBack].sort()).toEqual([...ids].sort());
  });

  it('gives the same result on two calls', () => {
    expect(makeSplit(ids)).toEqual(makeSplit(ids));
  });

  it('does not depend on the order the ids arrive in', () => {
    expect(makeSplit([...ids].reverse())).toEqual(makeSplit(ids));
  });

  it('gives a different result with another seed', () => {
    expect(makeSplit(ids, 1).heldBack).not.toEqual(makeSplit(ids).heldBack);
  });

  it('refuses duplicate ids and sets too small to split', () => {
    expect(() => makeSplit([...ids.slice(0, 60), 'L1'])).toThrow(/duplicate/i);
    expect(() => makeSplit(ids.slice(0, 40))).toThrow(/at least 50/);
  });
});

describe('loadSplit', () => {
  it('reads split.json', () => {
    const path = join(dir, 'split.json');
    writeFileSync(path, JSON.stringify({ seed: 1, development: ['a'], heldBack: ['b'] }));
    expect(loadSplit(path)).toEqual({ seed: 1, development: ['a'], heldBack: ['b'] });
  });

  it('rejects a file of the wrong shape', () => {
    const path = join(dir, 'split.json');
    writeFileSync(path, JSON.stringify({ development: 'a' }));
    expect(() => loadSplit(path)).toThrow(/split/);
  });
});
