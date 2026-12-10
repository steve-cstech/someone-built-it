import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import ExcelJS from 'exceljs';
import { packagePath } from '../src/paths.js';
import { type DraftCase, writeDrafts } from './cases.js';

const URL_PATTERN = /https?:\/\/[^\s<>"'`)\]]+/g;
const TRAILING_PUNCTUATION = /[.,;:!?]+$/;

const ID_COLUMN = 'ID';
const IDEA_COLUMN = 'Opportunity';
const AUDIENCE_COLUMN = 'Who has the problem';
/**
 * Columns whose links are kept as evidence for the rival proposal pass. The real sheet has, for each
 * criterion, `<criterion>: evidence`, `<criterion>: label` and `<criterion>: link` columns (the plain
 * `Spend` and `Gap` columns are numeric scores, not evidence).
 */
export const EVIDENCE_HEADER = /^.+: (evidence|link)$/;
/** The link count the spec reports for the real spreadsheet (across 104 sites). */
export const EXPECTED_LINKS = 493;

/** Says whether a link count is acceptable; zero is a failure, any other mismatch is a warning. */
export function linkCountReport(count: number): { ok: boolean; message: string } {
  if (count === 0) return { ok: false, message: 'ERROR: 0 evidence links found; the evidence columns are wrong.' };
  if (count !== EXPECTED_LINKS) {
    return { ok: true, message: `WARNING: ${count} evidence links found, the spec says ${EXPECTED_LINKS}.` };
  }
  return { ok: true, message: `Link count matches the spec (${EXPECTED_LINKS}).` };
}

function linksIn(text: string): string[] {
  return (text.match(URL_PATTERN) ?? []).map((u) => u.replace(TRAILING_PUNCTUATION, ''));
}

/** Text of a cell plus its hyperlink target and, for formulas, the formula text. */
function cellLinks(cell: ExcelJS.Cell): string[] {
  const value = cell.value;
  const parts: string[] = [cell.text];
  if (cell.hyperlink) parts.push(cell.hyperlink);
  if (value && typeof value === 'object' && 'formula' in value && typeof value.formula === 'string') {
    parts.push(value.formula);
  }
  return parts.flatMap(linksIn);
}

function plainText(cell: ExcelJS.Cell): string {
  return cell.text.trim();
}

function findHeaderRow(ws: ExcelJS.Worksheet): ExcelJS.Row {
  const last = Math.min(ws.rowCount, 10);
  for (let r = 1; r <= last; r++) {
    const labels = ws.getRow(r).values as unknown[];
    const names = labels.map((v) => String(v ?? '').trim());
    if (names.includes(ID_COLUMN) && names.includes(IDEA_COLUMN)) return ws.getRow(r);
  }
  throw new Error(`Could not find a header row with "${ID_COLUMN}" and "${IDEA_COLUMN}" in the first 10 rows`);
}

export async function buildDraftCases(xlsxPath: string, sheet = 'Scored table'): Promise<DraftCase[]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(xlsxPath);
  const ws = wb.getWorksheet(sheet);
  if (!ws) throw new Error(`Sheet "${sheet}" not found in ${xlsxPath}`);

  const header = findHeaderRow(ws);
  const columns = new Map<string, number>();
  header.eachCell((cell, col) => columns.set(cell.text.trim(), col));

  const need = (name: string): number => {
    const col = columns.get(name);
    if (col === undefined) throw new Error(`Column "${name}" not found in sheet "${sheet}"`);
    return col;
  };
  const idCol = need(ID_COLUMN);
  const ideaCol = need(IDEA_COLUMN);
  const audienceCol = need(AUDIENCE_COLUMN);
  const evidenceCols = [...columns].filter(([name]) => EVIDENCE_HEADER.test(name)).map(([, col]) => col);
  if (evidenceCols.length === 0) {
    throw new Error(`No evidence columns (headers matching ${EVIDENCE_HEADER}) found in sheet "${sheet}"`);
  }

  const drafts: DraftCase[] = [];
  for (let r = header.number + 1; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const id = plainText(row.getCell(idCol));
    if (id === '') continue;
    const evidence = [...new Set(evidenceCols.flatMap((col) => cellLinks(row.getCell(col))))];
    drafts.push({
      id,
      idea: plainText(row.getCell(ideaCol)),
      audience: plainText(row.getCell(audienceCol)),
      country: 'gb',
      known_rivals: [],
      evidence,
    });
  }
  return drafts;
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: { out: { type: 'string', default: packagePath('benchmark/drafts.jsonl') } },
    allowPositionals: true,
  });
  const xlsx = positionals[0];
  if (!xlsx) {
    console.error('Usage: npx tsx benchmark/build-cases.ts <xlsx> --out benchmark/drafts.jsonl');
    process.exit(2);
  }
  const drafts = await buildDraftCases(resolve(xlsx));
  writeDrafts(resolve(values.out), drafts);
  const links = drafts.reduce((n, d) => n + d.evidence.length, 0);
  console.log(`${drafts.length} drafts written to ${values.out}; ${links} evidence links found.`);
  const report = linkCountReport(links);
  if (report.ok) {
    console.warn(report.message);
  } else {
    console.error(report.message);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
