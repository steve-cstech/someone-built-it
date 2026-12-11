import { normaliseDomain } from '../match.js';
import type { Earning, Report, Rival } from '../types.js';

const NONE = 'none found in the sources checked';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** 2026-12-10 -> 10 Dec 2026. Anything that is not an ISO date is shown as given. */
function longDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  const month = m ? MONTHS[Number(m[2]) - 1] : undefined;
  return m && month ? `${Number(m[3])} ${month} ${m[1]}` : iso;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** One table cell: a single line with pipes escaped. */
function cell(text: string | undefined): string {
  return oneLine(text ?? '').replace(/\|/g, '\\|');
}

function link(text: string, url: string): string {
  const label = oneLine(text).replace(/[[\]]/g, '\\$&');
  const href = url.trim().replace(/\s/g, '%20').replace(/\(/g, '%28').replace(/\)/g, '%29');
  return `[${label}](${href})`;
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
        `| ${cell(r.name)} | ${cell(r.facts.based)} | ${cell(r.facts.price)} | ${yesNo(r.facts.freeTier)} | ${cell(`“${r.evidence}” `)}${pageLink(r.url)} |`,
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

function earningLine(e: Earning): string {
  const label = e.kind === 'verified' ? `verified by ${e.verifier ?? ''}`.trim() : 'self-reported';
  const team = e.teamSize === undefined ? '' : `, team of ${e.teamSize}`;
  const figure = e.amount ? oneLine(e.amount) : 'figure not stated on the page';
  return `- ${oneLine(e.who)}: ${figure} (${label}${team}) ${link('page', e.url)}`;
}

function flagNames(r: Report): string {
  const names = [
    r.flags.freeIncumbent && 'Free incumbent',
    r.flags.someoneSmallEarns && 'Someone small earns',
    r.flags.lowConfidence && 'Low confidence',
  ].filter((n): n is string => typeof n === 'string');
  return names.length ? names.join(', ') : 'none';
}

export function renderMarkdown(r: Report): string {
  const u = r.understood;
  const t = r.thresholds;
  const lines: string[] = [
    `# Has someone built it? ${oneLine(r.idea)} (${r.country.toUpperCase()})`,
    '',
    `Verdict: ${r.verdict}`,
    `Checked ${longDate(r.checkedOn)} · ${r.pagesOpened} pages opened · ${r.sourcesUnavailable.length} sources unavailable`,
    `Understood as: ${oneLine(u.job)} · for ${oneLine(u.audience)} · ${oneLine(u.where)} · ${oneLine(u.platform)}`,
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
    ...(r.earnings.length ? r.earnings.map(earningLine) : [NONE]),
    '',
    '## What I could not check',
    '',
    ...r.unchecked.map((x) => `- ${oneLine(x.what)}: ${oneLine(x.reason)}`),
    ...(r.cappedAt === undefined
      ? []
      : [`- Candidates beyond the page cap: the run stopped at the --max-pages cap (${r.cappedAt}), so later candidates were not opened`]),
    '',
    '## How the verdict was reached',
    '',
    oneLine(r.verdictReason),
    '',
    `Flags: ${flagNames(r)}`,
    `Thresholds: CROWDED at ${t.crowdedDirectRivals} or more direct rivals with live product pages, or any free direct rival with ${t.crowdedFreeRatings.toLocaleString('en-GB')} or more ratings on a store page this run opened. Low confidence below ${t.lowConfidenceMinPages} pages opened. These are conventions, not findings.`,
    `Model: ${oneLine(r.model)} · Search: ${oneLine(r.searchProvider)}`,
  ];
  return `${lines.join('\n')}\n`;
}
