import { describe, expect, it } from 'vitest';
import { buildReport } from '../src/report/build.js';
import { renderJson } from '../src/report/json.js';
import { renderMarkdown } from '../src/report/markdown.js';
import { ReportSchema } from '../src/report/schema.js';
import type { Earning, Idea, Report, Rival } from '../src/types.js';

const UNDERSTOOD: Idea = {
  raw: 'Pottery studios want to sell class places online',
  job: 'sell class places',
  audience: 'pottery studios',
  where: 'UK',
  platform: 'web',
};

function rival(over: Partial<Rival> = {}): Rival {
  return {
    name: 'ClayBook',
    url: 'https://claybook.example/pricing',
    label: 'direct',
    evidence: 'ClayBook sells class places for pottery studios.',
    facts: { price: '£12 a month', based: 'UK', freeTier: true },
    firstFoundIn: { source: 'web', query: 'pottery class booking' },
    ...over,
  };
}

function report(over: { rivals?: Rival[]; earnings?: Earning[]; cappedAt?: number; sourcesUnavailable?: string[] } = {}): Report {
  const rivals = over.rivals ?? [rival()];
  return buildReport({
    idea: UNDERSTOOD.raw,
    understood: UNDERSTOOD,
    country: 'gb',
    rivals,
    earnings: over.earnings ?? [],
    unchecked: [{ what: 'ClayBook reviews', reason: 'page returned an error' }],
    sourcesUnavailable: over.sourcesUnavailable ?? ['appstore', 'github'],
    openedUrls: new Set(rivals.map((r) => r.url).concat(over.earnings?.map((e) => e.url) ?? [])),
    pagesOpened: 41,
    cappedAt: over.cappedAt,
    thresholds: { crowdedDirectRivals: 5, crowdedFreeRatings: 10000, lowConfidenceMinPages: 15 },
    model: 'test-model',
    searchProvider: 'test-search',
    today: '2026-12-10',
  });
}

describe('renderMarkdown', () => {
  it('opens with the title and the fixed header lines', () => {
    const md = renderMarkdown(report());
    expect(md.startsWith('# Has someone built it? ')).toBe(true);
    expect(md.split('\n')[0]).toBe('# Has someone built it? Pottery studios want to sell class places online (GB)');
    expect(md).toContain('Verdict: OPEN ON THESE SOURCES');
    expect(md).toContain('Checked 10 Dec 2026 · 41 pages opened · 2 sources unavailable');
    expect(md).toContain('Understood as: sell class places · for pottery studios · UK · web');
  });

  it('puts the header lines in order: verdict, checked, understood', () => {
    const md = renderMarkdown(report());
    expect(md.indexOf('Verdict: ')).toBeLessThan(md.indexOf('Checked '));
    expect(md.indexOf('Checked ')).toBeLessThan(md.indexOf('Understood as: '));
  });

  it('shows the six section headings in the spec order', () => {
    const md = renderMarkdown(report({ rivals: [rival(), rival({ name: 'Other', url: 'https://other.example/', label: 'partial' })] }));
    const headings = [
      '## Direct rivals (1)',
      '## Partial rivals (1)',
      '## Does anyone small earn from this?',
      '## What I could not check',
      '## How the verdict was reached',
    ];
    const at = headings.map((h) => md.indexOf(h));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(md.match(/^## /gm)).toHaveLength(5);
  });

  it('renders the direct table with a linked evidence cell and blank facts left blank', () => {
    const md = renderMarkdown(report({ rivals: [rival({ facts: { price: '£12 a month' } })] }));
    expect(md).toContain('| Name | Based | Price | Free tier | Evidence |');
    const row = md.split('\n').find((l) => l.startsWith('| ClayBook'));
    expect(row).toBeDefined();
    expect(row).toContain('(https://claybook.example/pricing)');
    expect(row).toContain('| £12 a month |');
    expect(row).toMatch(/^\| ClayBook \|\s*\| £12 a month \|\s*\|/);
  });

  it('renders free tier as Yes or No only when the page said so', () => {
    const yes = renderMarkdown(report({ rivals: [rival({ facts: { freeTier: true } })] }));
    expect(yes).toMatch(/\| Yes \|/);
    const no = renderMarkdown(report({ rivals: [rival({ facts: { freeTier: false } })] }));
    expect(no).toMatch(/\| No \|/);
  });

  it('renders the partial table with overlap and linked evidence', () => {
    const md = renderMarkdown(report({ rivals: [rival({ label: 'partial', evidence: 'General booking for any class.' })] }));
    expect(md).toContain('| Name | Overlap | Evidence |');
    expect(md).toContain('General booking for any class.');
  });

  it('with no direct rivals says "none found in the sources checked" and never "no competitors"', () => {
    const md = renderMarkdown(report({ rivals: [] }));
    expect(md).toContain('## Direct rivals (0)\n\nnone found in the sources checked');
    expect(md).toContain('none found in the sources checked');
    expect(md.toLowerCase()).not.toContain('no competitors');
  });

  it('says none found for earnings when there are none, and lists them with their label otherwise', () => {
    expect(renderMarkdown(report())).toMatch(/## Does anyone small earn from this\?\n\nnone found in the sources checked/);
    const earnings: Earning[] = [
      { who: 'Solo Maker', amount: '$900 a month', kind: 'verified', verifier: 'Stripe', teamSize: 1, url: 'https://maker.example/open' },
      { who: 'Other Maker', kind: 'self-reported', url: 'https://other.example/story' },
    ];
    const md = renderMarkdown(report({ earnings }));
    expect(md).toContain('Solo Maker');
    expect(md).toContain('$900 a month');
    expect(md).toContain('verified by Stripe');
    expect(md).toContain('self-reported');
    expect(md).toContain('(https://other.example/story)');
  });

  it('lists the Google Play note, unchecked items and unavailable sources under what could not be checked', () => {
    const md = renderMarkdown(report());
    const section = md.slice(md.indexOf('## What I could not check'), md.indexOf('## How the verdict was reached'));
    expect(section).toContain('Google Play: no official search');
    expect(section).toContain('ClayBook reviews: page returned an error');
    expect(section).toContain('appstore');
  });

  it('says the run stopped at the cap when cappedAt is set, and not otherwise', () => {
    expect(renderMarkdown(report({ cappedAt: 40 }))).toContain('stopped at the --max-pages cap (40)');
    expect(renderMarkdown(report())).not.toContain('--max-pages cap');
  });

  it('shows the thresholds, the reason, the flags and the providers in how the verdict was reached', () => {
    const md = renderMarkdown(report());
    const section = md.slice(md.indexOf('## How the verdict was reached'));
    expect(section).toContain('verdict rules arrive in milestone 4');
    expect(section).toContain('5');
    expect(section).toContain('10,000');
    expect(section).toContain('15');
    expect(section).toContain('Flags: none');
    expect(section).toContain('test-model');
    expect(section).toContain('test-search');
  });

  it('keeps a pipe or a newline in a fact from breaking the table', () => {
    const md = renderMarkdown(report({ rivals: [rival({ name: 'A | B', evidence: 'line one\nline two', facts: { price: '£1 | £2' } })] }));
    const rows = md.split('\n').filter((l) => l.startsWith('| A'));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain('A \\| B');
    expect(rows[0]).toContain('line one line two');
  });

  it('percent-encodes brackets and parentheses in a link address', () => {
    const md = renderMarkdown(report({ rivals: [rival({ url: 'https://claybook.example/a_(b)' })] }));
    expect(md).toContain('(https://claybook.example/a_%28b%29)');
  });

  it('keeps a space between the quoted evidence and the page link', () => {
    const md = renderMarkdown(report());
    const row = md.split('\n').find((l) => l.startsWith('| ClayBook'));
    expect(row).toContain('” [claybook.example](');
  });

  it('keeps a pipe in a rival URL inside its table cell', () => {
    const md = renderMarkdown(report({ rivals: [rival({ url: 'https://a.example/x?a=1|2&b=[x]' })] }));
    const row = md.split('\n').find((l) => l.startsWith('| ClayBook'));
    expect(row).toContain('(https://a.example/x?a=1%7C2&b=[x])');
    expect(row?.replace(/\\\|/g, '').split('|')).toHaveLength(7);
  });

  it('does not let page text render as a link, emphasis or html', () => {
    const evil = 'see [best tool](https://evil.example) and <b>bold</b> and `code` and *x*';
    const md = renderMarkdown(
      report({
        rivals: [rival({ evidence: evil }), rival({ name: 'P', url: 'https://p.example/', label: 'partial', evidence: evil })],
        earnings: [{ who: '[me](https://evil.example)', amount: '<i>$1</i>', kind: 'self-reported', url: 'https://m.example/' }],
      }),
    );
    expect(md).not.toContain('[best tool](https://evil.example)');
    expect(md).not.toContain('[me](https://evil.example)');
    expect(md).not.toContain('<b>');
    expect(md).not.toContain('<i>');
    expect(md).toContain('\\[best tool\\](https://evil.example)');
    expect(md).toContain('\\[me\\](https://evil.example)');
  });

  it('contains no sentence about whether the idea will succeed', () => {
    const md = renderMarkdown(report()).toLowerCase();
    for (const word of ['succeed', 'success', 'will work', 'worth building', 'opportunity']) expect(md).not.toContain(word);
  });
});

describe('renderMarkdown: untrusted text and links', () => {
  const RAW_ANGLE = /(?<!\\)[<>]/;
  const HTML = '<img src=x onerror=alert(1)> &lt;script&gt; <script>alert(1)</script>';

  it('makes HTML metacharacters literal in the rival name, evidence and facts', () => {
    const md = renderMarkdown(
      report({
        rivals: [
          rival({ name: HTML, evidence: HTML, facts: { price: HTML, based: HTML } }),
          rival({ name: HTML, url: 'https://p.example/', label: 'partial', evidence: HTML }),
        ],
      }),
    );
    expect(md).not.toMatch(RAW_ANGLE);
    // A page can write "&lt;" itself; the ampersand is escaped so it is shown as typed and not decoded to "<".
    expect(md).not.toMatch(/(^|[^\\])&lt;/);
    expect(md).toContain('\\&lt;script\\&gt;');
  });

  it('makes HTML and markdown literal in the earning who, amount and verifier', () => {
    const md = renderMarkdown(
      report({
        earnings: [{ who: HTML, amount: '<b>$9</b> [x](https://evil.example)', kind: 'verified', verifier: '<a href="https://evil.example">Stripe</a>', url: 'https://m.example/' }],
      }),
    );
    expect(md).not.toContain('[x](https://evil.example)');
    expect(md).not.toMatch(RAW_ANGLE);
  });

  it('makes HTML and markdown literal in unchecked what and reason', () => {
    const r = report();
    r.unchecked.push({ what: '<script>x</script> [a](https://evil.example)', reason: '<img src=x> *bold*' });
    const md = renderMarkdown(r);
    expect(md).not.toContain('[a](https://evil.example)');
    expect(md).toContain('\\*bold\\*');
    expect(md).not.toMatch(RAW_ANGLE);
  });

  it('makes HTML literal in the idea title and every understood field', () => {
    const r = report();
    r.idea = '<script>idea</script> [t](https://evil.example)';
    r.understood = { raw: r.idea, job: '<b>job</b>', audience: '<i>aud</i>', where: '![w](https://evil.example/i.png)', platform: '<u>web</u>' };
    const md = renderMarkdown(r);
    for (const bad of ['[t](https://evil.example)', '![w](https://evil.example/i.png)']) expect(md).not.toContain(bad);
    expect(md).not.toMatch(RAW_ANGLE);
    expect(md.split('\n')[0]).toContain('\\<script\\>');
  });

  it('shows a non-ISO checkedOn as escaped text', () => {
    const r = report();
    r.checkedOn = '<b>today</b>';
    expect(renderMarkdown(r)).not.toMatch(RAW_ANGLE);
  });

  it('escapes a backslash so it cannot cancel the escape that follows it', () => {
    const md = renderMarkdown(report({ rivals: [rival({ name: 'a\\', evidence: 'ends with a backslash \\' })] }));
    const row = md.split('\n').find((l) => l.startsWith('| a'));
    expect(row).toContain('| a\\\\ |');
  });

  it.each([
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    ' javascript:alert(1)',
    'java\tscript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'ftp://example.com/x',
    '//evil.example/x',
    'not a url',
  ])('never emits %j as a link target', (url) => {
    const md = renderMarkdown(report({ rivals: [rival({ url })], earnings: [{ who: 'W', kind: 'self-reported', url }] }));
    expect(md).not.toMatch(/\]\((?!https?:\/\/)/);
    expect(md.toLowerCase()).not.toContain('](javascript');
    expect(md.toLowerCase()).not.toContain('](data:');
  });

  it('renders a refused url as escaped plain text in place of the link', () => {
    const md = renderMarkdown(report({ earnings: [{ who: 'W', kind: 'self-reported', url: 'javascript:alert(1)' }] }));
    const line = md.split('\n').find((l) => l.startsWith('- W'));
    expect(line).toBeDefined();
    expect(line).not.toContain('](');
    expect(line).toContain('page');
  });

  it('escapes the label of a link, so a hostile host name cannot break out of it', () => {
    const md = renderMarkdown(report({ rivals: [rival({ url: 'https://a.example/x' })] }));
    expect(md).toContain('[a.example](https://a.example/x)');
  });

  it('still links ordinary http and https addresses', () => {
    const md = renderMarkdown(report({ rivals: [rival({ url: 'http://claybook.example/pricing' })], earnings: [{ who: 'W', kind: 'self-reported', url: 'HTTPS://m.example/s' }] }));
    expect(md).toContain('(http://claybook.example/pricing)');
    expect(md).toMatch(/\]\(https:\/\/m\.example\/s\)/);
  });
});

describe('renderJson', () => {
  it('round-trips through ReportSchema', () => {
    const r = report({ cappedAt: 40 });
    const parsed = ReportSchema.parse(JSON.parse(renderJson(r)));
    expect(parsed).toEqual(r);
  });

  it('ends with a newline', () => {
    expect(renderJson(report()).endsWith('\n')).toBe(true);
  });
});
