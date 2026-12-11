import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { normaliseUrl } from '../src/match.js';
import { TrailWriter } from '../src/trail/writer.js';
import type { OpenedPage, SearchHit } from '../src/types.js';

const KEY = 'sk-test-secret-value-9876';
const OTHER = 'brave/key+with=symbols&"quote';

let runsDir: string;
beforeEach(() => {
  runsDir = mkdtempSync(join(tmpdir(), 'sbi-trail-'));
});
afterEach(() => {
  rmSync(runsDir, { recursive: true, force: true });
});

function lines(file: string): unknown[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as unknown);
}

const hit: SearchHit = { title: 'T', url: 'https://a.com', snippet: 's', source: 'web', query: 'q one' };
const pageFixture: OpenedPage = {
  url: 'https://www.a.com/x/',
  finalUrl: 'https://www.a.com/x/',
  status: 200,
  title: 'A',
  text: 'body text',
  links: [],
  fetchedAt: '2026-12-11T10:00:00.000Z',
  fromCache: false,
  empty: false,
};

describe('TrailWriter', () => {
  it('writes into <runsDir>/<runId>/', () => {
    const trail = new TrailWriter(runsDir, 'run-1', [KEY]);
    expect(trail.dir).toBe(join(runsDir, 'run-1'));
    trail.query({ text: 'habit tracker', angle: 'job' });
    trail.hits('web', 'habit tracker', [hit]);
    trail.page(pageFixture);
    trail.decision('classify', 'https://a.com', { label: 'direct' });
    trail.report('# Report', '{"verdict":"CROWDED"}');

    expect(lines(join(trail.dir, 'queries.jsonl'))).toEqual([{ text: 'habit tracker', angle: 'job' }]);
    expect(lines(join(trail.dir, 'hits.jsonl'))).toEqual([{ source: 'web', query: 'habit tracker', hits: [hit] }]);
    expect(lines(join(trail.dir, 'decisions.jsonl'))).toEqual([
      { step: 'classify', subject: 'https://a.com', data: { label: 'direct' } },
    ]);
    expect(readFileSync(join(trail.dir, 'report.md'), 'utf8')).toBe('# Report');
    expect(readFileSync(join(trail.dir, 'report.json'), 'utf8')).toBe('{"verdict":"CROWDED"}');
  });

  it('appends one line per call, in order', () => {
    const trail = new TrailWriter(runsDir, 'run-2', []);
    trail.query({ text: 'a', angle: 'job' });
    trail.query({ text: 'b', angle: 'audience' });
    expect(lines(join(trail.dir, 'queries.jsonl'))).toEqual([
      { text: 'a', angle: 'job' },
      { text: 'b', angle: 'audience' },
    ]);
  });

  it('records a query that returned no hits', () => {
    const trail = new TrailWriter(runsDir, 'run-3', []);
    trail.hits('appstore', 'nothing here', []);
    expect(lines(join(trail.dir, 'hits.jsonl'))).toEqual([{ source: 'appstore', query: 'nothing here', hits: [] }]);
  });

  it('writes each page to pages/<sha256 of the normalised url>.json', () => {
    const trail = new TrailWriter(runsDir, 'run-4', []);
    trail.page(pageFixture);
    const name = `${createHash('sha256').update(normaliseUrl(pageFixture.url)).digest('hex')}.json`;
    const file = join(trail.dir, 'pages', name);
    expect(existsSync(file)).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(pageFixture);
  });

  it('redacts a key value in decision data (Review Focus 4)', () => {
    const trail = new TrailWriter(runsDir, 'run-5', [KEY]);
    trail.decision('understand', 'idea', {
      error: `401 from provider, header x-api-key: ${KEY}`,
      nested: [{ echoed: `https://a.com/?token=${KEY}` }],
    });
    const raw = readFileSync(join(trail.dir, 'decisions.jsonl'), 'utf8');
    expect(raw).not.toContain(KEY);
    expect(raw).toContain('[REDACTED]');
    expect(lines(join(trail.dir, 'decisions.jsonl'))).toEqual([
      {
        step: 'understand',
        subject: 'idea',
        data: { error: '401 from provider, header x-api-key: [REDACTED]', nested: [{ echoed: 'https://a.com/?token=[REDACTED]' }] },
      },
    ]);
  });

  it('redacts keys in every file: queries, hits, pages, subject, object keys, reports', () => {
    const trail = new TrailWriter(runsDir, 'run-6', [KEY]);
    trail.query({ text: `reflect ${KEY}`, angle: 'job' });
    trail.hits('web', `q ${KEY}`, [{ ...hit, snippet: `echo ${KEY}`, url: `https://a.com/?k=${KEY}` }]);
    trail.page({ ...pageFixture, text: `page reflects ${KEY}`, finalUrl: `https://a.com/?k=${KEY}` });
    trail.decision('step', `subject ${KEY}`, { [`key ${KEY}`]: 1 });
    trail.report(`# md ${KEY}`, JSON.stringify({ note: KEY }));
    for (const file of ['queries.jsonl', 'hits.jsonl', 'decisions.jsonl', 'report.md', 'report.json']) {
      expect(readFileSync(join(trail.dir, file), 'utf8'), file).not.toContain(KEY);
    }
    const pageFile = readFileSync(
      join(trail.dir, 'pages', `${createHash('sha256').update(normaliseUrl(pageFixture.url)).digest('hex')}.json`),
      'utf8',
    );
    expect(pageFile).not.toContain(KEY);
  });

  it('redacts the url-encoded and json-escaped forms of a key too', () => {
    const trail = new TrailWriter(runsDir, 'run-7', [OTHER]);
    trail.decision('s', 'x', { url: `https://a.com/?k=${encodeURIComponent(OTHER)}`, raw: OTHER });
    trail.report('md', JSON.stringify({ leaked: OTHER }));
    const decisions = readFileSync(join(trail.dir, 'decisions.jsonl'), 'utf8');
    expect(decisions).not.toContain(encodeURIComponent(OTHER));
    expect(decisions).not.toContain(OTHER);
    expect(decisions).not.toContain(JSON.stringify(OTHER).slice(1, -1));
    const json = readFileSync(join(trail.dir, 'report.json'), 'utf8');
    expect(json).not.toContain(JSON.stringify(OTHER).slice(1, -1));
    expect(() => JSON.parse(json)).not.toThrow();
  });

  it('writes an Error in decision data as name and message, redacted', () => {
    const trail = new TrailWriter(runsDir, 'run-8', [KEY]);
    trail.decision('classify', 'x', { err: new Error(`bad header ${KEY}`) });
    const [row] = lines(join(trail.dir, 'decisions.jsonl')) as Array<{ data: { err: { name: string; message: string } } }>;
    expect(row!.data.err).toEqual({ name: 'Error', message: 'bad header [REDACTED]' });
  });

  it('ignores empty secrets', () => {
    const trail = new TrailWriter(runsDir, 'run-9', ['']);
    trail.decision('s', 'plain text', { a: 'b' });
    expect(readFileSync(join(trail.dir, 'decisions.jsonl'), 'utf8')).toContain('plain text');
  });

  it('rejects a run id that would leave the runs folder', () => {
    expect(() => new TrailWriter(runsDir, '../escape', [])).toThrow(/run id/i);
    expect(() => new TrailWriter(runsDir, 'a/b', [])).toThrow(/run id/i);
    expect(() => new TrailWriter(runsDir, '', [])).toThrow(/run id/i);
  });
});
