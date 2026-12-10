import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ExcelJS from 'exceljs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDraftCases, EXPECTED_LINKS, linkCountReport } from '../benchmark/build-cases.js';

let dir: string;
let xlsx: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'build-cases-'));
  xlsx = join(dir, 'sample.xlsx');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Scored table');
  // Header names follow the real sheet: numeric score columns plus `<criterion>: evidence|label|link`.
  ws.addRow([
    'Spend',
    'Gap',
    'Opportunity',
    'Proven spend: evidence',
    'Proven spend: link',
    'Gap: evidence',
    'Gap: link',
    'Profile value: link',
    'Who has the problem',
    'Notes',
    'ID',
  ]);
  ws.addRow([
    2,
    1,
    'Retirement planning with built-in UK tax and pension rules',
    'ProjectionLab charges $9 a month, see https://projectionlab.com/pricing.',
    'https://apps.apple.com/gb/app/x/id123456789',
    'Thread: https://www.reddit.com/r/UKPersonalFinance/comments/abc (people ask for this)',
    '',
    'https://projectionlab.com/pricing',
    'UK do-it-yourself investors',
    'https://ignored.example/notes',
    'L7-2',
  ]);
  ws.addRow([
    1,
    2,
    'Rota planning for small care homes',
    { text: 'Review site', hyperlink: 'https://reviews.example/care-rota' },
    'No links here',
    '',
    '',
    '',
    'Care home managers',
    '',
    'L7-3',
  ]);
  const row4 = ws.addRow([1, 1, 'Allotment swap board', '', '', '', '', '', 'Allotment holders', '', 'L7-4']);
  row4.getCell(4).value = {
    richText: [{ text: 'See ' }, { text: 'https://allot.example/swap', font: { bold: true } }, { text: ', and more.' }],
  };
  row4.getCell(6).value = {
    formula: 'HYPERLINK("https://allot.example/gap","gap")',
    result: 'gap',
  };
  await wb.xlsx.writeFile(xlsx);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('buildDraftCases', () => {
  it('writes one draft per row with id, idea, audience and country gb', async () => {
    const drafts = await buildDraftCases(xlsx);
    expect(drafts).toHaveLength(3);
    expect(drafts.map((d) => d.id)).toEqual(['L7-2', 'L7-3', 'L7-4']);
    expect(drafts[0]).toMatchObject({
      idea: 'Retirement planning with built-in UK tax and pension rules',
      audience: 'UK do-it-yourself investors',
      country: 'gb',
      known_rivals: [],
    });
  });

  it('collects every http(s) link in the evidence cells, without trailing punctuation', async () => {
    const drafts = await buildDraftCases(xlsx);
    expect(drafts[0].evidence).toEqual([
      'https://projectionlab.com/pricing',
      'https://apps.apple.com/gb/app/x/id123456789',
      'https://www.reddit.com/r/UKPersonalFinance/comments/abc',
    ]);
    expect(drafts[0].evidence.filter((u) => u === 'https://projectionlab.com/pricing')).toHaveLength(1);
  });

  it('collects hyperlink cells, rich text and formula links, and leaves link-free rows empty', async () => {
    const drafts = await buildDraftCases(xlsx);
    expect(drafts[1].evidence).toEqual(['https://reviews.example/care-rota']);
    expect(drafts[2].evidence).toEqual(['https://allot.example/swap', 'https://allot.example/gap']);
  });

  it('reads the evidence and link columns but not the numeric score columns', async () => {
    const drafts = await buildDraftCases(xlsx);
    expect(drafts.every((d) => d.evidence.length > 0 || d.id === 'L7-3')).toBe(true);
    expect(drafts[0].evidence).toContain('https://apps.apple.com/gb/app/x/id123456789');
  });

  it('does not read links from columns that are not evidence columns', async () => {
    const drafts = await buildDraftCases(xlsx);
    expect(drafts.flatMap((d) => d.evidence)).not.toContain('https://ignored.example/notes');
  });

  it('fails clearly when the sheet is missing', async () => {
    await expect(buildDraftCases(xlsx, 'Nope')).rejects.toThrow(/Nope/);
  });
});

describe('linkCountReport', () => {
  it('fails on zero links', () => {
    expect(linkCountReport(0).ok).toBe(false);
  });

  it('warns, without failing, when the count differs from the spec', () => {
    const report = linkCountReport(EXPECTED_LINKS - 1);
    expect(report.ok).toBe(true);
    expect(report.message).toMatch(/WARNING/);
  });

  it('is quiet about a matching count', () => {
    expect(linkCountReport(EXPECTED_LINKS).message).not.toMatch(/WARNING|ERROR/);
  });
});
