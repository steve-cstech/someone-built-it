import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ExcelJS from 'exceljs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDraftCases } from '../benchmark/build-cases.js';

let dir: string;
let xlsx: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'build-cases-'));
  xlsx = join(dir, 'sample.xlsx');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Scored table');
  ws.addRow(['ID', 'Opportunity', 'Who has the problem', 'Proven spend', 'Gap', 'Notes']);
  ws.addRow([
    'L7-2',
    'Retirement planning with built-in UK tax and pension rules',
    'UK do-it-yourself investors',
    'ProjectionLab charges $9 a month, see https://projectionlab.com/pricing and https://apps.apple.com/gb/app/x/id123456789.',
    'Thread: https://www.reddit.com/r/UKPersonalFinance/comments/abc (people ask for this)',
    'https://ignored.example/notes',
  ]);
  ws.addRow([
    'L7-3',
    'Rota planning for small care homes',
    'Care home managers',
    { text: 'Review site', hyperlink: 'https://reviews.example/care-rota' },
    'No links here',
    '',
  ]);
  const row4 = ws.addRow(['L7-4', 'Allotment swap board', 'Allotment holders', '', '', '']);
  row4.getCell(4).value = {
    richText: [{ text: 'See ' }, { text: 'https://allot.example/swap', font: { bold: true } }, { text: ', and more.' }],
  };
  row4.getCell(5).value = {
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
  });

  it('collects hyperlink cells, rich text and formula links, and leaves link-free rows empty', async () => {
    const drafts = await buildDraftCases(xlsx);
    expect(drafts[1].evidence).toEqual(['https://reviews.example/care-rota']);
    expect(drafts[2].evidence).toEqual(['https://allot.example/swap', 'https://allot.example/gap']);
  });

  it('does not read links from columns that are not evidence columns', async () => {
    const drafts = await buildDraftCases(xlsx);
    expect(drafts.flatMap((d) => d.evidence)).not.toContain('https://ignored.example/notes');
  });

  it('fails clearly when the sheet is missing', async () => {
    await expect(buildDraftCases(xlsx, 'Nope')).rejects.toThrow(/Nope/);
  });
});
