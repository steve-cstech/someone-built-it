import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  Case,
  DraftCase,
  KnownRival,
  loadCases,
  loadDrafts,
  writeCases,
  writeDrafts,
} from '../benchmark/cases.js';

const specRow = {
  id: 'L7-2',
  idea: 'Retirement planning with built-in UK tax and pension rules',
  audience: 'UK do-it-yourself investors',
  country: 'gb',
  known_rivals: [
    {
      name: 'ProjectionLab',
      url: 'https://projectionlab.com',
      checked_on: '2026-12-10',
      added_on: '2026-12-10',
      source: 'spreadsheet',
    },
  ],
  checked_on: '2026-12-10',
};

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cases-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('Case schema', () => {
  it('parses the spec example row with checked_on added to its rival', () => {
    expect(Case.parse(specRow)).toEqual(specRow);
  });

  it('rejects a case without checked_on', () => {
    const { checked_on: _omit, ...rest } = specRow;
    void _omit;
    expect(Case.safeParse(rest).success).toBe(false);
  });

  it('rejects a known rival without checked_on, but a draft accepts it', () => {
    const rival = { name: 'ProjectionLab', url: 'https://projectionlab.com', source: 'spreadsheet' };
    expect(KnownRival.safeParse(rival).success).toBe(false);
    const { checked_on: _omit, ...caseRest } = specRow;
    void _omit;
    const draft = { ...caseRest, known_rivals: [rival], evidence: ['https://example.com/a'] };
    expect(DraftCase.safeParse(draft).success).toBe(true);
    expect(Case.safeParse({ ...specRow, known_rivals: [rival] }).success).toBe(false);
  });

  it('rejects an unknown rival source', () => {
    const rival = { ...specRow.known_rivals[0], source: 'guess' };
    expect(KnownRival.safeParse(rival).success).toBe(false);
  });

  it('accepts a rival with only an App Store ID', () => {
    const rival = { name: 'Some App', appStoreId: '123456', checked_on: '2026-12-10', source: 'later-research' };
    expect(KnownRival.safeParse(rival).success).toBe(true);
  });
});

describe('loadCases and writeCases', () => {
  it('round-trips through a jsonl file, one case per line', () => {
    const path = join(dir, 'cases.jsonl');
    const second = { ...specRow, id: 'L7-3', known_rivals: [] };
    const cases = [Case.parse(specRow), Case.parse(second)];
    writeCases(path, cases);
    const lines = readFileSync(path, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    expect(loadCases(path)).toEqual(cases);
  });

  it('refuses to write an invalid case', () => {
    const bad = { ...specRow, checked_on: undefined } as unknown as Case;
    expect(() => writeCases(join(dir, 'bad.jsonl'), [bad])).toThrow();
  });

  it('names the line of an invalid case when loading', () => {
    const path = join(dir, 'cases.jsonl');
    writeCases(path, [Case.parse(specRow)]);
    const good = readFileSync(path, 'utf8');
    writeFileSync(path, good + '{"id":"x"}\n');
    expect(() => loadCases(path)).toThrow(/line 2/);
  });
});

describe('loadDrafts and writeDrafts', () => {
  it('round-trips drafts including evidence', () => {
    const path = join(dir, 'drafts.jsonl');
    const draft = DraftCase.parse({
      id: 'L7-2',
      idea: 'An idea',
      audience: 'Someone',
      country: 'gb',
      known_rivals: [{ name: 'X', url: 'https://x.example', source: 'spreadsheet' }],
      evidence: ['https://example.com/a', 'https://example.com/b'],
    });
    writeDrafts(path, [draft]);
    expect(loadDrafts(path)).toEqual([draft]);
  });

  it('reads a published cases.jsonl, which has no evidence, as drafts with empty evidence', () => {
    const path = join(dir, 'published.jsonl');
    writeCases(path, [Case.parse(specRow)]);
    const drafts = loadDrafts(path);
    expect(drafts).toHaveLength(1);
    expect(drafts[0].id).toBe(specRow.id);
    expect(drafts[0].evidence).toEqual([]);
    expect(drafts[0].known_rivals).toHaveLength(specRow.known_rivals.length);
  });
});
