import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { packagePath } from '../src/paths.js';
import { stripDisplayControls } from '../src/report/markdown.js';
import type { Rival, RunResult } from '../src/types.js';
import { loadSplit } from './cases.js';
import { loadRuns } from './score.js';
import { DEFAULT_SEED, mulberry32 } from './split.js';

/** The columns of a precision sheet, in order. The last three are filled in by the reviewer. */
export const SHEET_COLUMNS = ['case_id', 'idea', 'rival', 'label', 'evidence', 'url', 'reviewer_label', 'reviewer', 'note'] as const;

export const DEFAULT_IDEAS = 20;

/** `count` distinct ids, chosen by a seeded shuffle of the sorted ids, so the choice is the same on every machine. */
export function chooseIdeas(ids: string[], count: number, seed: number): string[] {
  if (ids.length < count) throw new Error(`chooseIdeas: only ${ids.length} ids, need ${count}`);
  const shuffled = [...new Set(ids)].sort();
  const random = mulberry32(seed);
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled.slice(0, count).sort();
}

/** Characters that make a spreadsheet read a cell as a formula, plus the quote mark that guards them. */
const GUARDED = /^['=+\-@\t\r]/;
const GUARDED_CELL = /^'['=+\-@\t\r]/;

/** A value as it is written to a cell: a leading quote mark defuses a formula, and a value that starts with a quote mark gets one more so it reads back exactly. */
function guard(value: string): string {
  return GUARDED.test(value) ? `'${value}` : value;
}

function unguard(cell: string): string {
  return GUARDED_CELL.test(cell) ? cell.slice(1) : cell;
}

function quote(cell: string): string {
  return /[",\r\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
}

/** A CSV text: `comment` as `#` lines, the header, then the rows. Values are guarded against formula injection when opened in a spreadsheet. */
export function toCsv(header: string[], rows: string[][], comment: string): string {
  const lines = comment === '' ? [] : comment.split('\n').map((l) => (l === '' ? '#' : `# ${l}`));
  lines.push(header.join(','));
  for (const row of rows) lines.push(row.map((c) => quote(guard(c))).join(','));
  return lines.join('\n') + '\n';
}

/**
 * Reads a sheet written by `toCsv` or saved again by a spreadsheet: a byte-order mark, CRLF line endings, quoted commas,
 * quotes and newlines. Lines that start with `#` before a record begins are comments. Blank lines are skipped.
 */
export function parseCsv(text: string): { header: string[]; records: string[][] } {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const all: string[][] = [];
  let record: string[] = [];
  let field = '';
  let quoted = false;
  let atStart = true; // nothing yet in this record
  const endRecord = (): void => {
    record.push(field);
    if (!(record.length === 1 && record[0] === '')) all.push(record);
    record = [];
    field = '';
    atStart = true;
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (atStart && ch === '#') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    atStart = false;
    if (ch === '"' && field === '') quoted = true;
    else if (ch === ',') {
      record.push(field);
      field = '';
    } else if (ch === '\n') endRecord();
    else if (ch === '\r' && src[i + 1] === '\n') continue;
    else field += ch;
  }
  if (quoted) throw new Error('the sheet has a quoted cell that never closes');
  if (!atStart || field !== '' || record.length > 0) endRecord();
  const [header, ...records] = all;
  return { header: header ?? [], records: records.map((r) => r.map(unguard)) };
}

/** The numbered steps of the rival rule, which the reviewer follows when marking a row. */
export function checklistFrom(ruleText: string): string {
  const section = /^## How to apply it\s*$/m.exec(ruleText);
  if (!section) throw new Error('docs/rival-rule.md has no "How to apply it" section');
  return (ruleText.slice(section.index + section[0].length).split(/^## /m)[0] ?? '').trim();
}

/** Page or model text for a cell: one line, with terminal and bidi control characters removed. */
const oneLine = (s: string): string => stripDisplayControls(s.replace(/\s+/g, ' ')).trim();

function listed(run: RunResult | undefined): Rival[] {
  return run ? [...run.report.direct, ...run.report.partial] : [];
}

export interface SheetOptions {
  /** The only ids a sheet may draw from (the development split). */
  developmentIds: string[];
  seed: number;
  count: number;
  /** The rule's steps (`checklistFrom` of docs/rival-rule.md); they head the sheet as comment lines. */
  checklist: string;
}

export interface Sheet {
  csv: string;
  ideas: number;
  rows: number;
  /** Case ids in the results folder that are not development ids; their runs were not read. */
  excludedIds: number;
}

/**
 * The sheet: `count` development ideas picked at random (among those whose first run lists at least one rival), and one
 * row per rival that run listed. Ids outside `developmentIds` are never read, whatever the folder holds.
 */
export function buildSheet(runs: Map<string, RunResult[]>, opts: SheetOptions): Sheet {
  const dev = new Set(opts.developmentIds);
  const excludedIds = [...runs.keys()].filter((id) => !dev.has(id)).length;
  const eligible = [...runs.keys()].filter((id) => dev.has(id) && listed(runs.get(id)?.[0]).length > 0);
  if (eligible.length < opts.count) {
    throw new Error(`only ${eligible.length} development ideas have a listed rival in the results folder; need ${opts.count}`);
  }
  const chosen = chooseIdeas(eligible, opts.count, opts.seed);
  const rows: string[][] = [];
  for (const id of chosen) {
    const run = runs.get(id)?.[0];
    for (const r of listed(run)) rows.push([id, oneLine(run?.report.idea ?? ''), oneLine(r.name), r.label, oneLine(r.evidence), oneLine(r.url), '', '', '']);
  }
  const comment = [
    'Precision sheet. For each row, follow the steps below and write your own label in reviewer_label:',
    'direct, partial or not-relevant. Write correct-not-in-set when the tool\'s label is right and you believe the rival',
    'is missing from the known set (a rival already in the set is removed when it is added). Put your name in reviewer.',
    'Leave a row blank to leave it out of the figure. Rows come from the first run of each idea.',
    '',
    'The rule (docs/rival-rule.md), how to apply it:',
    opts.checklist,
  ].join('\n');
  return { csv: toCsv([...SHEET_COLUMNS], rows, comment), ideas: chosen.length, rows: rows.length, excludedIds };
}

export interface SheetIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

export interface SheetDeps {
  loadRuns(dir: string): Map<string, RunResult[]>;
  developmentIds(): string[];
  ruleText(): string;
}

const USAGE = 'usage: precision-sheet.ts <results dir> [--seed n] [--count n] [--out <file>] [--force]';

/** Returns the exit code: 0 written, 1 could not build, 2 bad arguments or an existing file. */
export function runSheet(argv: string[], io: SheetIo, deps: SheetDeps): number {
  let values: { seed?: string; count?: string; out?: string; force?: boolean };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      options: { seed: { type: 'string' }, count: { type: 'string' }, out: { type: 'string' }, force: { type: 'boolean' } },
      allowPositionals: true,
    }));
  } catch (err) {
    io.stderr(`precision-sheet: ${err instanceof Error ? err.message : String(err)}\n${USAGE}\n`);
    return 2;
  }
  const dir = positionals[0];
  if (!dir || positionals.length > 1) {
    io.stderr(`${USAGE}\n`);
    return 2;
  }
  const seedText = values.seed ?? String(DEFAULT_SEED);
  const countText = values.count ?? String(DEFAULT_IDEAS);
  if (!/^\d+$/.test(seedText)) {
    io.stderr('precision-sheet: --seed must be a whole number\n');
    return 2;
  }
  if (!/^\d+$/.test(countText) || Number(countText) < 1) {
    io.stderr('precision-sheet: --count must be a whole number of at least 1\n');
    return 2;
  }
  const out = values.out ? resolve(values.out) : undefined;
  // A marked sheet is hours of a person's work; never replace one by accident.
  if (out && existsSync(out) && !values.force) {
    io.stderr(`precision-sheet: ${values.out} already exists, and may hold marks. Choose another --out, or pass --force to replace it.\n`);
    return 2;
  }
  let sheet: Sheet;
  try {
    sheet = buildSheet(deps.loadRuns(resolve(dir)), {
      developmentIds: deps.developmentIds(),
      seed: Number(seedText),
      count: Number(countText),
      checklist: checklistFrom(deps.ruleText()),
    });
  } catch (err) {
    io.stderr(`precision-sheet: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
  if (out) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, sheet.csv);
    io.stdout(`Wrote ${sheet.rows} rows for ${sheet.ideas} development ideas to ${values.out} (seed ${seedText}).\n`);
  } else {
    io.stdout(sheet.csv);
  }
  if (sheet.excludedIds > 0) {
    io.stderr(`Left out ${sheet.excludedIds} case${sheet.excludedIds === 1 ? '' : 's'} in the folder that are not development cases.\n`);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const code = runSheet(
    process.argv.slice(2),
    { stdout: (s) => void process.stdout.write(s), stderr: (s) => void process.stderr.write(s) },
    {
      loadRuns,
      // Only the development side of the split is used; the held-back ids are never passed on.
      developmentIds: () => loadSplit().development,
      ruleText: () => readFileSync(packagePath('docs/rival-rule.md'), 'utf8'),
    },
  );
  process.stdout.write('', () => process.exit(code));
}
