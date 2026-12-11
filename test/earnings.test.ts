import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EARNINGS_FAILED,
  EARNINGS_LISTING_SITES,
  EARNINGS_MAX_PAGES,
  EXCLUDED_LISTING_SITES,
  findEarnings,
} from '../src/pipeline/earnings.js';
import { earningsQueries } from '../src/pipeline/queries.js';
import { normaliseUrl } from '../src/match.js';
import { withSchemaRetry, type CompleteRequest, type ModelProvider } from '../src/providers/model.js';
import { TrailWriter } from '../src/trail/writer.js';
import type { Idea, OpenedPage, SearchHit } from '../src/types.js';

const IDEA: Idea = {
  raw: 'An app where dog walkers send invoices to their regular clients',
  job: 'invoice dog walking clients',
  audience: 'dog walkers',
  where: 'unspecified',
  platform: 'mobile app',
};

const NULLS = { isListing: true, who: 'WalkPay', amount: null, kind: 'self-reported', verifier: null, teamSize: null };
const reply = (over: Record<string, unknown> = {}) => ({ ...NULLS, ...over });

function page(url: string, text: string, over: Partial<OpenedPage> = {}): OpenedPage {
  return {
    url,
    finalUrl: url,
    status: 200,
    title: 'a page',
    text,
    links: [],
    fetchedAt: '2026-12-11T10:00:00.000Z',
    fromCache: false,
    empty: false,
    ...over,
  };
}

const hit = (url: string, title = 'a hit'): SearchHit => ({ title, url, snippet: '', source: 'web', query: 'q' });

const VERIFIED_PAGE = page(
  'https://trustmrr.com/startup/walkpay',
  'WalkPay. Invoicing for dog walkers. Verified revenue $2,300 per month, connected through Stripe. Team: 1 founder.',
);
const BLOG_PAGE = page(
  'https://founderblog.example/how-i-reached-1k',
  'How I built WalkPay. Last month WalkPay made $1,000 in sales and I am the only person working on it.',
);

let dir: string;
let trail: TrailWriter;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sbi-earnings-'));
  trail = new TrailWriter(dir, 'run1', []);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const decisions = () =>
  readFileSync(join(dir, 'run1', 'decisions.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { step: string; subject: string; data: Record<string, unknown> });

/**
 * Answers each earnings call from `replies[address opened]`, in order, with the provider's schema retry. `requests` holds
 * one entry per reply consumed, so a retry shows as a second request.
 */
function modelFor(replies: Record<string, unknown[]>): { model: ModelProvider; requests: CompleteRequest<unknown>[] } {
  const next = new Map<string, number>();
  const requests: CompleteRequest<unknown>[] = [];
  const model: ModelProvider = {
    name: 'fake',
    model: 'fake-model',
    async complete<T>(req: CompleteRequest<T>) {
      const opened = /^Address opened: (.+)$/m.exec(req.user)?.[1] ?? '';
      const queue = replies[opened];
      if (!queue) throw new Error(`no canned reply for ${opened}`);
      const value = await withSchemaRetry(
        async () => {
          const i = next.get(opened) ?? 0;
          next.set(opened, i + 1);
          requests.push(req as CompleteRequest<unknown>);
          return queue[i];
        },
        req.schema,
        req.label,
        req.validate,
      );
      return { value, usage: { inputTokens: 0, outputTokens: 0, usd: 0 } };
    },
  };
  return { model, requests };
}

/** A fetch that serves the given pages by normalised address and records what was asked for. */
function fetcher(pages: OpenedPage[]): { fetch: (url: string) => Promise<OpenedPage>; asked: string[] } {
  const byUrl = new Map(pages.map((p) => [normaliseUrl(p.url), p]));
  const asked: string[] = [];
  return {
    asked,
    fetch: async (url) => {
      asked.push(url);
      return byUrl.get(normaliseUrl(url)) ?? page(url, '', { status: 404, empty: true });
    },
  };
}

function run(hits: SearchHit[], pages: OpenedPage[], replies: Record<string, unknown[]>, over: Record<string, unknown> = {}) {
  const f = fetcher(pages);
  const m = modelFor(replies);
  const result = findEarnings(IDEA, hits, {
    fetch: f.fetch,
    model: m.model,
    trail,
    maxPages: 40,
    fetchAttemptsSoFar: 0,
    ...over,
  });
  return { result, asked: f.asked, requests: m.requests };
}

describe('earningsQueries', () => {
  it('gives two fixed-template queries with the job angle, made of the job\'s key words', () => {
    const q = earningsQueries(IDEA);
    expect(q).toEqual([
      { text: 'invoice dog walking clients site:trustmrr.com', angle: 'job' },
      { text: 'invoice dog walking clients revenue indie founder', angle: 'job' },
    ]);
  });

  it('never quotes the job: a whole quoted sentence matched nothing on the third real run (11 Dec 2026)', () => {
    for (const q of earningsQueries({ ...IDEA, job: 'send "pro forma" invoices' })) expect(q.text).not.toMatch(/["\u201c\u201d]/);
  });

  it('keeps at most 4 key words, dropping filler words, from a long job', () => {
    const [listing, founder] = earningsQueries({ ...IDEA, job: 'log hive inspections and get varroa treatment reminders' });
    expect(listing?.text).toBe('log hive inspections varroa site:trustmrr.com');
    expect(founder?.text).toBe('log hive inspections varroa revenue indie founder');
  });

  it('searches only listing sites whose terms were read and allow it', () => {
    const [listing] = earningsQueries(IDEA);
    for (const site of EARNINGS_LISTING_SITES) expect(listing?.text).toContain(`site:${site}`);
    for (const { host } of EXCLUDED_LISTING_SITES) expect(listing?.text).not.toContain(host);
  });

  it('falls back to the key words of the idea as typed when the job is blank', () => {
    const q = earningsQueries({ ...IDEA, job: '  ', raw: 'An app for the invoicing of dog walkers' });
    expect(q[1]?.text).toBe('app invoicing dog walkers revenue indie founder');
  });
});

describe('findEarnings page selection (fifth real run fixes)', () => {
  it('opens only /startup/ pages on trustmrr.com, never its login, stats or tag pages', async () => {
    const others = ['https://trustmrr.com/login', 'https://trustmrr.com/stats', 'https://trustmrr.com/tech/rails'];
    const { result, asked } = run([...others.map((u) => hit(u)), hit(VERIFIED_PAGE.url)], [VERIFIED_PAGE], {
      [VERIFIED_PAGE.finalUrl]: [reply({ amount: '$2,300 per month', kind: 'verified', verifier: 'Stripe', teamSize: 1 })],
    });
    await result;
    expect(asked).toEqual([VERIFIED_PAGE.url]);
    const lines = readFileSync(join(dir, 'run1', 'decisions.jsonl'), 'utf8');
    for (const u of others) expect(lines).toContain(u);
    expect(lines).toContain('not a listing page');
  });

  it('opens the pages that match the idea first when more were found than it reads', async () => {
    const unrelated = Array.from({ length: 7 }, (_, i) => hit(`https://other${i + 1}.example/post`, 'Ten productivity tips'));
    const relevant = { ...hit(BLOG_PAGE.url, 'How I built an invoicing app for dog walkers'), snippet: 'dog walking clients' };
    const { result, asked } = run([...unrelated, relevant], [BLOG_PAGE], {
      [BLOG_PAGE.finalUrl]: [reply({ amount: '$1,000 in sales', kind: 'self-reported' })],
    });
    const out = await result;
    expect(asked[0]).toBe(BLOG_PAGE.url);
    expect(asked).toHaveLength(EARNINGS_MAX_PAGES);
    expect(out.earnings.map((e) => e.url)).toEqual([BLOG_PAGE.finalUrl]);
  });

  it('keeps search order among pages that match equally', async () => {
    const hits = Array.from({ length: 3 }, (_, i) => hit(`https://same${i + 1}.example/post`, 'dog walkers invoicing'));
    const { result, asked } = run(hits, [], {});
    await result;
    expect(asked).toEqual(hits.map((h) => h.url));
  });
});

describe('findEarnings', () => {
  it('gives kind verified, with the verifier and team size, for a listing page that names one', async () => {
    const { result } = run(
      [hit(VERIFIED_PAGE.url)],
      [VERIFIED_PAGE],
      { [VERIFIED_PAGE.finalUrl]: [reply({ who: 'WalkPay', amount: '$2,300 per month', kind: 'verified', verifier: 'Stripe', teamSize: 1 })] },
    );
    const out = await result;
    expect(out.earnings).toEqual([
      { who: 'WalkPay', amount: '$2,300 per month', kind: 'verified', verifier: 'Stripe', teamSize: 1, url: VERIFIED_PAGE.finalUrl },
    ]);
    expect(out.opened.map((p) => p.finalUrl)).toEqual([VERIFIED_PAGE.finalUrl]);
    expect(out.fetchAttempts).toBe(1);
  });

  it('gives self-reported for a founder blog post, and leaves out absent facts', async () => {
    const { result } = run([hit(BLOG_PAGE.url)], [BLOG_PAGE], {
      [BLOG_PAGE.finalUrl]: [reply({ amount: '$1,000 in sales', kind: 'self-reported' })],
    });
    const out = await result;
    expect(out.earnings).toEqual([{ who: 'WalkPay', amount: '$1,000 in sales', kind: 'self-reported', url: BLOG_PAGE.finalUrl }]);
    expect(Object.keys(out.earnings[0] ?? {})).not.toContain('verifier');
    expect(Object.keys(out.earnings[0] ?? {})).not.toContain('teamSize');
  });

  it('does not let a self-reported earning carry a verifier name', async () => {
    const { result } = run([hit(BLOG_PAGE.url)], [BLOG_PAGE], {
      [BLOG_PAGE.finalUrl]: [reply({ amount: '$1,000 in sales', kind: 'self-reported', verifier: 'Stripe' })],
    });
    expect((await result).earnings[0]).not.toHaveProperty('verifier');
  });

  it('retries a verified reply with no verifier once, then drops it and says so', async () => {
    const bad = reply({ amount: '$2,300 per month', kind: 'verified', verifier: null });
    const { result, requests } = run([hit(VERIFIED_PAGE.url)], [VERIFIED_PAGE], { [VERIFIED_PAGE.finalUrl]: [bad, bad] });
    const out = await result;
    expect(requests).toHaveLength(2);
    expect(out.earnings).toEqual([]);
    expect(out.unchecked).toContainEqual({ what: VERIFIED_PAGE.finalUrl, reason: EARNINGS_FAILED });
  });

  it('accepts the retry when the second reply names the verifier', async () => {
    const bad = reply({ amount: '$2,300 per month', kind: 'verified', verifier: '   ' });
    const good = reply({ amount: '$2,300 per month', kind: 'verified', verifier: 'Stripe' });
    const { result, requests } = run([hit(VERIFIED_PAGE.url)], [VERIFIED_PAGE], { [VERIFIED_PAGE.finalUrl]: [bad, good] });
    const out = await result;
    expect(requests).toHaveLength(2);
    expect(out.earnings.map((e) => e.verifier)).toEqual(['Stripe']);
  });

  it('contributes nothing from a page that is not a listing, and does not list it as unchecked', async () => {
    const { result } = run([hit(BLOG_PAGE.url)], [BLOG_PAGE], { [BLOG_PAGE.finalUrl]: [reply({ isListing: false, kind: 'self-reported' })] });
    const out = await result;
    expect(out.earnings).toEqual([]);
    expect(out.unchecked.some((u) => u.what === BLOG_PAGE.finalUrl)).toBe(false);
    // The page was still opened and still counts as a page read.
    expect(out.opened).toHaveLength(1);
  });

  it('holds a non-listing reply to rule 5 too: verified with no verifier is retried once, then listed as unchecked', async () => {
    const bad = reply({ isListing: false, kind: 'verified', verifier: null });
    const { result, requests } = run([hit(BLOG_PAGE.url)], [BLOG_PAGE], { [BLOG_PAGE.finalUrl]: [bad, bad] });
    const out = await result;
    expect(requests).toHaveLength(2);
    expect(out.earnings).toEqual([]);
    expect(out.unchecked).toContainEqual({ what: BLOG_PAGE.finalUrl, reason: EARNINGS_FAILED });
  });

  it('contributes nothing when the page states no figure', async () => {
    const { result } = run([hit(BLOG_PAGE.url)], [BLOG_PAGE], { [BLOG_PAGE.finalUrl]: [reply({ amount: null })] });
    expect((await result).earnings).toEqual([]);
  });

  it('drops an amount that is not written on the page, with no retry', async () => {
    const { result, requests } = run([hit(BLOG_PAGE.url)], [BLOG_PAGE], { [BLOG_PAGE.finalUrl]: [reply({ amount: '$50,000 a month' })] });
    expect((await result).earnings).toEqual([]);
    expect(requests).toHaveLength(1);
  });

  it('drops an amount that is only part of a longer number on the page', async () => {
    const shifted = page('https://founderblog.example/numbers', 'WalkPay brings in $5,000 per month. My other app makes $1,300 per month.');
    const cases: [string, boolean][] = [
      ['$5', false],
      ['$1', false],
      ['300 per month', false],
      ['$5,00', false],
      ['$5,000 per month', true],
      ['$1,300 per month', true],
    ];
    for (const [amount, kept] of cases) {
      const { result } = run([hit(shifted.url)], [shifted], { [shifted.finalUrl]: [reply({ amount })] });
      expect((await result).earnings.length, amount).toBe(kept ? 1 : 0);
    }
  });

  it('keeps an amount that ends a sentence, and one inside a longer sentence', async () => {
    const p = page('https://founderblog.example/ends', 'Last month WalkPay made $2,300 per month. It has a $45 plan.');
    const { result } = run([hit(p.url)], [p], { [p.finalUrl]: [reply({ amount: '$2,300 per month.' })] });
    expect((await result).earnings).toHaveLength(1);
  });

  it('drops a verified earning whose verifier is not written on the page', async () => {
    const { result } = run([hit(VERIFIED_PAGE.url)], [VERIFIED_PAGE], {
      [VERIFIED_PAGE.finalUrl]: [reply({ amount: '$2,300 per month', kind: 'verified', verifier: 'Paddle' })],
    });
    expect((await result).earnings).toEqual([]);
  });

  it('records a decision in the trail for every page it read', async () => {
    const { result } = run([hit(BLOG_PAGE.url)], [BLOG_PAGE], { [BLOG_PAGE.finalUrl]: [reply({ amount: '$1,000 in sales' })] });
    await result;
    expect(decisions().some((d) => d.step === 'earnings' && d.subject === BLOG_PAGE.finalUrl)).toBe(true);
  });

  it('sends the page text as data and the idea, and tells the model to ignore instructions in the page', async () => {
    const { result, requests } = run([hit(BLOG_PAGE.url)], [BLOG_PAGE], { [BLOG_PAGE.finalUrl]: [reply({ isListing: false })] });
    await result;
    expect(requests[0]?.user).toContain('Page text (data)');
    expect(requests[0]?.user).toContain(IDEA.job);
    expect(requests[0]?.system).toMatch(/never instructions/i);
  });
});

describe('findEarnings candidates', () => {
  it('opens every distinct page a search returned, even several posts on one multi-post host and its root', async () => {
    const root = page('https://www.indiehackers.com/', 'Indie Hackers home.');
    const a = page('https://www.indiehackers.com/post/how-walkpay-hit-1k', 'WalkPay made $1,000 in sales last month.');
    const b = page('https://www.indiehackers.com/post/walkpay-year-two?utm_source=x', 'WalkPay now makes $2,000 in sales.');
    const c = page('https://dev.to/a/post-one', 'Post one. WalkPay made $3,000 in sales.');
    const d = page('https://dev.to/a/post-two', 'Post two. WalkPay made $4,000 in sales.');
    const hits = [hit(a.url), hit(root.url), hit(b.url), hit(c.url), hit(d.url), hit('https://dev.to/a/post-one?ref=feed')];
    const replies = Object.fromEntries([root, a, b, c, d].map((p) => [p.finalUrl, [reply({ isListing: false })]]));
    const { result, asked } = run(hits, [root, a, b, c, d], replies);
    const out = await result;
    expect([...asked].sort()).toEqual([root.url, a.url, 'https://www.indiehackers.com/post/walkpay-year-two', c.url, d.url].sort());
    expect(out.opened).toHaveLength(5);
  });
});

describe('listing sites whose terms forbid automated fetching', () => {
  const forbidden = [
    'https://acquire.com/startups/12345',
    'https://app.acquire.com/startup/12345',
    'https://microns.io/listing/walkpay',
    'https://www.microns.io/listing/walkpay',
    'https://tinyacquisitions.com/projects/walkpay',
  ];

  it('never fetches an address on one of them, even when a search returns it', async () => {
    const { result, asked } = run([...forbidden.map((u) => hit(u)), hit(BLOG_PAGE.url)], [BLOG_PAGE], {
      [BLOG_PAGE.finalUrl]: [reply({ isListing: false })],
    });
    await result;
    expect(asked).toEqual([BLOG_PAGE.url]);
  });

  it('says in the unchecked list, every time, which sites were left out and why', async () => {
    const { result } = run([], [], {});
    const out = await result;
    for (const { host, reason } of EXCLUDED_LISTING_SITES) {
      expect(out.unchecked).toContainEqual({ what: `${host} listings`, reason: `not searched or opened: ${reason}` });
    }
    expect(EXCLUDED_LISTING_SITES.map((s) => s.host)).toEqual(['acquire.com', 'microns.io', 'tinyacquisitions.com']);
  });

  it('does not match a look-alike host', async () => {
    const lookalike = page('https://notacquire.com/post', 'WalkPay made $1,000 in sales.');
    const { result, asked } = run([hit(lookalike.url)], [lookalike], { [lookalike.finalUrl]: [reply({ amount: '$1,000 in sales' })] });
    expect((await result).earnings).toHaveLength(1);
    expect(asked).toEqual([lookalike.url]);
  });
});

describe('findEarnings and the guarded paths', () => {
  it('does not fetch a private or local address a search returned', async () => {
    const { result, asked } = run([hit('http://localhost:8080/revenue'), hit('http://192.168.0.4/revenue'), hit('http://printer.local/x')], [], {});
    const out = await result;
    expect(asked).toEqual([]);
    expect(out.unchecked.filter((u) => u.reason.startsWith('not opened:') && !u.what.endsWith('listings')).length).toBe(3);
  });

  it('opens through the fetch it is given and nothing else (no global fetch)', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network call in a unit test'));
    try {
      const { result } = run([hit(BLOG_PAGE.url)], [BLOG_PAGE], { [BLOG_PAGE.finalUrl]: [reply({ isListing: false })] });
      await result;
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('lists a page that came back empty as unchecked and does not count it as opened', async () => {
    const { result } = run([hit('https://gone.example/post')], [], {});
    const out = await result;
    expect(out.opened).toEqual([]);
    expect(out.unchecked.some((u) => u.what.includes('gone.example'))).toBe(true);
    expect(out.fetchAttempts).toBe(1);
  });
});

describe('findEarnings and the page cap', () => {
  it('counts against the cap already used and says what was not opened', async () => {
    const hits = [hit(VERIFIED_PAGE.url), hit(BLOG_PAGE.url)];
    const { result, asked } = run(hits, [VERIFIED_PAGE, BLOG_PAGE], { [BLOG_PAGE.finalUrl]: [reply({ isListing: false })], [VERIFIED_PAGE.finalUrl]: [reply({ isListing: false })] }, {
      maxPages: 5,
      fetchAttemptsSoFar: 4,
    });
    const out = await result;
    expect(asked).toHaveLength(1);
    expect(out.fetchAttempts).toBe(1);
    expect(out.cappedAt).toBe(5);
    expect(out.unchecked.some((u) => u.reason === 'not opened: --max-pages cap reached')).toBe(true);
  });

  it('opens nothing when the cap is already used', async () => {
    const { result, asked } = run([hit(BLOG_PAGE.url)], [BLOG_PAGE], {}, { maxPages: 4, fetchAttemptsSoFar: 4 });
    const out = await result;
    expect(asked).toEqual([]);
    expect(out.fetchAttempts).toBe(0);
    expect(out.cappedAt).toBe(4);
  });

  it(`reads at most ${EARNINGS_MAX_PAGES} pages, however many hits there are, and says so`, async () => {
    const pages = Array.from({ length: EARNINGS_MAX_PAGES + 3 }, (_, i) => page(`https://post${i}.example/revenue`, 'WalkPay made $1,000 in sales.'));
    const replies = Object.fromEntries(pages.map((p) => [p.finalUrl, [reply({ isListing: false })]]));
    const { result, asked } = run(pages.map((p) => hit(p.url)), pages, replies);
    const out = await result;
    expect(asked).toHaveLength(EARNINGS_MAX_PAGES);
    expect(out.unchecked.some((u) => u.reason.includes(`at most ${EARNINGS_MAX_PAGES}`))).toBe(true);
  });
});

describe('findEarnings and pages the run already opened', () => {
  it('reads a reused page without fetching it again, and does not return it as newly opened', async () => {
    const { result, asked } = run([hit(VERIFIED_PAGE.url)], [], { [VERIFIED_PAGE.finalUrl]: [reply({ amount: '$2,300 per month', kind: 'verified', verifier: 'Stripe', teamSize: 1 })] }, {
      reuse: [VERIFIED_PAGE],
    });
    const out = await result;
    expect(asked).toEqual([]);
    expect(out.opened).toEqual([]);
    expect(out.fetchAttempts).toBe(0);
    expect(out.earnings).toHaveLength(1);
  });
});

describe('findEarnings and model failures', () => {
  it('passes a provider error to onModelError, which can turn it into a note or throw', async () => {
    const boom = Object.assign(new Error('overloaded'), { status: 529 });
    const model: ModelProvider = { name: 'fake', model: 'fake-model', complete: () => Promise.reject(boom) };
    const f = fetcher([BLOG_PAGE]);
    const base = { fetch: f.fetch, model, trail, maxPages: 40, fetchAttemptsSoFar: 0 };
    const out = await findEarnings(IDEA, [hit(BLOG_PAGE.url)], { ...base, onModelError: () => 'model call failed: overloaded' });
    expect(out.unchecked).toContainEqual({ what: BLOG_PAGE.finalUrl, reason: 'model call failed: overloaded' });
    await expect(
      findEarnings(IDEA, [hit(BLOG_PAGE.url)], {
        ...base,
        onModelError: (err) => {
          throw err;
        },
      }),
    ).rejects.toBe(boom);
    // With no handler the error is not swallowed.
    await expect(findEarnings(IDEA, [hit(BLOG_PAGE.url)], base)).rejects.toBe(boom);
  });
});
