import { normaliseDomain } from '../match.js';
import type { Earning, Report, Rival, Unchecked } from '../types.js';

const NONE = 'none found in the sources checked';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** 2026-12-10 -> 10 Dec 2026. Anything that is not an ISO date is shown as given. */
function longDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  const month = m ? MONTHS[Number(m[2]) - 1] : undefined;
  return m && month ? `${Number(m[3])} ${month} ${m[1]}` : iso;
}

/**
 * Terminal and display controls: C0 and C1 control characters (ESC, BEL, CSI) and DEL, then the bidi controls that can
 * reverse or hide text (ALM, LRM and RLM, the embeddings and overrides U+202A to U+202E, the isolates U+2066 to U+2069).
 * The CLI prints the report to a terminal, where ESC starts a title change, a screen clear or a hyperlink.
 * Whitespace is collapsed first, so tab and newline are already single spaces by the time this runs.
 */
// eslint-disable-next-line no-control-regex
const DISPLAY_CONTROLS = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Text with the terminal and display controls above removed (not replaced), for output that is not markdown. */
export function stripDisplayControls(text: string): string {
  return text.replace(DISPLAY_CONTROLS, '');
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').replace(DISPLAY_CONTROLS, '').trim();
}

/**
 * Free text from a page or the model, as one line with markdown syntax and HTML made literal.
 * Without this a page could smuggle a clickable link, emphasis or raw HTML into the report. The backslash is escaped
 * so it cannot cancel the escape after it, `<` `>` so no tag survives, and `&` so a typed "&lt;" is shown as typed
 * and not decoded into "<" by the viewer.
 * A viewer that auto-links plain text (GitHub does) turns "https://x", "www.x" and "a@b" into links. Each trigger
 * ("://", "www." and "@") is backslash-escaped too, so an address the run never opened is not clickable.
 */
function text(value: string | undefined): string {
  return escapeFree(oneLine(value ?? ''));
}

/** The escaping of `text`, for a string that is already one line with controls removed. */
function escapeFree(line: string): string {
  return line
    .replace(/[\\[\]<>&`*_|~]/g, '\\$&')
    .replace(/:\/\//g, ':\\/\\/')
    .replace(/www\./gi, (m) => `${m.slice(0, 3)}\\.`)
    .replace(/@/g, '\\@');
}

/**
 * A scheme address in free text. It stops at whitespace, parentheses (so "Name (url)" keeps its wrapper outside),
 * backticks (so it cannot close its own code span) and angle brackets.
 */
const ADDRESS = /([a-z][a-z0-9+.-]*:\/\/[^\s()<>`]+)/gi;

/**
 * Like `text`, but each address is shown as a code span instead of backslash-escaped, so it reads as typed in a
 * terminal. A GFM viewer neither links nor interprets anything inside a code span, so it is still not clickable.
 */
function addressesAsCode(value: string): string {
  return oneLine(value)
    .split(ADDRESS)
    .map((part, i) => (i % 2 === 1 ? `\`${part}\`` : escapeFree(part)))
    .join('');
}

/** One table cell: a single line with markdown and pipes escaped. */
function cell(value: string | undefined): string {
  return text(value);
}

/** The address as a markdown link target, or undefined unless it is a plain http or https address. */
function safeHref(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  return parsed.href
    .replace(/\s/g, '%20')
    .replace(/\\/g, '%5C')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/\|/g, '%7C')
    .replace(/</g, '%3C')
    .replace(/>/g, '%3E');
}

/** A link for an http or https address; anything else (javascript:, data:, a relative or unparseable address) is the escaped label alone. */
function link(label: string, url: string): string {
  const href = safeHref(url);
  return href === undefined ? text(label) : `[${text(label)}](${href})`;
}

function pageLink(url: string): string {
  return link(normaliseDomain(url), url);
}

function yesNo(value: boolean | undefined): string {
  return value === undefined ? '' : value ? 'Yes' : 'No';
}

function directTable(rivals: Rival[]): string[] {
  return [
    '| Name | Based | Price | Free tier | Evidence |',
    '| --- | --- | --- | --- | --- |',
    ...rivals.map(
      (r) =>
        `| ${cell(r.name)} | ${cell(r.facts.based)} | ${cell(r.facts.price)} | ${yesNo(r.facts.freeTier)} | ${cell(`“${r.evidence}”`)} ${pageLink(r.url)} |`,
    ),
  ];
}

function partialTable(rivals: Rival[]): string[] {
  return [
    '| Name | Overlap | Evidence |',
    '| --- | --- | --- |',
    ...rivals.map((r) => `| ${cell(r.name)} | ${cell(r.evidence)} | ${pageLink(r.url)} |`),
  ];
}

/** `- <who>: <kind> revenue of <amount> (<verifier>, team of N) <link>`; the parenthesis holds only what the page gave. */
/** When the earnings search did not run, the section says so and why, rather than "none found". */
function earningsNotRun(r: Report): string | undefined {
  const skipped = r.unchecked.find((u) => u.what === 'earnings search' && u.reason.startsWith('not run'));
  return skipped ? `Not checked: the earnings search ${text(skipped.reason)}.` : undefined;
}

/** Candidates past the page cap beyond this many are summarised in one line; report.json keeps every entry. */
const CAPPED_SHOWN = 10;
const CAP_REASON = 'not opened: --max-pages cap reached';

function uncheckedLines(unchecked: Unchecked[]): string[] {
  const line = (x: Unchecked): string => `- ${addressesAsCode(x.what)}: ${text(x.reason)}`;
  const capped = unchecked.filter((x) => x.reason === CAP_REASON);
  const other = unchecked.filter((x) => x.reason !== CAP_REASON);
  const more = capped.length - CAPPED_SHOWN;
  return [
    ...other.map(line),
    ...capped.slice(0, CAPPED_SHOWN).map(line),
    ...(more > 0 ? [`- ${more} more candidates were not opened: --max-pages cap reached (all are listed in report.json)`] : []),
  ];
}

function earningLine(e: Earning): string {
  const notes = [e.kind === 'verified' ? text(e.verifier) : '', e.teamSize === undefined ? '' : `team of ${e.teamSize}`].filter(Boolean);
  const figure = e.amount ? `revenue of ${text(e.amount)}` : 'revenue (figure not stated on the page)';
  return `- ${text(e.who)}: ${e.kind} ${figure}${notes.length ? ` (${notes.join(', ')})` : ''} ${link('page', e.url)}`;
}

function flagList(r: Report): string[] {
  return [
    r.flags.freeIncumbent && 'Free incumbent',
    r.flags.someoneSmallEarns && 'Someone small earns',
    r.flags.lowConfidence && 'Low confidence',
  ].filter((n): n is string => typeof n === 'string');
}

export function renderMarkdown(r: Report): string {
  const u = r.understood;
  const t = r.thresholds;
  const flags = flagList(r);
  const lines: string[] = [
    `# Has someone built it? ${text(r.idea)} (${r.country.toUpperCase()})`,
    '',
    `Verdict: ${r.verdict}`,
    ...(flags.length ? [`Flags: ${flags.join(', ')}`] : []),
    `Checked ${text(longDate(r.checkedOn))} · ${r.pagesOpened} pages opened · ${r.sourcesUnavailable.length} sources unavailable`,
    `Understood as: ${text(u.job)} · for ${text(u.audience)} · ${text(u.where)} · ${text(u.platform)}`,
    '',
    `## Direct rivals (${r.direct.length})`,
    '',
    ...(r.direct.length ? directTable(r.direct) : [NONE]),
    '',
    `## Partial rivals (${r.partial.length})`,
    '',
    ...(r.partial.length ? partialTable(r.partial) : [NONE]),
    '',
    '## Does anyone small earn from this?',
    '',
    ...(r.earnings.length ? r.earnings.map(earningLine) : [earningsNotRun(r) ?? NONE]),
    '',
    '## What I could not check',
    '',
    ...uncheckedLines(r.unchecked),
    ...(r.cappedAt === undefined
      ? []
      : [`- Candidates beyond the page cap: the run stopped at the --max-pages cap (${r.cappedAt}), so later candidates were not opened`]),
    '',
    '## How the verdict was reached',
    '',
    // The reason can hold a rival's name (rule 2), which came from a page: escaped like every other page-derived text.
    text(r.verdictReason),
    '',
    `Flags: ${flags.length ? flags.join(', ') : 'none'}`,
    `Thresholds: CROWDED at ${t.crowdedDirectRivals} or more direct rivals with live product pages, or any free direct rival with ${t.crowdedFreeRatings.toLocaleString('en-GB')} or more ratings on a store page this run opened. Low confidence below ${t.lowConfidenceMinPages} pages opened. These are conventions, not findings.`,
    `Model: ${oneLine(r.model)} · Search: ${oneLine(r.searchProvider)}`,
  ];
  return `${lines.join('\n')}\n`;
}
