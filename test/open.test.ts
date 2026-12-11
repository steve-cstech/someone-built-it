import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openCandidates, toCandidates } from '../src/pipeline/open.js';
import { TrailWriter } from '../src/trail/writer.js';
import type { Candidate, OpenedPage, SearchHit, SourceId, Unchecked } from '../src/types.js';

function hit(url: string, over: Partial<SearchHit> = {}): SearchHit {
  return { title: url, url, snippet: '', source: 'web', query: 'q1', ...over };
}

describe('toCandidates', () => {
  it('collapses www, scheme, trailing slash, utm and path differences on one site into one candidate whose url is the site root (Review Focus 2)', () => {
    const candidates = toCandidates([
      hit('https://a.com/blog/post'),
      hit('http://www.a.com/'),
      hit('https://a.com/?utm_source=x'),
      hit('https://a.com/pricing'),
    ]);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.key).toBe('domain:a.com');
    // The first product-like hit wins; the root and /pricing rank the same.
    expect(candidates[0]?.url).toBe('http://www.a.com/');
  });

  it('prefers /pricing, /features or /plans over a deeper path, and strips tracking parameters from the chosen address', () => {
    const [c] = toCandidates([hit('https://b.com/blog/why-invoices'), hit('https://b.com/pricing/?utm_campaign=z&plan=pro')]);
    expect(c?.url).toBe('https://b.com/pricing/?plan=pro');
    const [d] = toCandidates([hit('https://d.com/guides/x'), hit('https://d.com/features')]);
    expect(d?.url).toBe('https://d.com/features');
    const [e] = toCandidates([hit('https://e.com/blog/x'), hit('https://e.com/plans')]);
    expect(e?.url).toBe('https://e.com/plans');
  });

  it('with perPage, keeps one candidate per distinct page and never swaps in the site root', () => {
    const out = toCandidates(
      [
        hit('https://www.indiehackers.com/post/one'),
        hit('https://www.indiehackers.com/post/two?utm_source=x'),
        hit('https://www.indiehackers.com/'),
        hit('http://indiehackers.com/post/one/'),
      ],
      undefined,
      undefined,
      { perPage: true },
    );
    expect(out.map((c) => c.url)).toEqual([
      'https://www.indiehackers.com/post/one',
      'https://www.indiehackers.com/post/two',
      'https://www.indiehackers.com/',
    ]);
  });

  it('keeps the first hit when no hit for a site is product-like', () => {
    const [c] = toCandidates([hit('https://f.com/blog/one'), hit('https://f.com/blog/two')]);
    expect(c?.url).toBe('https://f.com/blog/one');
  });

  it('sets firstFoundIn from the earliest hit for the key, not from the chosen hit', () => {
    const [c] = toCandidates([
      hit('https://a.com/blog/post', { query: 'first query' }),
      hit('https://a.com/pricing', { query: 'second query' }),
    ]);
    expect(c?.firstFoundIn).toEqual({ source: 'web', query: 'first query' });
    expect(c?.url).toBe('https://a.com/pricing');
  });

  it('does not name a shared-host candidate after the host (a GitHub repo, a Reddit thread, a Google Play page)', () => {
    const candidates = toCandidates([
      hit('https://github.com/foo/bar', { title: 'foo/bar: A todo app · GitHub' }),
      hit('https://www.reddit.com/r/todo/comments/abc/best_todo_app/', { title: 'Best todo app? : r/todo - Reddit' }),
      hit('https://play.google.com/store/apps/details?id=com.foo.app', { title: 'Foo - Apps on Google Play' }),
    ]);
    expect(candidates.map((c) => c.key.split(':')[0]).sort()).toEqual(['github', 'play', 'url']);
    const names = Object.fromEntries(candidates.map((c) => [c.key.split(':')[0], c.name]));
    expect(names.github).toBe('foo/bar');
    expect(names.play).toBe('Foo');
    expect(names.url).toBe('Best todo app?');
    for (const c of candidates) expect(['GitHub', 'Reddit', 'Apps on Google Play']).not.toContain(c.name);
  });

  it('still names a product domain after the title segment that matches the domain', () => {
    const [c] = toCandidates([hit('https://www.acmeinvoice.com/', { title: 'The easiest billing - AcmeInvoice' })]);
    expect(c?.name).toBe('AcmeInvoice');
  });

  it('gives two App Store hits for different apps two candidates, keyed by store id', () => {
    const candidates = toCandidates([
      hit('https://apps.apple.com/gb/app/alpha/id111', { source: 'appstore', title: 'Alpha', appStoreId: '111' }),
      hit('https://apps.apple.com/gb/app/beta/id222', { source: 'appstore', title: 'Beta', appStoreId: '222' }),
    ]);
    expect(candidates.map((c) => c.key)).toEqual(['appstore:111', 'appstore:222']);
    expect(candidates.map((c) => c.name)).toEqual(['Alpha', 'Beta']);
    expect(candidates.map((c) => c.appStoreId)).toEqual(['111', '222']);
  });

  it('merges one App Store app found under two store addresses, and a web hit on the store page', () => {
    const candidates = toCandidates([
      hit('https://apps.apple.com/gb/app/alpha/id111?uo=4', { source: 'appstore', title: 'Alpha', appStoreId: '111' }),
      hit('https://apps.apple.com/us/app/alpha-pro/id111', { title: 'Alpha on the App Store' }),
    ]);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.firstFoundIn.source).toBe('appstore');
    expect(candidates[0]?.appStoreId).toBe('111');
  });

  it('never makes one candidate per shared host: two Reddit threads are two candidates, one thread under two addresses is one', () => {
    const candidates = toCandidates([
      hit('https://www.reddit.com/r/smallbusiness/comments/aaa/thread_one/'),
      hit('https://reddit.com/r/smallbusiness/comments/bbb/thread_two'),
      hit('http://reddit.com/r/smallbusiness/comments/aaa/thread_one?utm_source=share'),
    ]);
    expect(candidates).toHaveLength(2);
    expect(candidates.every((c) => c.key.startsWith('url:'))).toBe(true);
  });

  it('orders: App Store alternating with web (product-like first), then shared-host; first-seen within each group', () => {
    const candidates = toCandidates([
      hit('https://www.reddit.com/r/x/comments/1/thread'),
      hit('https://blogger.example/best-tools-for-x'),
      hit('https://news.ycombinator.com/item?id=9'),
      hit('https://product-one.example/'),
      hit('https://apps.apple.com/gb/app/gamma/id333', { source: 'appstore', title: 'Gamma', appStoreId: '333' }),
      hit('https://product-two.example/pricing'),
      hit('https://another-post.example/2026/notes'),
      hit('https://apps.apple.com/gb/app/delta/id444', { source: 'appstore', title: 'Delta', appStoreId: '444' }),
    ]);
    expect(candidates.map((c) => c.key)).toEqual([
      'appstore:333',
      'domain:product-one.example',
      'appstore:444',
      'domain:product-two.example',
      'domain:blogger.example',
      'domain:another-post.example',
      'url:https://reddit.com/r/x/comments/1/thread',
      'url:https://news.ycombinator.com/item?id=9',
    ]);
  });

  it('names a web candidate from the title segment that matches its domain, else the first segment, else the domain', () => {
    const names = toCandidates([
      hit('https://acme.example/pricing', { title: 'Pricing | Acme' }),
      hit('https://zed.example/', { title: 'Zed: invoices for freelancers' }),
      hit('https://other.example/', { title: 'Invoices without the fuss - Lots of words here' }),
      hit('https://blank.example/', { title: '' }),
    ]).map((c) => c.name);
    expect(names).toEqual(['Acme', 'Zed', 'Invoices without the fuss', 'blank.example']);
  });

  it('returns nothing for no hits', () => {
    expect(toCandidates([])).toEqual([]);
  });
});

describe('toCandidates: addresses that are not public web hosts', () => {
  const DROPPED = [
    'http://localhost/',
    'http://localhost:8080/pricing',
    'https://app.localhost/',
    'https://printer.local/',
    'https://db.internal/',
    'https://x.corp.internal/pricing',
    'http://127.0.0.1/',
    'http://10.0.0.1/pricing',
    'http://192.168.1.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://8.8.8.8/',
    'http://[::1]/',
    'http://[fe80::1]/',
    'http://[2606:4700:4700::1111]/',
    'http://2130706433/',
    'ftp://files.example.com/x',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'data:text/html,hi',
  ];

  it.each(DROPPED)('drops %s', (url) => {
    expect(toCandidates([hit(url)])).toEqual([]);
  });

  it('keeps ordinary hosts that merely contain those words', () => {
    const urls = ['https://localhost.example.com/', 'https://internal.example/', 'https://local.example.org/', 'https://notlocal.com/'];
    expect(toCandidates(urls.map((u) => hit(u)))).toHaveLength(4);
  });

  it('drops them from a mixed list and keeps the rest in order', () => {
    const candidates = toCandidates([hit('http://10.0.0.1/'), hit('https://good.example/'), hit('http://localhost/x'), hit('https://also-good.example/')]);
    expect(candidates.map((c) => c.key)).toEqual(['domain:good.example', 'domain:also-good.example']);
  });

  it('lists each dropped address under what could not be checked, once, with the reason', () => {
    const unchecked: Unchecked[] = [];
    const candidates = toCandidates(
      [
        hit('http://localhost/', { title: 'Local' }),
        hit('http://93.184.215.14/', { title: 'Bare IP' }),
        hit('https://foo.internal/', { title: 'Foo' }),
        hit('http://localhost/', { title: 'Local' }),
        hit('https://acme.com/'),
      ],
      undefined,
      unchecked,
    );
    expect(candidates.map((c) => c.key)).toEqual(['domain:acme.com']);
    expect(unchecked).toEqual([
      { what: 'Local (http://localhost/)', reason: 'not opened: not a public internet host (local name)' },
      { what: 'Bare IP (http://93.184.215.14/)', reason: 'not opened: not a public internet host (IP address)' },
      { what: 'Foo (https://foo.internal/)', reason: 'not opened: not a public internet host (local name)' },
    ]);
  });

  it('records each dropped address in the trail as a decision', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sbi-cand-'));
    try {
      const t = new TrailWriter(dir, 'run1', []);
      toCandidates([hit('http://169.254.169.254/latest/'), hit('https://good.example/'), hit('ftp://x.example/')], t);
      const lines = readFileSync(join(t.dir, 'decisions.jsonl'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { step: string; subject: string; data: { outcome: string; reason: string } });
      expect(lines.map((l) => l.subject)).toEqual(['http://169.254.169.254/latest/', 'ftp://x.example/']);
      for (const l of lines) {
        expect(l.step).toBe('candidates');
        expect(l.data.outcome).toBe('dropped');
        expect(l.data.reason).toMatch(/not a public|not an http/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

let runsDir: string;
let trail: TrailWriter;
beforeEach(() => {
  runsDir = mkdtempSync(join(tmpdir(), 'sbi-open-'));
  trail = new TrailWriter(runsDir, 'run1', []);
});
afterEach(() => rmSync(runsDir, { recursive: true, force: true }));

function cand(n: number, source: SourceId = 'web'): Candidate {
  return { key: `domain:site${n}.example`, name: `Site ${n}`, url: `https://site${n}.example/`, firstFoundIn: { source, query: 'q1' } };
}

function page(url: string, over: Partial<OpenedPage> = {}): OpenedPage {
  return {
    url,
    finalUrl: url,
    status: 200,
    title: 'T',
    text: 'a'.repeat(300),
    links: [],
    fetchedAt: '2026-12-11T00:00:00.000Z',
    fromCache: false,
    empty: false,
    ...over,
  };
}

function trailLines(file: string): Array<Record<string, unknown>> {
  return readFileSync(join(trail.dir, file), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('openCandidates', () => {
  it('opens a candidate and trails the page and the decision', async () => {
    const result = await openCandidates([cand(1)], { maxPages: 40, fetchAttemptsSoFar: 0, fetch: async (url) => page(url), trail });
    expect(result.opened).toHaveLength(1);
    expect(result.opened[0]?.candidate.key).toBe('domain:site1.example');
    expect(result.opened[0]?.page.url).toBe('https://site1.example/');
    expect(result.unchecked).toEqual([]);
    expect(result.fetchAttempts).toBe(1);
    expect(result.cappedAt).toBeUndefined();
    expect(trailLines('decisions.jsonl').filter((d) => d.step === 'open')).toHaveLength(1);
  });

  it('with a cap of 2 and 3 candidates opens the first 2 and lists the third as unchecked with cappedAt', async () => {
    const fetched: string[] = [];
    const result = await openCandidates([cand(1), cand(2), cand(3)], {
      maxPages: 2,
      fetchAttemptsSoFar: 0,
      fetch: async (url) => {
        fetched.push(url);
        return page(url);
      },
      trail,
    });
    expect(result.opened.map((o) => o.candidate.name)).toEqual(['Site 1', 'Site 2']);
    expect(result.unchecked).toEqual([{ what: 'Site 3 (https://site3.example/)', reason: 'not opened: --max-pages cap reached' }]);
    expect(result.cappedAt).toBe(2);
    expect(result.fetchAttempts).toBe(2);
    expect(fetched).not.toContain('https://site3.example/');
  });

  it('counts fetch attempts so far against the cap', async () => {
    const result = await openCandidates([cand(1), cand(2), cand(3)], { maxPages: 5, fetchAttemptsSoFar: 4, fetch: async (url) => page(url), trail });
    expect(result.opened).toHaveLength(1);
    expect(result.unchecked).toHaveLength(2);
    expect(result.cappedAt).toBe(5);
    expect(result.fetchAttempts).toBe(1);
  });

  it('fetches nothing when the cap is already used up, and still reports the cap', async () => {
    let calls = 0;
    const result = await openCandidates([cand(1)], {
      maxPages: 3,
      fetchAttemptsSoFar: 3,
      fetch: async (url) => {
        calls += 1;
        return page(url);
      },
      trail,
    });
    expect(calls).toBe(0);
    expect(result.opened).toEqual([]);
    expect(result.cappedAt).toBe(3);
    expect(result.fetchAttempts).toBe(0);
  });

  it('chooses which candidates to open before any fetch starts, so the cap is deterministic under concurrency', async () => {
    // The first candidate finishes last; the chosen set must not depend on completion order.
    const result = await openCandidates([cand(1), cand(2), cand(3), cand(4)], {
      maxPages: 3,
      fetchAttemptsSoFar: 0,
      fetch: async (url) => {
        await new Promise((resolve) => setTimeout(resolve, url.includes('site1') ? 30 : 0));
        return page(url);
      },
      trail,
    });
    expect(result.opened.map((o) => o.candidate.name)).toEqual(['Site 1', 'Site 2', 'Site 3']);
    expect(result.unchecked.map((u) => u.what)).toEqual(['Site 4 (https://site4.example/)']);
  });

  it('puts an empty page in unchecked with its status and not in opened', async () => {
    const result = await openCandidates([cand(1), cand(2)], {
      maxPages: 40,
      fetchAttemptsSoFar: 0,
      fetch: async (url) => (url.includes('site1') ? page(url, { empty: true, status: 404, text: '' }) : page(url)),
      trail,
    });
    expect(result.opened.map((o) => o.candidate.name)).toEqual(['Site 2']);
    expect(result.unchecked).toEqual([{ what: 'Site 1 (https://site1.example/)', reason: 'page returned empty or failed to load (status 404)' }]);
    expect(result.fetchAttempts).toBe(2);
    expect(result.cappedAt).toBeUndefined();
  });

  it('reports a robots.txt block with its own reason', async () => {
    const result = await openCandidates([cand(1)], {
      maxPages: 40,
      fetchAttemptsSoFar: 0,
      fetch: async (url) => page(url, { empty: true, status: -1, text: '' }),
      trail,
    });
    expect(result.unchecked).toEqual([{ what: 'Site 1 (https://site1.example/)', reason: 'not opened: robots.txt disallows it' }]);
  });

  it('treats a fetch that throws as a failed page (status 0) instead of throwing', async () => {
    const result = await openCandidates([cand(1)], {
      maxPages: 40,
      fetchAttemptsSoFar: 0,
      fetch: async () => {
        throw new Error('socket hang up');
      },
      trail,
    });
    expect(result.opened).toEqual([]);
    expect(result.unchecked[0]?.reason).toBe('page returned empty or failed to load (status 0)');
    expect(result.fetchAttempts).toBe(1);
  });

  it('keeps candidate priority order in opened regardless of completion order', async () => {
    const result = await openCandidates([cand(1), cand(2), cand(3)], {
      maxPages: 40,
      fetchAttemptsSoFar: 0,
      fetch: async (url) => {
        const n = Number(/site(\d)/.exec(url)?.[1]);
        await new Promise((resolve) => setTimeout(resolve, (4 - n) * 10));
        return page(url);
      },
      trail,
    });
    expect(result.opened.map((o) => o.candidate.name)).toEqual(['Site 1', 'Site 2', 'Site 3']);
  });

  it('writes every fetched page, empty ones too, to the trail', async () => {
    await openCandidates([cand(1), cand(2)], {
      maxPages: 40,
      fetchAttemptsSoFar: 0,
      fetch: async (url) => (url.includes('site1') ? page(url, { empty: true, status: 500, text: '' }) : page(url)),
      trail,
    });
    expect(readdirSync(join(trail.dir, 'pages'))).toHaveLength(2);
    expect(trailLines('decisions.jsonl')).toHaveLength(2);
    expect(JSON.stringify(trailLines('decisions.jsonl'))).toContain('"outcome":"unchecked"');
  });
});

describe('openCandidates: a refused address', () => {
  it('lists it as not opened, with the reason from the page', async () => {
    const result = await openCandidates([cand(1)], {
      maxPages: 40,
      fetchAttemptsSoFar: 0,
      fetch: async (url) => page(url, { status: 0, empty: true, text: '', reason: 'not opened: address is not a public internet host' }),
      trail,
    });
    expect(result.opened).toEqual([]);
    expect(result.unchecked).toEqual([{ what: 'Site 1 (https://site1.example/)', reason: 'not opened: address is not a public internet host' }]);
  });
});
