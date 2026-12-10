import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCases } from '../benchmark/cases.js';
import { loadRuns, renderScoreTable, scoreRun } from '../benchmark/score.js';
import type { Rival, RunResult } from '../src/types.js';

const cases = loadCases(new URL('./fixtures/sample-cases.jsonl', import.meta.url).pathname);
const sample = JSON.parse(readFileSync(new URL('./fixtures/sample-runs.json', import.meta.url), 'utf8')) as Record<string, RunResult[]>;
const sampleRuns = (): Map<string, RunResult[]> => new Map(Object.entries(structuredClone(sample)));
const acceptAll = { linkCheck: () => Promise.resolve(true) };

function rival(name: string, url: string, evidence = 'The page says so.'): Rival {
  return { name, url, label: 'direct', evidence, facts: {}, firstFoundIn: { source: 'web', query: 'q' } };
}

/** A copy of a run with its direct rivals replaced. */
function withRivals(run: RunResult, direct: Rival[]): RunResult {
  return { ...structuredClone(run), report: { ...structuredClone(run.report), direct } };
}

describe('scoreRun on the hand-written sample', () => {
  it('scores recall 2/3, hit rate 1 and 3 cases', async () => {
    const score = await scoreRun(sampleRuns(), cases, acceptAll);
    expect(score.cases).toBe(3);
    expect(score.recall).toEqual({ low: 2 / 3, mid: 2 / 3, high: 2 / 3 });
    expect(score.hitRate).toEqual({ low: 1, mid: 1, high: 1 });
  });

  it('names the missed rival and excludes the case with no known rivals from the counts', async () => {
    const score = await scoreRun(sampleRuns(), cases, acceptAll);
    expect(score.perCase[0]).toEqual({ id: 'S1', knownRivals: 2, found: 1, missed: ['Waitlist Weeder'], runs: 1 });
    expect(score.perCase[2]).toMatchObject({ id: 'S3', knownRivals: 0, found: 0, missed: [] });
  });

  it('counts a website rival found as an App Store page with the same name', async () => {
    const score = await scoreRun(sampleRuns(), cases, acceptAll);
    expect(score.perCase[1]).toMatchObject({ id: 'S2', knownRivals: 1, found: 1, missed: [] });
  });

  it('gives link validity 1/3 when the stub accepts one of three links', async () => {
    const accept = 'https://plotrota.example.com/home';
    const score = await scoreRun(sampleRuns(), cases, { linkCheck: (url) => Promise.resolve(url === accept) });
    expect(score.linkValidity.mid).toBeCloseTo(1 / 3, 10);
  });

  it('passes the evidence sentence to the link check', async () => {
    const seen: [string, string][] = [];
    await scoreRun(sampleRuns(), cases, { linkCheck: (url, sentence) => (seen.push([url, sentence]), Promise.resolve(true)) });
    expect(seen).toContainEqual(['https://plotrota.example.com/home', 'PlotRota builds a rota from waiting-list emails.']);
  });

  it('computes cost median and worst from cost.usd and cost.seconds', async () => {
    const score = await scoreRun(sampleRuns(), cases, acceptAll);
    expect(score.cost).toEqual({ medianUsd: 0.2, worstUsd: 0.3, medianSeconds: 90, worstSeconds: 120 });
    expect(score.linkValidityResolveOnly).toBe(false);
  });

  it('sets linkValidityResolveOnly when a row has empty evidence', async () => {
    const runs = sampleRuns();
    const s1 = runs.get('S1')![0];
    runs.set('S1', [withRivals(s1, [rival('PlotRota', 'https://plotrota.example.com', '')])]);
    const score = await scoreRun(runs, cases, acceptAll);
    expect(score.linkValidityResolveOnly).toBe(true);
  });

  it('does not set linkValidityResolveOnly for an earning link', async () => {
    const runs = sampleRuns();
    runs.get('S1')![0].report.earnings.push({ who: 'A team of two', kind: 'verified', url: 'https://earn.example.com/p', teamSize: 2 });
    const seen: string[] = [];
    const score = await scoreRun(runs, cases, { linkCheck: (url) => (seen.push(url), Promise.resolve(true)) });
    expect(seen).toContain('https://earn.example.com/p');
    expect(score.linkValidityResolveOnly).toBe(false);
  });
});

describe('scoreRun over repeated runs', () => {
  it('gives distinct low, mid and high when the runs find different rivals', async () => {
    const base = sampleRuns();
    const s1 = base.get('S1')![0];
    const s2 = base.get('S2')![0];
    const plot = rival('PlotRota', 'https://plotrota.example.com');
    const weeder = rival('Waitlist Weeder', 'https://waitlistweeder.example.org');
    const runs = new Map<string, RunResult[]>([
      ['S1', [withRivals(s1, []), withRivals(s1, [plot]), withRivals(s1, [plot, weeder])]],
      ['S2', [withRivals(s2, []), withRivals(s2, []), s2]],
      ['S3', [base.get('S3')![0], base.get('S3')![0], base.get('S3')![0]]],
    ]);
    const score = await scoreRun(runs, cases, acceptAll);
    expect(score.recall).toEqual({ low: 0, mid: 1 / 3, high: 1 });
    expect(score.hitRate).toEqual({ low: 0, mid: 0.5, high: 1 });
    expect(score.perCase[0]).toMatchObject({ found: 2, missed: [], runs: 3 });
  });

  it('throws when a case has no runs', async () => {
    const runs = sampleRuns();
    runs.delete('S2');
    await expect(scoreRun(runs, cases, acceptAll)).rejects.toThrow(/S2/);
  });
});

describe('loadRuns and renderScoreTable', () => {
  it('reads <caseId>-run<n>.json files in run order', () => {
    const dir = mkdtempSync(join(tmpdir(), 'score-'));
    try {
      const [a, b] = [sample.S1[0], sample.S2[0]];
      writeFileSync(join(dir, 'S1-run2.json'), JSON.stringify(b));
      writeFileSync(join(dir, 'S1-run1.json'), JSON.stringify(a));
      writeFileSync(join(dir, 'notes.txt'), 'ignored');
      const runs = loadRuns(dir);
      expect([...runs.keys()]).toEqual(['S1']);
      expect(runs.get('S1')).toEqual([a, b]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prints a markdown table with the recall figure', async () => {
    const table = renderScoreTable(await scoreRun(sampleRuns(), cases, acceptAll));
    expect(table).toContain('| Recall of known rivals | 67% (67% to 67%) |');
    expect(table).toContain('| Hit rate');
  });
});
