import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadCases } from '../benchmark/cases.js';
import { createLinkCheck, fetchLinkCheck, loadRuns, renderScoreTable, scoreRun } from '../benchmark/score.js';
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

describe('link check reading pages', () => {
  // No server: the real check refuses loopback, so the pages come from a stub fetch.
  let flakyHits = 0;
  const base = 'https://pages.example';
  const stubPages = (async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    const html = { status: 200, headers: { 'content-type': 'text/html' } };
    if (path === '/flaky') {
      flakyHits += 1;
      return new Response('<p>Back again.</p>', { ...html, status: flakyHits === 1 ? 503 : 200 });
    }
    if (path === '/gone') {
      flakyHits += 100;
      return new Response('no', { status: 404 });
    }
    return new Response(
      "<style>.x{content:'hidden style'}</style><script>var s = 'hidden script';</script>" + '<p>It&#39;s a <b>rota</b>maker &amp; more.&nbsp;Fine.</p>',
      html,
    );
  }) as typeof fetch;
  const check = createLinkCheck(stubPages);

  it('matches a sentence with a decoded apostrophe, ampersand and a tag inside a word', async () => {
    expect(await check(`${base}/page`, "It's a rotamaker")).toBe(true);
    expect(await check(`${base}/page`, 'maker & more. Fine.')).toBe(true);
    expect(await check(`${base}/page`, 'rotamaker')).toBe(true);
  });

  it('does not match text that sits in script or style, or a sentence that is absent', async () => {
    expect(await check(`${base}/page`, 'hidden script')).toBe(false);
    expect(await check(`${base}/page`, 'hidden style')).toBe(false);
    expect(await check(`${base}/page`, 'not on the page')).toBe(false);
  });

  it('checks resolving only for an empty sentence, and fails a 404 without a retry', async () => {
    expect(await check(`${base}/page`, '')).toBe(true);
    flakyHits = 0;
    expect(await check(`${base}/gone`, '')).toBe(false);
    expect(flakyHits).toBe(100);
  });

  it('retries once after a 503 before counting the link invalid', async () => {
    flakyHits = 0;
    expect(await check(`${base}/flaky`, 'back again')).toBe(true);
    expect(flakyHits).toBe(2);
  });
});

describe('link check network safety', () => {
  const seenUrls: string[] = [];
  function stub(routes: Record<string, () => Response>): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      seenUrls.push(`${init?.redirect ?? 'follow'} ${url}`);
      const route = routes[url];
      return route ? route() : new Response('no', { status: 404 });
    }) as typeof fetch;
  }
  const page = () => new Response('<p>Hello there.</p>', { status: 200, headers: { 'content-type': 'text/html' } });
  const to = (location: string, status = 302) => () => new Response(null, { status, headers: { location } });
  beforeEach(() => {
    seenUrls.length = 0;
  });

  it.each(['http://169.254.169.254/latest/meta-data/', 'http://127.0.0.1:9/admin', 'http://10.0.0.1/', 'http://[::1]/', 'http://localhost/x', 'http://printer.local/'])(
    'refuses a redirect to %s without requesting it, and does not retry',
    async (target) => {
      const check = createLinkCheck(stub({ 'https://rival.example/': to(target), [target]: page }));
      expect(await check('https://rival.example/', 'Hello there.')).toBe(false);
      expect(seenUrls).toEqual(['manual https://rival.example/']);
    },
  );

  it.each(['http://127.0.0.1:1/direct', 'http://192.168.1.1/', 'ftp://x.example/'])('refuses %s as the address itself, without requesting it', async (url) => {
    const check = createLinkCheck(stub({ [url]: page }));
    expect(await check(url, '')).toBe(false);
    expect(seenUrls).toEqual([]);
  });

  it('follows a public redirect by hand, one hop at a time, and finds the sentence on the last page', async () => {
    const check = createLinkCheck(stub({ 'https://a.example/': to('/next'), 'https://a.example/next': to('https://b.example/end', 301), 'https://b.example/end': page }));
    expect(await check('https://a.example/', 'hello there')).toBe(true);
    expect(seenUrls).toEqual(['manual https://a.example/', 'manual https://a.example/next', 'manual https://b.example/end']);
  });

  it('gives up on a redirect loop without retrying', async () => {
    const check = createLinkCheck(stub({ 'https://loop.example/': to('https://loop.example/') }));
    expect(await check('https://loop.example/', '')).toBe(false);
    expect(seenUrls.length).toBe(6);
  });

  describe('with the real guarded fetch', () => {
    let internal: Server;
    let base = '';
    const logged: string[] = [];
    beforeAll(async () => {
      internal = createServer((req, res) => {
        logged.push(`${req.method} ${req.url}`);
        res.setHeader('content-type', 'text/html');
        res.end('<p>internal</p>');
      });
      await new Promise<void>((ok) => internal.listen(0, '127.0.0.1', ok));
      base = `http://127.0.0.1:${(internal.address() as AddressInfo).port}`;
    });
    afterAll(() => new Promise<void>((ok) => internal.close(() => ok())));

    it('never connects to a loopback address (fetchLinkCheck)', async () => {
      expect(await fetchLinkCheck(`${base}/direct`, '')).toBe(false);
      expect(await fetchLinkCheck('http://localhost:1/x', '')).toBe(false);
      expect(logged).toEqual([]);
    });
  });
});

describe('scoreRun link concurrency', () => {
  it('never runs more link checks at once than the limit', async () => {
    let active = 0;
    let peak = 0;
    const linkCheck = async (): Promise<boolean> => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((ok) => setTimeout(ok, 5));
      active -= 1;
      return true;
    };
    const runs = sampleRuns();
    for (const list of runs.values()) {
      for (const run of list) {
        run.report.direct = Array.from({ length: 10 }, (_, i) => rival(`R${i}`, `https://example.test/${run.report.direct.length}/${i}-${Math.random()}`));
      }
    }
    await scoreRun(runs, cases, { linkCheck, concurrency: 3 });
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(3);
  });
});
