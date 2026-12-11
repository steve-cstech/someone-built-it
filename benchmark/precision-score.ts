import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { sameRival } from '../src/match.js';
import { stripDisplayControls } from '../src/report/markdown.js';
import { loadSplit } from './cases.js';
import { SHEET_COLUMNS, parseCsv, type SheetIo } from './precision-sheet.js';

/** What a reviewer may write in `reviewer_label`. `correct-not-in-set`: the listed label is right and the rival is missing from the known set. */
export const REVIEWER_LABELS = ['direct', 'partial', 'not-relevant', 'correct-not-in-set'] as const;
export type ReviewerLabel = (typeof REVIEWER_LABELS)[number];

export interface SheetRow {
  caseId: string;
  idea: string;
  rival: string;
  /** The tool's label for the rival. */
  label: string;
  evidence: string;
  url: string;
  /** The reviewer's label, trimmed and lower-cased; empty when the row is unmarked. */
  reviewerLabel: string;
  reviewer: string;
  note: string;
  /** The row's number in the sheet's data rows, counting from 1 at the header. */
  line: number;
}

/** Reads a precision sheet; throws, naming the row, on a label it does not know. */
export function readSheet(text: string): SheetRow[] {
  const { header, records } = parseCsv(text);
  const missing = SHEET_COLUMNS.filter((c) => !header.includes(c));
  if (missing.length > 0) throw new Error(`the sheet has no ${missing.join(', ')} column`);
  const at = (rec: string[], name: (typeof SHEET_COLUMNS)[number]): string => rec[header.indexOf(name)] ?? '';
  return records.map((rec, i) => {
    const line = i + 2;
    const label = at(rec, 'label').trim().toLowerCase();
    if (label !== 'direct' && label !== 'partial') throw new Error(`row ${line}: label "${label}" is neither direct nor partial`);
    const reviewerLabel = at(rec, 'reviewer_label').trim().toLowerCase();
    if (reviewerLabel !== '' && !(REVIEWER_LABELS as readonly string[]).includes(reviewerLabel)) {
      throw new Error(`row ${line}: reviewer_label "${reviewerLabel}" is not one of ${REVIEWER_LABELS.join(', ')}`);
    }
    return {
      caseId: at(rec, 'case_id').trim(),
      idea: at(rec, 'idea'),
      rival: at(rec, 'rival'),
      label,
      evidence: at(rec, 'evidence'),
      url: at(rec, 'url'),
      reviewerLabel,
      reviewer: at(rec, 'reviewer').trim(),
      note: at(rec, 'note'),
      line,
    };
  });
}

export interface Tally {
  marked: number;
  agreed: number;
  /** agreed / marked; null when nothing is marked. */
  precision: number | null;
}

export interface MarkedRow {
  line: number;
  caseId: string;
  rival: string;
  label: string;
  reviewerLabel: string;
  agrees: boolean;
}

export interface AddToSet {
  caseId: string;
  rival: string;
  url: string;
  reviewer: string;
  note: string;
}

export interface PrecisionResult extends Tally {
  rows: number;
  unmarked: number;
  ideasMarked: number;
  /** The reviewer whose rows give the headline figure: the one who marked the most rows (the first in the sheet on a tie). */
  primaryReviewer: string | null;
  byLabel: { direct: Tally; partial: Tally };
  /** Every other reviewer, apart from the headline figure, with the rows they marked. */
  secondReviewers: (Tally & { reviewer: string; rows: MarkedRow[] })[];
  /** Rivals both the primary and another reviewer marked: how many, and on how many the two gave the same label. */
  agreement: { overlap: number; same: number } | null;
  /** Rows marked `correct-not-in-set`, once per rival, for adding to the set with source `precision-check`. */
  addToSet: AddToSet[];
  warnings: string[];
}

const UNNAMED = '(not named)';

/** A reviewer name as a key: trimmed, spaces collapsed, lower-cased, so "Steve" and " steve " are one person. */
const reviewerKey = (name: string): string => name.trim().replace(/\s+/g, ' ').toLowerCase();

/** The label the reviewer settled on: `correct-not-in-set` means the tool's own label was right. */
const effective = (r: SheetRow): string => (r.reviewerLabel === 'correct-not-in-set' ? r.label : r.reviewerLabel);
const agrees = (r: SheetRow): boolean => r.reviewerLabel === r.label || r.reviewerLabel === 'correct-not-in-set';

function tally(rows: SheetRow[]): Tally {
  const agreed = rows.filter(agrees).length;
  return { marked: rows.length, agreed, precision: rows.length === 0 ? null : agreed / rows.length };
}

const markedRow = (r: SheetRow): MarkedRow => ({ line: r.line, caseId: r.caseId, rival: r.rival, label: r.label, reviewerLabel: r.reviewerLabel, agrees: agrees(r) });

/**
 * Precision = rows where the reviewer's label is the tool's label (or `correct-not-in-set`) divided by rows marked.
 * Unmarked rows are left out of both. With more than one reviewer, the headline is the primary reviewer's rows alone,
 * so a rival two people marked is not counted twice, and the others are listed apart.
 */
export function scorePrecision(input: SheetRow[], opts: { developmentIds?: string[] } = {}): PrecisionResult {
  const rows = input.map((r) => ({ ...r, label: r.label.trim().toLowerCase(), reviewerLabel: r.reviewerLabel.trim().toLowerCase(), reviewer: r.reviewer.trim() }));
  if (opts.developmentIds) {
    const dev = new Set(opts.developmentIds);
    const bad = rows.find((r) => !dev.has(r.caseId));
    if (bad) throw new Error(`row ${bad.line}: case id "${bad.caseId}" is not a development case; precision sheets draw only from development ids`);
  }
  const marked = rows.filter((r) => r.reviewerLabel !== '');
  const warnings: string[] = [];
  // One person is one key, whatever their case or spacing; the spelling shown is the first one in the sheet.
  const spellings = new Map<string, Set<string>>();
  const named = marked.map((r) => {
    const shown = r.reviewer.replace(/\s+/g, ' ');
    if (shown === '') return { ...r, reviewer: UNNAMED };
    const key = reviewerKey(shown);
    const seen = spellings.get(key) ?? new Set<string>();
    seen.add(shown);
    spellings.set(key, seen);
    return { ...r, reviewer: key };
  });
  const display = (key: string): string => (key === UNNAMED ? UNNAMED : [...(spellings.get(key) ?? [key])][0] ?? key);
  if (named.some((r) => r.reviewer === UNNAMED)) warnings.push(`some marked rows have no reviewer name; they are grouped as "${UNNAMED}"`);
  for (const seen of spellings.values()) {
    if (seen.size > 1) warnings.push(`reviewer names that differ only by case or spacing are counted as one person: ${[...seen].map((n) => `"${n}"`).join(', ')}`);
  }

  const counts = new Map<string, number>();
  for (const r of named) counts.set(r.reviewer, (counts.get(r.reviewer) ?? 0) + 1);
  // Map keeps insertion order, so a tie goes to the reviewer who appears first.
  let primary: string | null = null;
  for (const [name, n] of counts) if (primary === null || n > (counts.get(primary) ?? 0)) primary = name;

  const primaryRows = named.filter((r) => r.reviewer === primary);
  const others = [...counts.keys()].filter((n) => n !== primary);

  let overlap = 0;
  let same = 0;
  for (const name of others) {
    let shared = 0;
    for (const o of named.filter((r) => r.reviewer === name)) {
      const mine = primaryRows.find((p) => p.caseId === o.caseId && sameRival({ name: p.rival, url: p.url }, { name: o.rival, url: o.url }));
      if (!mine) continue;
      shared += 1;
      overlap += 1;
      if (effective(mine) === effective(o)) same += 1;
    }
    if (shared === 0) {
      warnings.push(`reviewer "${display(name)}" marked no rival in common with "${display(primary ?? '')}", so their rows are not in the headline figure; check they are not the same person under another name`);
    }
  }

  const addToSet: AddToSet[] = [];
  for (const r of named.filter((x) => x.reviewerLabel === 'correct-not-in-set')) {
    if (addToSet.some((a) => a.caseId === r.caseId && sameRival({ name: a.rival, url: a.url }, { name: r.rival, url: r.url }))) continue;
    addToSet.push({ caseId: r.caseId, rival: r.rival, url: r.url, reviewer: display(r.reviewer), note: r.note });
  }

  return {
    rows: rows.length,
    unmarked: rows.length - marked.length,
    ...tally(primaryRows),
    ideasMarked: new Set(primaryRows.map((r) => r.caseId)).size,
    primaryReviewer: primary === null ? null : display(primary),
    byLabel: { direct: tally(primaryRows.filter((r) => r.label === 'direct')), partial: tally(primaryRows.filter((r) => r.label === 'partial')) },
    secondReviewers: others.map((name) => {
      const mine = named.filter((r) => r.reviewer === name);
      return { reviewer: display(name), ...tally(mine), rows: mine.map(markedRow) };
    }),
    agreement: others.length > 0 ? { overlap, same } : null,
    addToSet,
    warnings,
  };
}

/** Text from a page or a model, made safe to print: whitespace is collapsed, then control and bidi characters (the set src/report/markdown.ts strips) are removed. */
const plain = (s: string): string => stripDisplayControls(s.replace(/\s+/g, ' ')).trim();

const pct = (x: number | null): string => (x === null ? 'n/a' : `${(x * 100).toFixed(0)}%`);
const frac = (t: Tally): string => `${t.agreed} of ${t.marked} (${pct(t.precision)})`;

export function renderPrecision(r: PrecisionResult): string {
  const lines: string[] = [];
  if (r.marked === 0) {
    lines.push(`No rows are marked (${r.rows} rows in the sheet), so there is no precision figure.`);
  } else {
    lines.push(`Precision: ${frac(r)} rows agree with the tool's label, over ${r.ideasMarked} idea${r.ideasMarked === 1 ? '' : 's'} (reviewer ${plain(r.primaryReviewer ?? '')}).`);
    lines.push(`  direct rows: ${frac(r.byLabel.direct)}; partial rows: ${frac(r.byLabel.partial)}`);
    lines.push(`  ${r.unmarked} of ${r.rows} rows unmarked and left out. A small sample: treat the figure as a rough guide.`);
  }
  for (const s of r.secondReviewers) {
    lines.push(`Second reviewer ${plain(s.reviewer)}, listed apart from the figure: ${frac(s)}`);
    for (const m of s.rows) lines.push(`  row ${m.line} ${plain(m.caseId)} ${plain(m.rival)}: tool ${m.label}, reviewer ${m.reviewerLabel}${m.agrees ? '' : ' (differs)'}`);
  }
  if (r.agreement) lines.push(`Where two reviewers marked the same rival: ${r.agreement.same} of ${r.agreement.overlap} gave the same label.`);
  if (r.addToSet.length > 0) {
    lines.push(`Correct rivals missing from the set (${r.addToSet.length}), to add with source 'precision-check' after check-links.ts:`);
    for (const a of r.addToSet) lines.push(`  ${plain(a.caseId)} | ${plain(a.rival)} | ${plain(a.url)}${a.note ? ` | ${plain(a.note)}` : ''}`);
  }
  for (const w of r.warnings) lines.push(`Warning: ${w}`);
  return lines.join('\n') + '\n';
}

export interface ScoreDeps {
  developmentIds(): string[];
}

const USAGE = 'usage: precision-score.ts <marked sheet.csv> [--out <file.json>]';

/** Returns the exit code: 0 scored, 1 nothing marked, 2 bad arguments or a bad sheet. */
export function runScore(argv: string[], io: SheetIo, deps: ScoreDeps): number {
  let values: { out?: string };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({ args: argv, options: { out: { type: 'string' } }, allowPositionals: true }));
  } catch (err) {
    io.stderr(`precision-score: ${err instanceof Error ? err.message : String(err)}\n${USAGE}\n`);
    return 2;
  }
  const file = positionals[0];
  if (!file || positionals.length > 1) {
    io.stderr(`${USAGE}\n`);
    return 2;
  }
  let result: PrecisionResult;
  try {
    result = scorePrecision(readSheet(readFileSync(resolve(file), 'utf8')), { developmentIds: deps.developmentIds() });
  } catch (err) {
    io.stderr(`precision-score: ${plain(err instanceof Error ? err.message : String(err))}\n`);
    return 2;
  }
  io.stdout(renderPrecision(result));
  if (values.out) {
    const out = resolve(values.out);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
  }
  return result.marked === 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const code = runScore(
    process.argv.slice(2),
    { stdout: (s) => void process.stdout.write(s), stderr: (s) => void process.stderr.write(s) },
    // Only the development side of the split is used.
    { developmentIds: () => loadSplit().development },
  );
  process.stdout.write('', () => process.exit(code));
}
