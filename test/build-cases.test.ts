import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ExcelJS from 'exceljs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildDraftCases,
  EXPECTED_LINKS,
  EXPECTED_SITES,
  linkCountReport,
  type LinkStats,
  readDraftCases,
} from '../benchmark/build-cases.js';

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

describe('readDraftCases', () => {
  it('counts link occurrences before per-row de-duplication, distinct links per row and distinct sites', async () => {
    const { drafts, stats } = await readDraftCases(xlsx);
    expect(drafts).toHaveLength(3);
    // Row L7-2 has 4 occurrences (projectionlab.com/pricing twice) but keeps 3; L7-3 has 1; L7-4 has 2.
    expect(stats.occurrences).toBe(7);
    expect(stats.distinctPerRow).toBe(6);
    // projectionlab.com, apps.apple.com, reddit.com, reviews.example, allot.example
    expect(stats.sites).toBe(5);
  });

  it('counts a site once across rows and treats a leading www. as the same site', async () => {
    const path = join(dir, 'sites.xlsx');
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Scored table');
    ws.addRow(['ID', 'Opportunity', 'Who has the problem', 'Gap: link']);
    ws.addRow(['A1', 'Idea one', 'People one', 'https://www.example.test/a https://EXAMPLE.test/b']);
    ws.addRow(['A2', 'Idea two', 'People two', 'https://example.test/a']);
    await wb.xlsx.writeFile(path);
    const { stats } = await readDraftCases(path);
    expect(stats).toEqual({ occurrences: 3, distinctPerRow: 3, sites: 1 });
  });

  it('counts a hyperlink cell whose text is the link itself once, not once for the text and once for the target', async () => {
    const path = join(dir, 'hyperlink.xlsx');
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Scored table');
    ws.addRow(['ID', 'Opportunity', 'Who has the problem', 'Gap: link']);
    const row = ws.addRow(['B1', 'Idea', 'People', '']);
    row.getCell(4).value = { text: 'https://same.example/page', hyperlink: 'https://same.example/page' };
    await wb.xlsx.writeFile(path);
    const { stats } = await readDraftCases(path);
    expect(stats).toEqual({ occurrences: 1, distinctPerRow: 1, sites: 1 });
  });

  it('counts a link repeated within one cell once, but the same link in two columns of a row twice', async () => {
    const path = join(dir, 'repeat.xlsx');
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Scored table');
    ws.addRow(['ID', 'Opportunity', 'Who has the problem', 'Gap: link', 'Spend: link']);
    ws.addRow(['C1', 'Idea', 'People', 'https://rep.example/x https://rep.example/x', 'https://rep.example/x']);
    await wb.xlsx.writeFile(path);
    const { stats } = await readDraftCases(path);
    expect(stats).toEqual({ occurrences: 2, distinctPerRow: 1, sites: 1 });
  });

  it('treats a trailing dot on a hostname as the same site', async () => {
    const path = join(dir, 'dot.xlsx');
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Scored table');
    ws.addRow(['ID', 'Opportunity', 'Who has the problem', 'Gap: link']);
    ws.addRow(['D1', 'Idea', 'People', 'https://dot.example./a https://dot.example/b']);
    await wb.xlsx.writeFile(path);
    const { stats } = await readDraftCases(path);
    expect(stats.sites).toBe(1);
  });

  it('keeps buildDraftCases returning just the drafts', async () => {
    const drafts = await buildDraftCases(xlsx);
    const { drafts: same } = await readDraftCases(xlsx);
    expect(drafts).toEqual(same);
  });
});

describe('linkCountReport', () => {
  const matching: LinkStats = { occurrences: EXPECTED_LINKS, distinctPerRow: 316, sites: EXPECTED_SITES };

  it('fails on zero link occurrences', () => {
    const report = linkCountReport({ occurrences: 0, distinctPerRow: 0, sites: 0 });
    expect(report.ok).toBe(false);
    expect(report.level).toBe('error');
  });

  it('reports occurrences against the spec, distinct links per row and sites together', () => {
    const { message } = linkCountReport(matching);
    expect(message).toContain(`${EXPECTED_LINKS} link occurrences in the evidence columns (spec: ${EXPECTED_LINKS})`);
    expect(message).toContain('316 distinct links kept (each link once per row)');
    expect(message).toContain(`${EXPECTED_SITES} distinct sites (spec: ${EXPECTED_SITES})`);
  });

  it('does not warn when occurrences and sites match, even though the distinct count differs', () => {
    const report = linkCountReport(matching);
    expect(report.ok).toBe(true);
    expect(report.level).toBe('info');
    expect(report.message).not.toMatch(/WARNING|ERROR/);
  });

  it('warns, without failing, when the occurrence count differs from the spec', () => {
    const report = linkCountReport({ ...matching, occurrences: EXPECTED_LINKS - 1 });
    expect(report.ok).toBe(true);
    expect(report.message).toMatch(/WARNING/);
    expect(report.level).toBe('warn');
    expect(report.message).toContain(`${EXPECTED_LINKS - 1} link occurrences`);
  });

  it('warns, without failing, when the site count differs from the spec', () => {
    const report = linkCountReport({ ...matching, sites: EXPECTED_SITES + 1 });
    expect(report.ok).toBe(true);
    expect(report.level).toBe('warn');
    expect(report.message).toMatch(/WARNING/);
  });
});
