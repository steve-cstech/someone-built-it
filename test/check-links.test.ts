import { describe, expect, it } from 'vitest';
import { applyLinkChecks, checkLinks, rivalUrl } from '../benchmark/check-links.js';
import type { DraftCase } from '../benchmark/cases.js';

const cases: DraftCase[] = [
  {
    id: 'A',
    idea: 'An idea',
    audience: 'Someone',
    country: 'gb',
    evidence: [],
    known_rivals: [
      { name: 'Good', url: 'https://good.example', source: 'spreadsheet' },
      { name: 'Gone', url: 'https://gone.example/x', source: 'spreadsheet' },
      { name: 'Boom', url: 'https://boom.example', source: 'later-research' },
      { name: 'Moved', url: 'https://moved.example', source: 'later-research' },
    ],
  },
  {
    id: 'B',
    idea: 'Another',
    audience: 'Others',
    country: 'gb',
    evidence: [],
    known_rivals: [{ name: 'Store only', appStoreId: '123456', source: 'held-back-search' }],
  },
];

const stub = async (url: string): Promise<{ status: number }> => {
  if (url.startsWith('https://good.example')) return { status: 200 };
  if (url.startsWith('https://moved.example')) return { status: 301 };
  if (url.startsWith('https://gone.example')) return { status: 404 };
  if (url.includes('id123456')) return { status: 200 };
  throw new Error('network down');
};

describe('checkLinks', () => {
  it('treats 2xx and 3xx as ok, 4xx as not ok, and a thrown error as status 0', async () => {
    const results = await checkLinks(cases, stub);
    const by = Object.fromEntries(results.map((r) => [r.rival, r]));
    expect(by.Good).toMatchObject({ case: 'A', status: 200, ok: true, url: 'https://good.example' });
    expect(by.Moved).toMatchObject({ status: 301, ok: true });
    expect(by.Gone).toMatchObject({ status: 404, ok: false });
    expect(by.Boom).toMatchObject({ status: 0, ok: false });
    expect(results).toHaveLength(5);
  });

  it('checks an App Store only rival by its store address', async () => {
    expect(rivalUrl({ name: 'x', appStoreId: '123456', source: 'spreadsheet' })).toBe('https://apps.apple.com/app/id123456');
    const results = await checkLinks(cases, stub);
    expect(results.find((r) => r.rival === 'Store only')).toMatchObject({ case: 'B', ok: true });
  });

  it('reports a rival with no address as not ok without fetching', async () => {
    const calls: string[] = [];
    const results = await checkLinks(
      [{ ...cases[1], known_rivals: [{ name: 'Nameless', source: 'spreadsheet' }] }],
      async (u) => {
        calls.push(u);
        return { status: 200 };
      },
    );
    expect(results).toEqual([{ case: 'B', rival: 'Nameless', url: '', status: 0, ok: false }]);
    expect(calls).toEqual([]);
  });
});

describe('applyLinkChecks', () => {
  it("sets today's checked_on on ok rivals, leaves failed ones without one, and dates every case", async () => {
    const results = await checkLinks(cases, stub);
    const out = applyLinkChecks(cases, results, '2026-12-10');
    const a = out.find((c) => c.id === 'A')!;
    expect(a.checked_on).toBe('2026-12-10');
    expect(a.known_rivals.find((r) => r.name === 'Good')?.checked_on).toBe('2026-12-10');
    expect(a.known_rivals.find((r) => r.name === 'Moved')?.checked_on).toBe('2026-12-10');
    expect(a.known_rivals.find((r) => r.name === 'Gone')?.checked_on).toBeUndefined();
    expect(a.known_rivals.find((r) => r.name === 'Boom')?.checked_on).toBeUndefined();
    expect(out.find((c) => c.id === 'B')!.known_rivals[0].checked_on).toBe('2026-12-10');
  });

  it('removes an old checked_on when the link now fails', () => {
    const old: DraftCase[] = [
      {
        ...cases[0],
        known_rivals: [{ name: 'Gone', url: 'https://gone.example/x', source: 'spreadsheet', checked_on: '2026-01-01' }],
      },
    ];
    const out = applyLinkChecks(old, [{ case: 'A', rival: 'Gone', url: 'https://gone.example/x', status: 404, ok: false }], '2026-12-10');
    expect(out[0].known_rivals[0].checked_on).toBeUndefined();
  });

  it('does not change the input', async () => {
    const results = await checkLinks(cases, stub);
    applyLinkChecks(cases, results, '2026-12-10');
    expect(cases[0].known_rivals[0].checked_on).toBeUndefined();
  });
});
