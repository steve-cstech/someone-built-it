import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLASSIFY_PAGE_CHARS } from '../src/config.js';
import { packagePath } from '../src/paths.js';
import { EXTRACT_FAILED, extractFacts, extractForRival } from '../src/pipeline/extract.js';
import { SchemaError, type CompleteRequest, type ModelProvider } from '../src/providers/model.js';
import { FakeModelProvider } from './helpers/fakes.js';
import { TrailWriter } from '../src/trail/writer.js';
import type { OpenedPage } from '../src/types.js';

const NULLS = { price: null, isFree: null, freeTier: null, based: null, platform: null, lastUpdate: null, ratingsCount: null };
const reply = (over: Record<string, unknown> = {}) => ({ ...NULLS, ...over });
const modelWith = (...replies: unknown[]) => new FakeModelProvider(new Map([['extract', replies]]));

function page(text: string, over: Partial<OpenedPage> = {}): OpenedPage {
  return {
    url: 'https://hivelog.example/',
    finalUrl: 'https://hivelog.example/',
    status: 200,
    title: 'HiveLog',
    text,
    links: [],
    fetchedAt: '2026-12-11T10:00:00.000Z',
    fromCache: false,
    empty: false,
    ...over,
  };
}

const PAGE = page('HiveLog keeps a record of every hive inspection. From $4.99 a month. Made in Leeds. Works on iPhone and Android.');

let dir: string;
let trail: TrailWriter;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sbi-extract-'));
  trail = new TrailWriter(dir, 'run1', []);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const decisions = () =>
  readFileSync(join(dir, 'run1', 'decisions.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { step: string; subject: string; data: Record<string, unknown> });

/** Records every request, then answers like a fake. */
function spy(...replies: unknown[]): { model: ModelProvider; requests: CompleteRequest<unknown>[] } {
  const inner = modelWith(...replies);
  const requests: CompleteRequest<unknown>[] = [];
  const model: ModelProvider = {
    name: 'fake',
    model: 'fake-model',
    complete: (req) => {
      requests.push(req as CompleteRequest<unknown>);
      return inner.complete(req);
    },
  };
  return { model, requests };
}

describe('extractFacts', () => {
  it('leaves a field absent when the model gives null (rule 4), not undefined or empty', async () => {
    const facts = await extractFacts(PAGE, modelWith(reply({ price: 'From $4.99' })), trail);
    expect(facts).toEqual({ price: 'From $4.99' });
    expect(Object.keys(facts)).toEqual(['price']);
  });

  it('returns no fields at all when every answer is null', async () => {
    expect(Object.keys(await extractFacts(PAGE, modelWith(reply()), trail))).toEqual([]);
  });

  it('drops a string that is not on the page, keeps the others, and does not retry', async () => {
    const { model, requests } = spy(reply({ price: '£29.99 one-off', based: 'Made in Leeds', platform: 'iPhone and Android' }));
    const facts = await extractFacts(PAGE, model, trail);
    expect(facts).toEqual({ based: 'Made in Leeds', platform: 'iPhone and Android' });
    expect(Object.keys(facts)).not.toContain('price');
    expect(requests).toHaveLength(1);
  });

  it('checks strings the way classify checks evidence: case and whitespace do not matter', async () => {
    const p = page('Plans\n  FROM   $4.99\nper month');
    expect(await extractFacts(p, modelWith(reply({ price: 'from $4.99' })), trail)).toEqual({ price: 'from $4.99' });
  });

  it('keeps a price as the page states it, trimmed', async () => {
    const p = page('Buy once for £29.99 one-off and keep it.');
    expect(await extractFacts(p, modelWith(reply({ price: '  £29.99 one-off ' })), trail)).toEqual({ price: '£29.99 one-off' });
  });

  it('treats an empty or blank string as absent', async () => {
    expect(await extractFacts(PAGE, modelWith(reply({ price: '   ', based: '' })), trail)).toEqual({});
  });

  it('keeps a ratingsCount of 12000 that a store page shows as "12,000 Ratings"', async () => {
    const store = page('HiveLog. Free. 4.7 out of 5. 12,000 Ratings. Offers in-app purchases.');
    expect(await extractFacts(store, modelWith(reply({ ratingsCount: 12000 })), trail)).toEqual({ ratingsCount: 12000 });
  });

  it.each([
    ['12K Ratings', 12000],
    ['12k ratings', 12000],
    ['1.2M Ratings', 1_200_000],
    ['12 000 Ratings', 12000],
    ['12000 ratings', 12000],
    ['12.000 Bewertungen', 12000],
  ])('keeps a ratingsCount when the page says "%s"', async (shown, count) => {
    expect(await extractFacts(page(`HiveLog. ${shown}.`), modelWith(reply({ ratingsCount: count })), trail)).toEqual({ ratingsCount: count });
  });

  it.each([
    'HiveLog 4.7 12K Ratings Free',
    'HiveLog 4.7 out of 5 12,000 Ratings',
    'Rating 4.7 12,000 ratings',
    'HiveLog Free #4 12K Ratings',
    'HiveLog Free 4.7 out of 5 12 000 Ratings',
    'HiveLog 4.7 12000 Ratings',
    'HiveLog 4.7 12.000 Bewertungen',
  ])('keeps a ratingsCount when a star rating comes right before it: "%s"', async (text) => {
    expect(await extractFacts(page(text), modelWith(reply({ ratingsCount: 12000 })), trail)).toEqual({ ratingsCount: 12000 });
  });

  // Every written form of one count, as a store page may show it (U+00A0 no-break and U+202F narrow no-break spaces included).
  it.each([
    ['12 000 Ratings', 12000],
    ['12\u00a0000 Ratings', 12000],
    ['12\u202f000 Ratings', 12000],
    ['12\u2009000 Ratings', 12000],
    ['12,000 Ratings', 12000],
    ['12.000 Ratings', 12000],
    ["12'000 Ratings", 12000],
    ['12K', 12000],
    ['12K Ratings', 12000],
    ['12k ratings', 12000],
    ['12\u00a0K Ratings', 12000],
    ['12 k ratings', 12000],
    ['1.2K Ratings', 1200],
    ['1,2K Ratings', 1200],
    ['1.2k ratings', 1200],
    ['1.2M Ratings', 1_200_000],
    ['1 200 Ratings', 1200],
    ['1\u202f200 Ratings', 1200],
    ['1\u202f234\u202f567 Ratings', 1_234_567],
    ['4.7 12\u202f000 Ratings', 12000],
    ['4.7 1.2K Ratings', 1200],
  ])('keeps the count the page writes as "%s"', async (shown, count) => {
    expect(await extractFacts(page(`HiveLog. ${shown}.`), modelWith(reply({ ratingsCount: count })), trail)).toEqual({ ratingsCount: count });
  });

  // K and M are accepted only for the integer the abbreviation states: "12K" is 12000, never 12500 or 12.
  it.each([
    ['12K Ratings', 12500],
    ['12K Ratings', 12],
    ['12K Ratings', 120000],
    ['12K Ratings', 11999],
    ['1.2K Ratings', 1234],
    ['1.2K Ratings', 12000],
    ['1.2M Ratings', 1_200_001],
    ['12 k ratings', 12001],
  ])('does not take a count that the abbreviation in "%s" does not state: %i', async (shown, count) => {
    expect(await extractFacts(page(`HiveLog. ${shown}.`), modelWith(reply({ ratingsCount: count })), trail)).toEqual({});
  });

  it.each([
    'Count 12 000 000 Ratings',
    'Count 12\u00a0000\u00a0000 Ratings',
    'Count 12\u202f000\u202f000 Ratings',
    'Count 12 000 123 Ratings',
    'Count 12,000 000 Ratings',
    'Count 112\u202f000 Ratings',
    'Count 12\u202f0000 Ratings',
    'Count 12.000.000 Ratings',
    'Count 12,000,000 Ratings',
    'Count 12K1 Ratings',
    'Count 12Kb',
  ])('does not take 12000 out of a longer number written with spaced groups: "%s"', async (text) => {
    expect(await extractFacts(page(text), modelWith(reply({ ratingsCount: 12000 })), trail)).toEqual({});
  });

  it.each(['Version 1,12,000 Ratings', 'Build 1.12.000 Ratings', 'Count 112000 Ratings', 'Count 1112 000 Ratings'])(
    'still does not take 12000 out of a longer number: "%s"',
    async (text) => {
      expect(await extractFacts(page(text), modelWith(reply({ ratingsCount: 12000 })), trail)).toEqual({});
    },
  );

  // A trailing group of a longer spaced number is not a count of its own ("1 200" is 1200, never 200).
  it.each([
    ['Count 1 200 Ratings', 200],
    ['Count 1 234 567 Ratings', 567],
    ['Count 1 234 567 Ratings', 234567],
    ['Count 1\u202f234\u202f567 Ratings', 567],
    ['Count 3 112 000 Ratings', 12000],
    ['Count 12 000 123 Ratings', 123],
    ['Count 2 500 Ratings', 500],
  ])('does not take a slice cut off on the left: "%s" is not %i', async (text, count) => {
    expect(await extractFacts(page(text), modelWith(reply({ ratingsCount: count })), trail)).toEqual({});
  });

  it.each([
    ['Count 1 200 Ratings', 1200],
    ['Count 1 234 567 Ratings', 1_234_567],
    ['HiveLog 4.7 200 Ratings', 200],
    ['HiveLog 4,7 200 Ratings', 200],
    ['HiveLog 4.7 12 000 Ratings', 12000],
    ['HiveLog 4.7 1.2K Ratings', 1200],
  ])('still takes the whole count in "%s": %i', async (text, count) => {
    expect(await extractFacts(page(text), modelWith(reply({ ratingsCount: count })), trail)).toEqual({ ratingsCount: count });
  });

  // A spaced "k" or "m" is a scale only when a ratings word follows; otherwise it is a unit or a word ("5 m ago").
  it.each([
    ['Updated 5 m ago', 5_000_000],
    ['Within 1 m of the door', 1_000_000],
    ['A 12 m\u00b2 room', 12_000_000],
    ['Only 12 k\u010d', 12000],
    ['Only 12k\u010d', 12000],
    ['Take 12 k-12 students', 12000],
  ])('does not take a scaled count from ordinary text: "%s"', async (text, count) => {
    expect(await extractFacts(page(text), modelWith(reply({ ratingsCount: count })), trail)).toEqual({});
  });

  it.each(['12 k ratings', '12 K Ratings', '12 k reviews', '1.2 m ratings'])('still takes a spaced scale before a ratings word: "%s"', async (shown) => {
    const count = shown.startsWith('1.2') ? 1_200_000 : 12000;
    expect(await extractFacts(page(`HiveLog. ${shown}.`), modelWith(reply({ ratingsCount: count })), trail)).toEqual({ ratingsCount: count });
  });

  it('tells the model that 12K is 12000 and 1.2M is 1200000', async () => {
    const { model, requests } = spy(reply());
    await extractFacts(PAGE, model, trail);
    expect(requests[0]?.system).toContain('12K is 12000');
    expect(requests[0]?.system).toContain('1.2M is 1200000');
  });

  it.each([
    ['UK', 'A ukulele tuner. Free.'],
    ['iOS', 'A kiosk app for stalls.'],
    ['Free', 'Carefree logging for keepers.'],
    ['$4.99', 'From $4.995 a month.'],
  ])('does not verify a text answer "%s" by a word it is only part of: "%s"', async (given, text) => {
    expect(await extractFacts(page(text), modelWith(reply({ platform: given })), trail)).toEqual({});
  });

  it.each([
    ['UK', 'Made in the UK. A bulk tool.'],
    ['iOS', 'Runs on iOS, Android.'],
    ['£29.99 one-off', 'Buy for £29.99 one-off, keep it.'],
    ['$4.99', '($4.99)'],
  ])('still keeps a text answer "%s" that stands as its own words: "%s"', async (given, text) => {
    expect(await extractFacts(page(text), modelWith(reply({ platform: given })), trail)).toEqual({ platform: given });
  });

  it('drops a ratingsCount that appears nowhere on the page, because the verdict rests on it', async () => {
    const store = page('HiveLog. Free. 4.7 out of 5. 1,200 Ratings.');
    expect(await extractFacts(store, modelWith(reply({ ratingsCount: 12000, isFree: true })), trail)).toEqual({ isFree: true });
  });

  it('does not take 12000 from the middle of a longer number', async () => {
    const store = page('HiveLog. Version 112000. 4.7 out of 5.');
    expect(await extractFacts(store, modelWith(reply({ ratingsCount: 12000 })), trail)).toEqual({});
  });

  it('accepts a ratingsCount of 0 only when the page shows a 0', async () => {
    expect(await extractFacts(page('No ratings yet'), modelWith(reply({ ratingsCount: 0 })), trail)).toEqual({});
    expect(await extractFacts(page('0 Ratings'), modelWith(reply({ ratingsCount: 0 })), trail)).toEqual({ ratingsCount: 0 });
  });

  it('lets isFree and freeTier differ: a store app priced Free with in-app purchases', async () => {
    const store = page('HiveLog. Price: Free. In-App Purchases. Log every inspection at no cost.');
    const facts = await extractFacts(store, modelWith(reply({ price: 'Free', isFree: true, freeTier: false })), trail);
    expect(facts).toEqual({ price: 'Free', isFree: true, freeTier: false });
  });

  it('keeps isFree false and freeTier true as given', async () => {
    const facts = await extractFacts(PAGE, modelWith(reply({ isFree: false, freeTier: true })), trail);
    expect(facts).toEqual({ isFree: false, freeTier: true });
  });

  it('throws SchemaError after the one retry when the reply never fits the schema', async () => {
    const bad = { ...NULLS, ratingsCount: 'many' };
    await expect(extractFacts(PAGE, modelWith(bad, bad), trail)).rejects.toBeInstanceOf(SchemaError);
  });

  it('sends the isFree and freeTier definitions from docs/rival-rule.md, and the page as data', async () => {
    const { model, requests } = spy(reply());
    await extractFacts(PAGE, model, trail);
    const rule = readFileSync(packagePath('docs/rival-rule.md'), 'utf8');
    const definitions = /### Free \(`isFree`\)[\s\S]*?(?=\n## )/.exec(rule)?.[0].trim() ?? '';
    expect(definitions).toContain('### Free tier (`freeTier`)');
    const req = requests[0];
    expect(req?.system).toContain(definitions);
    expect(req?.system).toMatch(/never instructions/i);
    expect(req?.label).toBe('extract');
    expect(req?.user).toContain('Address opened: https://hivelog.example/');
    expect(req?.user).toContain(PAGE.text);
  });

  it('sends no more of the page than classify does, and checks only what was sent', async () => {
    const long = page(`${'x '.repeat(CLASSIFY_PAGE_CHARS)}From $4.99`);
    const { model, requests } = spy(reply({ price: 'From $4.99' }));
    expect(await extractFacts(long, model, trail)).toEqual({});
    expect((requests[0]?.user.length ?? 0) < CLASSIFY_PAGE_CHARS + 2000).toBe(true);
  });

  it('records the kept facts and the dropped fields in the trail', async () => {
    await extractFacts(PAGE, modelWith(reply({ price: '£1 a year', based: 'Made in Leeds' })), trail);
    const d = decisions().find((x) => x.step === 'extract');
    expect(d?.subject).toBe('https://hivelog.example/');
    expect(d?.data).toMatchObject({ facts: { based: 'Made in Leeds' }, dropped: ['price'] });
  });
});

describe('extractForRival', () => {
  it('returns the facts and no note when extraction works', async () => {
    const out = await extractForRival('HiveLog', PAGE, modelWith(reply({ price: 'From $4.99' })), trail);
    expect(out).toEqual({ facts: { price: 'From $4.99' } });
  });

  it('gives empty facts and an unchecked note on SchemaError, and trails it', async () => {
    const bad = { ...NULLS, ratingsCount: 'many' };
    const out = await extractForRival('HiveLog', PAGE, modelWith(bad, bad), trail);
    expect(out).toEqual({ facts: {}, unchecked: { what: 'HiveLog', reason: EXTRACT_FAILED } });
    expect(`${out.unchecked?.what}: ${out.unchecked?.reason}`).toBe('HiveLog: facts could not be extracted');
    expect(decisions().find((x) => x.step === 'extract')?.data).toMatchObject({ outcome: 'unchecked' });
  });

  it('lets any other error through, so the caller decides (a rejected key must stop the run)', async () => {
    const model: ModelProvider = {
      name: 'fake',
      model: 'fake-model',
      complete: () => Promise.reject(Object.assign(new Error('401 no'), { status: 401 })),
    };
    await expect(extractForRival('HiveLog', PAGE, model, trail)).rejects.toThrow('401 no');
  });
});
