import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  SHEET_COLUMNS,
  buildSheet,
  checklistFrom,
  chooseIdeas,
  parseCsv,
  runSheet,
  toCsv,
} from '../benchmark/precision-sheet.js';
import { readSheet, runScore, scorePrecision, type SheetRow } from '../benchmark/precision-score.js';
import type { Rival, RunResult } from '../src/types.js';

function rival(name: string, label: 'direct' | 'partial', evidence = `${name} does the job.`): Rival {
  return { name, url: `https://${name.toLowerCase().replace(/\s+/g, '')}.example.com/`, label, evidence, facts: {}, firstFoundIn: { source: 'web', query: 'q' } };
}

function run(idea: string, direct: Rival[], partial: Rival[] = []): RunResult {
  return {
    report: {
      idea,
      understood: { raw: idea, job: 'j', audience: 'a', where: 'UK', platform: 'web' },
      country: 'gb',
      checkedOn: '2026-12-02',
      pagesOpened: 20,
      sourcesUnavailable: [],
      direct,
      partial,
      earnings: [],
      unchecked: [],
      verdict: 'CONTESTED',
      verdictReason: 'x',
      flags: { freeIncumbent: false, someoneSmallEarns: false, lowConfidence: false },
      thresholds: { crowdedDirectRivals: 5, crowdedFreeRatings: 10000, lowConfidenceMinPages: 15 },
      model: 'm',
      searchProvider: 's',
    },
    runDir: 'runs/x',
    cost: { modelUsd: 0, searchUsd: 0, usd: 0, searchCalls: 0, seconds: 1 },
  };
}

const devIds = Array.from({ length: 30 }, (_, i) => `D${i + 1}`);
const heldIds = ['H1', 'H2', 'H3'];

/** A results folder in memory: every id has two repeats; development ids hold two rivals, held-back ids hold one. */
function results(): Map<string, RunResult[]> {
  const map = new Map<string, RunResult[]>();
  for (const id of [...devIds, ...heldIds]) {
    map.set(id, [run(`Idea ${id}`, [rival(`Alpha ${id}`, 'direct')], [rival(`Beta ${id}`, 'partial')]), run(`Idea ${id}`, [rival(`Gamma ${id}`, 'direct')])]);
  }
  return map;
}

const checklist = '1. Read the idea.\n2. Read the page.';
const opts = { developmentIds: devIds, seed: 20261210, count: 20, checklist };

describe('chooseIdeas', () => {
  it('picks 20 distinct ids, the same ones on every call with the same seed', () => {
    const a = chooseIdeas(devIds, 20, 7);
    expect(a).toHaveLength(20);
    expect(new Set(a).size).toBe(20);
    expect(chooseIdeas(devIds, 20, 7)).toEqual(a);
  });

  it('does not depend on the order the ids arrive in, and a different seed picks differently', () => {
    expect(chooseIdeas([...devIds].reverse(), 20, 7)).toEqual(chooseIdeas(devIds, 20, 7));
    expect(chooseIdeas(devIds, 20, 8)).not.toEqual(chooseIdeas(devIds, 20, 7));
  });

  it('refuses when there are fewer ids than asked for', () => {
    expect(() => chooseIdeas(devIds.slice(0, 5), 20, 7)).toThrow(/5.*20/);
  });
});

describe('buildSheet', () => {
  it('writes one row per listed rival of 20 distinct development ideas, last three columns blank', () => {
    const { csv, ideas } = buildSheet(results(), opts);
    expect(ideas).toBe(20);
    const { header, records } = parseCsv(csv);
    expect(header).toEqual([...SHEET_COLUMNS]);
    expect(SHEET_COLUMNS.join(',')).toBe('case_id,idea,rival,label,evidence,url,reviewer_label,reviewer,note');
    expect(records).toHaveLength(40);
    expect(new Set(records.map((r) => r[0])).size).toBe(20);
    for (const r of records) {
      expect(r.slice(6)).toEqual(['', '', '']);
      expect(devIds).toContain(r[0]);
      expect(['direct', 'partial']).toContain(r[3]);
    }
  });

  it('uses the first run of each idea', () => {
    const { records } = parseCsv(buildSheet(results(), opts).csv);
    expect(records.some((r) => r[2].startsWith('Alpha'))).toBe(true);
    expect(records.some((r) => r[2].startsWith('Gamma'))).toBe(false);
  });

  it('never draws from an id outside the development list, even when the results folder holds it', () => {
    const { csv, excludedIds } = buildSheet(results(), { ...opts, count: 30 });
    expect(csv).not.toMatch(/\bH[123]\b/);
    expect(excludedIds).toBe(3);
  });

  it('throws when fewer development ideas than asked for have a listed rival', () => {
    const map = results();
    for (const id of devIds.slice(0, 15)) map.set(id, [run(`Idea ${id}`, [])]);
    expect(() => buildSheet(map, opts)).toThrow(/15.*20/);
  });

  it('is the same sheet on two calls and for another map order', () => {
    const a = buildSheet(results(), opts).csv;
    expect(buildSheet(results(), opts).csv).toBe(a);
    const reversed = new Map([...results()].reverse());
    expect(buildSheet(reversed, opts).csv).toBe(a);
  });

  it('puts the checklist in the header as comment lines that the reader skips', () => {
    const { csv } = buildSheet(results(), opts);
    expect(csv.startsWith('#')).toBe(true);
    expect(csv).toContain('# 1. Read the idea.');
    expect(csv).toContain('# 2. Read the page.');
    expect(parseCsv(csv).header[0]).toBe('case_id');
  });

  it('round-trips awkward text and defuses spreadsheet formulas', () => {
    const map = new Map([['D1', [run('Idea, with "quotes"', [rival('=HYPERLINK("x")', 'direct', 'Line one,\nline two "q"')])]]]);
    const { csv } = buildSheet(map, { ...opts, count: 1, developmentIds: ['D1'] });
    expect(csv).toContain("'=HYPERLINK");
    const { records } = parseCsv(csv);
    expect(records[0][1]).toBe('Idea, with "quotes"');
    expect(records[0][2]).toBe('=HYPERLINK("x")');
    expect(records[0][4]).toBe('Line one, line two "q"');
  });
});

describe('checklistFrom', () => {
  it('takes the "How to apply it" steps from the rule file', () => {
    const text = '# R\n\n## The rule\n\nA\n\n## How to apply it\n\n1. Step one.\n2. Step two.\n\n## Your reply\n\nB\n';
    const out = checklistFrom(text);
    expect(out).toContain('1. Step one.');
    expect(out).toContain('2. Step two.');
    expect(out).not.toContain('Your reply');
  });

  it('throws when the section is missing', () => {
    expect(() => checklistFrom('# nothing')).toThrow(/How to apply it/);
  });
});

describe('toCsv and parseCsv', () => {
  it('reads CRLF line endings, a byte-order mark and a quoted newline', () => {
    const text = '﻿# note\r\ncase_id,idea,rival,label,evidence,url,reviewer_label,reviewer,note\r\nD1,"a\r\nb",R,direct,e,u,,,\r\n\r\n';
    const { header, records } = parseCsv(text);
    expect(header[0]).toBe('case_id');
    expect(records).toEqual([['D1', 'a\r\nb', 'R', 'direct', 'e', 'u', '', '', '']]);
  });

  it('writes and reads back values that start with a quote mark or a sign', () => {
    const rows = [['D1', "'x", "'=y", '+1', '@z', 'plain', '', '', '']];
    const back = parseCsv(toCsv([...SHEET_COLUMNS], rows, '')).records;
    expect(back).toEqual(rows);
  });
});

function row(over: Partial<SheetRow>): SheetRow {
  return { caseId: 'D1', idea: 'i', rival: 'R', label: 'direct', evidence: 'e', url: 'https://r.example.com/', reviewerLabel: '', reviewer: '', note: '', line: 2, ...over };
}

describe('scorePrecision', () => {
  it('scores 18 agreed of 20 marked as 0.9', () => {
    const rows = Array.from({ length: 20 }, (_, i) =>
      row({ caseId: `D${i + 1}`, rival: `R${i}`, url: `https://r${i}.example.com/`, reviewerLabel: i < 18 ? 'direct' : 'not-relevant', reviewer: 'Steve' }),
    );
    const out = scorePrecision(rows);
    expect(out.marked).toBe(20);
    expect(out.agreed).toBe(18);
    expect(out.precision).toBe(0.9);
  });

  it('leaves unmarked rows out of both counts', () => {
    const rows = [
      row({ rival: 'A', reviewerLabel: 'direct', reviewer: 'S' }),
      row({ rival: 'B', reviewerLabel: 'not-relevant', reviewer: 'S' }),
      row({ rival: 'C', url: 'https://c.example.com/' }),
      row({ rival: 'D', url: 'https://d.example.com/', reviewerLabel: '   ' }),
    ];
    const out = scorePrecision(rows);
    expect(out).toMatchObject({ rows: 4, marked: 2, unmarked: 2, agreed: 1, precision: 0.5 });
  });

  it('gives no precision, not NaN, when nothing is marked', () => {
    expect(scorePrecision([row({})]).precision).toBeNull();
  });

  it('compares labels ignoring case and spaces', () => {
    expect(scorePrecision([row({ reviewerLabel: ' Direct ', reviewer: 'S' })]).precision).toBe(1);
  });

  it('counts a rival marked correct-not-in-set as agreeing with the listing, and lists it for adding', () => {
    const rows = [
      row({ rival: 'A', reviewerLabel: 'direct', reviewer: 'S' }),
      row({ rival: 'New One', url: 'https://newone.example.com/', label: 'partial', reviewerLabel: 'correct-not-in-set', reviewer: 'S', note: 'found it' }),
      row({ rival: 'X', url: 'https://x.example.com/', reviewerLabel: 'not-relevant', reviewer: 'S' }),
    ];
    const out = scorePrecision(rows);
    expect(out.agreed).toBe(2);
    expect(out.addToSet).toEqual([{ caseId: 'D1', rival: 'New One', url: 'https://newone.example.com/', reviewer: 'S', note: 'found it' }]);
  });

  it('lists a rival once however many reviewers mark it', () => {
    const base = { rival: 'New One', url: 'https://newone.example.com/', reviewerLabel: 'correct-not-in-set' };
    const out = scorePrecision([row({ ...base, reviewer: 'S' }), row({ ...base, reviewer: 'P', line: 3 })]);
    expect(out.addToSet).toHaveLength(1);
  });

  it('reports a second reviewer apart from the headline figure, with agreement on shared rivals', () => {
    const rows = [
      row({ rival: 'A', url: 'https://a.example.com/', reviewerLabel: 'direct', reviewer: 'Steve' }),
      row({ rival: 'B', url: 'https://b.example.com/', reviewerLabel: 'direct', reviewer: 'Steve' }),
      row({ rival: 'C', url: 'https://c.example.com/', reviewerLabel: 'not-relevant', reviewer: 'Steve' }),
      row({ rival: 'A', url: 'https://a.example.com/', reviewerLabel: 'direct', reviewer: 'Pat', line: 5 }),
      row({ rival: 'B', url: 'https://b.example.com/', reviewerLabel: 'partial', reviewer: 'Pat', line: 6 }),
    ];
    const out = scorePrecision(rows);
    expect(out.primaryReviewer).toBe('Steve');
    expect(out.marked).toBe(3);
    expect(out.precision).toBeCloseTo(2 / 3);
    expect(out.secondReviewers).toHaveLength(1);
    expect(out.secondReviewers[0]).toMatchObject({ reviewer: 'Pat', marked: 2, agreed: 1, precision: 0.5 });
    expect(out.secondReviewers[0].rows).toHaveLength(2);
    expect(out.agreement).toEqual({ overlap: 2, same: 1 });
  });

  it('treats reviewer names that differ only by case or spacing as one person, and warns', () => {
    const rows = [
      ...Array.from({ length: 25 }, (_, i) => row({ rival: `R${i}`, url: `https://r${i}.example.com/`, reviewerLabel: 'direct', reviewer: 'Steve', line: i + 2 })),
      ...Array.from({ length: 15 }, (_, i) => row({ rival: `S${i}`, url: `https://s${i}.example.com/`, reviewerLabel: 'not-relevant', reviewer: ' steve  ', line: i + 30 })),
    ];
    const out = scorePrecision(rows);
    expect(out.secondReviewers).toEqual([]);
    expect(out.marked).toBe(40);
    expect(out.agreed).toBe(25);
    expect(out.primaryReviewer).toBe('Steve');
    expect(out.warnings.join(' ')).toMatch(/differ only by case or spacing/i);
  });

  it('warns when a second reviewer shares no rival with the primary, so their rows are not in the figure', () => {
    const rows = [
      row({ rival: 'A', url: 'https://a.example.com/', reviewerLabel: 'direct', reviewer: 'Steve' }),
      row({ rival: 'B', url: 'https://b.example.com/', reviewerLabel: 'not-relevant', reviewer: 'Pat', line: 3 }),
    ];
    const out = scorePrecision(rows);
    expect(out.secondReviewers).toHaveLength(1);
    expect(out.warnings.join(' ')).toMatch(/Pat.*no rival in common/i);
  });

  it('does not warn about overlap when the second reviewer shares a rival', () => {
    const rows = [
      row({ rival: 'A', url: 'https://a.example.com/', reviewerLabel: 'direct', reviewer: 'Steve' }),
      row({ rival: 'A', url: 'https://a.example.com/', reviewerLabel: 'direct', reviewer: 'Pat', line: 3 }),
    ];
    expect(scorePrecision(rows).warnings.join(' ')).not.toMatch(/in common/i);
  });

  it('has no second-reviewer section when only one reviewer marked', () => {
    const out = scorePrecision([row({ reviewerLabel: 'direct', reviewer: 'S' })]);
    expect(out.secondReviewers).toEqual([]);
    expect(out.agreement).toBeNull();
  });

  it('warns when a marked row has no reviewer name', () => {
    const out = scorePrecision([row({ reviewerLabel: 'direct' })]);
    expect(out.warnings.join(' ')).toMatch(/no reviewer/i);
    expect(out.marked).toBe(1);
  });

  it('breaks the figure down by listed label', () => {
    const rows = [
      row({ rival: 'A', label: 'direct', reviewerLabel: 'direct', reviewer: 'S' }),
      row({ rival: 'B', url: 'https://b.example.com/', label: 'partial', reviewerLabel: 'direct', reviewer: 'S' }),
    ];
    const out = scorePrecision(rows);
    expect(out.byLabel.direct).toEqual({ marked: 1, agreed: 1, precision: 1 });
    expect(out.byLabel.partial).toEqual({ marked: 1, agreed: 0, precision: 0 });
  });

  it('refuses a case id outside the development list when one is given', () => {
    expect(() => scorePrecision([row({ caseId: 'H1', reviewerLabel: 'direct', reviewer: 'S' })], { developmentIds: ['D1'] })).toThrow(/not a development case/);
  });
});

describe('readSheet', () => {
  const head = SHEET_COLUMNS.join(',');

  it('reads a marked sheet, skipping the comment header', () => {
    const rows = readSheet(`# c\n${head}\nD1,i,R,direct,e,u,direct,Steve,hi\n`);
    expect(rows).toEqual([{ caseId: 'D1', idea: 'i', rival: 'R', label: 'direct', evidence: 'e', url: 'u', reviewerLabel: 'direct', reviewer: 'Steve', note: 'hi', line: 2 }]);
  });

  it('rejects a reviewer label it does not know, naming the row', () => {
    expect(() => readSheet(`${head}\nD1,i,R,direct,e,u,yes,S,\n`)).toThrow(/row 2.*"yes"/);
  });

  it('rejects a sheet with a column missing', () => {
    expect(() => readSheet('case_id,idea\nD1,i\n')).toThrow(/column/);
  });

  it('rejects a row listed with a label that is neither direct nor partial', () => {
    expect(() => readSheet(`${head}\nD1,i,R,maybe,e,u,,,\n`)).toThrow(/label/);
  });
});

describe('the commands', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'precision-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const io = () => {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, io: { stdout: (s: string) => void out.push(s), stderr: (s: string) => void err.push(s) } };
  };
  const deps = {
    loadRuns: () => results(),
    developmentIds: () => devIds,
    ruleText: () => '## How to apply it\n\n1. Do it.\n\n## Next\n',
  };

  it('writes the sheet to --out and refuses to overwrite it, so marks are never lost', () => {
    const out = join(dir, 'sub', 'sheet.csv');
    const a = io();
    expect(runSheet([dir, '--out', out], a.io, deps)).toBe(0);
    expect(existsSync(out)).toBe(true);
    expect(readFileSync(out, 'utf8')).toContain('case_id');
    const first = readFileSync(out, 'utf8');
    const b = io();
    expect(runSheet([dir, '--out', out], b.io, deps)).toBe(2);
    expect(b.err.join('')).toMatch(/already exists/);
    expect(readFileSync(out, 'utf8')).toBe(first);
    expect(runSheet([dir, '--out', out, '--force'], io().io, deps)).toBe(0);
  });

  it('exits 2 for a missing folder argument or a bad seed', () => {
    expect(runSheet([], io().io, deps)).toBe(2);
    expect(runSheet([dir, '--seed', 'x'], io().io, deps)).toBe(2);
    expect(runSheet([dir, '--count', '0'], io().io, deps)).toBe(2);
  });

  it('exits 1 with the reason when the folder holds too few development ideas', () => {
    const e = io();
    expect(runSheet([dir], e.io, { ...deps, loadRuns: () => new Map() })).toBe(1);
    expect(e.err.join('')).toMatch(/need 20/);
  });

  it('scores a marked sheet and writes the json', () => {
    const csv = join(dir, 'marked.csv');
    const head = SHEET_COLUMNS.join(',');
    writeFileSync(csv, `${head}\nD1,i,R,direct,e,u,direct,Steve,\nD2,i,Q,partial,e,v,correct-not-in-set,Steve,new\nD3,i,P,direct,e,w,not-relevant,Steve,\n`);
    const out = join(dir, 'p', 'score.json');
    const e = io();
    expect(runScore([csv, '--out', out], e.io, { developmentIds: () => devIds })).toBe(0);
    const json = JSON.parse(readFileSync(out, 'utf8')) as { precision: number; addToSet: unknown[] };
    expect(json.precision).toBeCloseTo(2 / 3);
    expect(json.addToSet).toHaveLength(1);
    const text = e.out.join('');
    expect(text).toMatch(/2 of 3/);
    expect(text).toMatch(/New|Q/);
  });

  it('exits 1 when nothing is marked and 2 for a bad sheet', () => {
    const csv = join(dir, 'blank.csv');
    writeFileSync(csv, `${SHEET_COLUMNS.join(',')}\nD1,i,R,direct,e,u,,,\n`);
    expect(runScore([csv], io().io, { developmentIds: () => devIds })).toBe(1);
    const bad = join(dir, 'bad.csv');
    writeFileSync(bad, 'nope\n');
    expect(runScore([bad], io().io, { developmentIds: () => devIds })).toBe(2);
    expect(runScore([], io().io, { developmentIds: () => devIds })).toBe(2);
    mkdirSync(join(dir, 'x'));
  });

  it('strips terminal control characters from page-derived text it prints', () => {
    const csv = join(dir, 'esc.csv');
    writeFileSync(csv, `${SHEET_COLUMNS.join(',')}\nD1,i,"Evil\u001b[31mName",direct,e,u,correct-not-in-set,S,"n\u0007ote"\n`);
    const e = io();
    runScore([csv], e.io, { developmentIds: () => devIds });
    // eslint-disable-next-line no-control-regex
    expect(e.out.join('')).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/);
  });

  it('strips bidi controls from text it prints', () => {
    const csv = join(dir, 'bidi.csv');
    writeFileSync(csv, `${SHEET_COLUMNS.join(',')}\nD1,i,"\u202eevil",direct,e,u,correct-not-in-set,S,"n\u2066ote"\n`);
    const e = io();
    runScore([csv], e.io, { developmentIds: () => devIds });
    expect(e.out.join('')).not.toMatch(/[\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/);
  });

  it('strips control and bidi characters from the sheet it writes and prints', () => {
    const dirty = results();
    const first = dirty.get('D1')?.[0];
    if (!first) throw new Error('no run');
    const r = first.report.direct[0];
    r.name = 'Evil\u001b]0;pwn\u0007Name';
    r.evidence = 'quote \u001b[2J\u202etext';
    r.url = 'http://x.example.com/\u001b[8m';
    first.report.idea = 'idea \u009b31m';
    const withDirty = { ...deps, loadRuns: () => dirty };
    const e = io();
    expect(runSheet(['/ignored', '--count', '30'], e.io, withDirty)).toBe(0);
    // eslint-disable-next-line no-control-regex
    expect(e.out.join('')).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/);
    const file = join(dir, 'sheet.csv');
    const e2 = io();
    runSheet(['/ignored', '--count', '30', '--out', file], e2.io, withDirty);
    // eslint-disable-next-line no-control-regex
    expect(readFileSync(file, 'utf8')).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/);
  });
});
