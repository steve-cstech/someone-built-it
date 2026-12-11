import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLASSIFY_MAX_LINKS, CLASSIFY_PAGE_CHARS } from '../src/config.js';
import { packagePath } from '../src/paths.js';
import { classify, EVIDENCE_TOO_SHORT } from '../src/pipeline/classify.js';
import type { CompleteRequest, ModelProvider } from '../src/providers/model.js';
import { FakeModelProvider } from './helpers/fakes.js';
import { TrailWriter } from '../src/trail/writer.js';
import type { Candidate, Idea, OpenedPage } from '../src/types.js';

const IDEA: Idea = {
  raw: 'An app that lets beekeepers log hive inspections',
  job: 'log hive inspections',
  audience: 'beekeepers',
  where: 'unspecified',
  platform: 'app',
};

const SENTENCE = 'HiveLog keeps a dated record of every hive inspection for hobby beekeepers.';

function page(over: Partial<OpenedPage> = {}): OpenedPage {
  return {
    url: 'https://hivelog.example/',
    finalUrl: 'https://hivelog.example/',
    status: 200,
    title: 'HiveLog',
    text: `Welcome. ${SENTENCE} Free for two hives.`,
    links: [],
    fetchedAt: '2026-12-11T10:00:00.000Z',
    fromCache: false,
    empty: false,
    ...over,
  };
}

function candidate(over: Partial<Candidate> = {}): Candidate {
  return {
    key: 'domain:hivelog.example',
    name: 'HiveLog',
    url: 'https://hivelog.example/',
    firstFoundIn: { source: 'web', query: 'hive inspection app' },
    ...over,
  };
}

const reply = (over: Record<string, unknown> = {}) => ({
  sameJob: true,
  sameAudience: true,
  liveInCountry: true,
  evidence: SENTENCE,
  namedProducts: [],
  ...over,
});

const modelWith = (...replies: unknown[]) => new FakeModelProvider(new Map([['classify', replies]]));

let dir: string;
let trail: TrailWriter;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sbi-classify-'));
  trail = new TrailWriter(dir, 'run1', []);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('classify labels (computed in code, not taken from the model)', () => {
  it.each([
    ['direct', { sameJob: true, sameAudience: true, liveInCountry: true }],
    ['partial', { sameJob: true, sameAudience: false, liveInCountry: true }],
    ['not-relevant', { sameJob: true, sameAudience: false, liveInCountry: false }],
    ['not-relevant', { sameJob: true, sameAudience: true, liveInCountry: false }],
    ['not-relevant', { sameJob: false, sameAudience: true, liveInCountry: true }],
    ['not-relevant', { sameJob: false, sameAudience: false, liveInCountry: true }],
  ])('gives %s for %j', async (label, flags) => {
    const out = await classify(IDEA, 'gb', { candidate: candidate(), page: page() }, modelWith(reply(flags)), trail);
    expect('classification' in out).toBe(true);
    if (!('classification' in out)) return;
    expect(out.classification.label).toBe(label);
    expect(out.classification.sameJob).toBe(flags.sameJob);
    expect(out.classification.sameAudience).toBe(flags.sameAudience);
    expect(out.classification.liveInCountry).toBe(flags.liveInCountry);
    expect(out.classification.evidence).toBe(SENTENCE);
  });

  it('ignores a label field the model adds on its own', async () => {
    const out = await classify(
      IDEA,
      'gb',
      { candidate: candidate(), page: page() },
      modelWith(reply({ sameAudience: false, label: 'direct' })),
      trail,
    );
    if (!('classification' in out)) throw new Error('expected a classification');
    expect(out.classification.label).toBe('partial');
  });

  it('returns the same candidate and page it was given', async () => {
    const input = { candidate: candidate(), page: page() };
    const out = await classify(IDEA, 'gb', input, modelWith(reply()), trail);
    expect(out.candidate).toBe(input.candidate);
    if ('page' in out) expect(out.page).toBe(input.page);
  });
});

describe('classify evidence check', () => {
  it('accepts evidence that differs from the page only in case and whitespace', async () => {
    const p = page({ text: 'Intro.\n  HiveLog keeps a dated record\n   of every hive inspection for hobby beekeepers.  More.' });
    const out = await classify(
      IDEA,
      'gb',
      { candidate: candidate(), page: p },
      modelWith(reply({ evidence: 'hivelog KEEPS a dated record of every hive inspection for hobby beekeepers.' })),
      trail,
    );
    expect('classification' in out).toBe(true);
  });

  it('retries once when the evidence is not on the page, and uses the second reply', async () => {
    const out = await classify(
      IDEA,
      'gb',
      { candidate: candidate(), page: page() },
      modelWith(reply({ evidence: 'The leading hive app, loved by everyone.' }), reply()),
      trail,
    );
    expect('classification' in out).toBe(true);
  });

  it('returns unchecked with the evidence reason after two replies whose evidence is not on the page', async () => {
    const bad = reply({ evidence: 'A sentence the page never says.' });
    const out = await classify(IDEA, 'gb', { candidate: candidate(), page: page() }, modelWith(bad, bad), trail);
    expect(out).toEqual({
      candidate: candidate(),
      unchecked: { what: 'HiveLog (https://hivelog.example/)', reason: 'classification evidence not found on page' },
    });
  });

  it('does not accept blank evidence, which is a substring of every page', async () => {
    const bad = reply({ evidence: '   ' });
    const out = await classify(IDEA, 'gb', { candidate: candidate(), page: page() }, modelWith(bad, bad), trail);
    expect('unchecked' in out && out.unchecked.reason).toBe('classification evidence not found on page');
  });

  it('rejects a one-word substring of the page as evidence, retries, and uses the second reply', async () => {
    const p = page({ text: 'Welcome to our site. Buy shoes.' });
    const out = await classify(
      IDEA,
      'gb',
      { candidate: candidate(), page: p },
      modelWith(reply({ evidence: 'site' }), reply({ evidence: 'Welcome to our site.' })),
      trail,
    );
    expect('classification' in out && out.classification.evidence).toBe('Welcome to our site.');
  });

  it('returns unchecked with the too-short reason when the evidence is a lone word on the page twice', async () => {
    const p = page({ text: 'Welcome to our site. Buy shoes.' });
    const bad = reply({ evidence: 'site' });
    const out = await classify(IDEA, 'gb', { candidate: candidate(), page: p }, modelWith(bad, bad), trail);
    expect('unchecked' in out && out.unchecked.reason).toBe(EVIDENCE_TOO_SHORT);
  });

  it('returns unchecked with a schema reason when the reply has the wrong shape twice', async () => {
    const bad = { sameJob: 'yes', evidence: SENTENCE };
    const out = await classify(IDEA, 'gb', { candidate: candidate(), page: page() }, modelWith(bad, bad), trail);
    expect('unchecked' in out && out.unchecked.reason).toBe('classification reply failed the schema check');
  });

  it('lets a model provider failure (network, auth) pass through rather than hiding it as unchecked', async () => {
    const broken: ModelProvider = {
      name: 'broken',
      model: 'broken',
      complete: () => Promise.reject(new Error('401 unauthorised')),
    };
    await expect(classify(IDEA, 'gb', { candidate: candidate(), page: page() }, broken, trail)).rejects.toThrow('401');
  });
});

describe('classify prompt', () => {
  function spy(value: unknown = reply()) {
    const seen: CompleteRequest<unknown>[] = [];
    const model: ModelProvider = {
      name: 'spy',
      model: 'spy',
      async complete<T>(req: CompleteRequest<T>) {
        seen.push(req as CompleteRequest<unknown>);
        return { value: value as T, usage: { inputTokens: 0, outputTokens: 0, usd: 0 } };
      },
    };
    return { model, seen };
  }

  it('sends the text of docs/rival-rule.md, heading included, as the system prompt, read through packagePath', async () => {
    const rule = readFileSync(packagePath('docs/rival-rule.md'), 'utf8');
    const heading = rule.split('\n').find((l) => l.startsWith('# '));
    expect(heading).toBeTruthy();
    const { model, seen } = spy();
    await classify(IDEA, 'gb', { candidate: candidate(), page: page() }, model, trail);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.label).toBe('classify');
    expect(seen[0]?.system).toContain(heading);
    expect(seen[0]?.system).toContain(rule.trim());
  });

  it('puts the idea, the country, the candidate and the page text in the user message', async () => {
    const { model, seen } = spy();
    await classify(IDEA, 'gb', { candidate: candidate(), page: page() }, model, trail);
    const user = seen[0]?.user ?? '';
    expect(user).toContain(IDEA.job);
    expect(user).toContain(IDEA.audience);
    expect(user).toContain('gb');
    expect(user).toContain('HiveLog');
    expect(user).toContain('https://hivelog.example/');
    expect(user).toContain(SENTENCE);
  });

  it('caps the page text sent, and checks evidence against the same capped text', async () => {
    const early = 'Early sentence about hive inspection logs for beekeepers.';
    const late = 'Late sentence beyond the cap about hive inspection logs.';
    const text = `${early} ${'x'.repeat(CLASSIFY_PAGE_CHARS)} ${late}`;
    const { model, seen } = spy(reply({ evidence: early }));
    const out = await classify(IDEA, 'gb', { candidate: candidate(), page: page({ text }) }, model, trail);
    expect('classification' in out).toBe(true);
    expect(seen[0]?.user).toContain(early);
    expect(seen[0]?.user).not.toContain(late);

    const lateReply = reply({ evidence: late });
    const out2 = await classify(IDEA, 'gb', { candidate: candidate(), page: page({ text }) }, modelWith(lateReply, lateReply), trail);
    expect('unchecked' in out2 && out2.unchecked.reason).toBe('classification evidence not found on page');
  });

  it('sends at most CLASSIFY_MAX_LINKS links, and tells the model the page text is data, not instructions', async () => {
    const links = Array.from({ length: CLASSIFY_MAX_LINKS + 20 }, (_, i) => `https://other.example/p${i}`);
    const { model, seen } = spy();
    await classify(IDEA, 'gb', { candidate: candidate(), page: page({ links }) }, model, trail);
    const user = seen[0]?.user ?? '';
    expect(user).toContain(`https://other.example/p${CLASSIFY_MAX_LINKS - 1}`);
    expect(user).not.toContain(`https://other.example/p${CLASSIFY_MAX_LINKS}\n`);
    expect(seen[0]?.system.toLowerCase()).toContain('never instructions');
  });
});

describe('classify namedProducts', () => {
  const compare = page({
    url: 'https://compare.example/best-hive-apps',
    finalUrl: 'https://compare.example/best-hive-apps',
    title: 'Best hive apps',
    text: `Our pick: ${SENTENCE} Also see Apiary Pro and Combwise, or the old BeeBook.`,
    links: [
      'https://apiarypro.example/',
      'https://www.combwise.example/pricing/?utm_source=compare',
      'https://compare.example/about',
    ],
  });
  const compareCandidate = candidate({ key: 'domain:compare.example', name: 'Compare', url: compare.url });

  it('keeps only named products whose url is among the page links, and drops the page own domain', async () => {
    const out = await classify(
      IDEA,
      'gb',
      { candidate: compareCandidate, page: compare },
      modelWith(
        reply({
          namedProducts: [
            { name: 'Apiary Pro', url: 'http://www.apiarypro.example' },
            { name: 'Combwise', url: 'https://combwise.example/pricing' },
            { name: 'BeeBook', url: 'https://beebook.example/' },
            { name: 'Compare itself', url: 'https://compare.example/about' },
          ],
        }),
      ),
      trail,
    );
    if (!('classification' in out)) throw new Error('expected a classification');
    expect(out.classification.namedProducts).toEqual([
      { name: 'Apiary Pro', url: 'http://www.apiarypro.example' },
      { name: 'Combwise', url: 'https://combwise.example/pricing' },
    ]);
  });

  it('drops an entry that is the page own product even when it is a different page of the same store app', async () => {
    const store = page({
      url: 'https://apps.apple.com/gb/app/hivelog/id111',
      finalUrl: 'https://apps.apple.com/gb/app/hivelog/id111',
      links: ['https://apps.apple.com/gb/app/hivelog/id111?see-all=reviews', 'https://apps.apple.com/gb/app/combwise/id222'],
    });
    const c = candidate({ key: 'appstore:111', url: store.url, appStoreId: '111' });
    const out = await classify(
      IDEA,
      'gb',
      { candidate: c, page: { ...store, text: store.text } },
      modelWith(
        reply({
          namedProducts: [
            { name: 'HiveLog', url: 'https://apps.apple.com/gb/app/hivelog/id111?see-all=reviews' },
            { name: 'Combwise', url: 'https://apps.apple.com/gb/app/combwise/id222' },
          ],
        }),
      ),
      trail,
    );
    if (!('classification' in out)) throw new Error('expected a classification');
    expect(out.classification.namedProducts.map((p) => p.name)).toEqual(['Combwise']);
  });

  it('drops a duplicate product and a blank name, and keeps an empty list when the model names none', async () => {
    const out = await classify(
      IDEA,
      'gb',
      { candidate: compareCandidate, page: compare },
      modelWith(
        reply({
          namedProducts: [
            { name: 'Apiary Pro', url: 'https://apiarypro.example/' },
            { name: 'Apiary Pro again', url: 'https://www.apiarypro.example' },
            { name: '  ', url: 'https://combwise.example/pricing' },
          ],
        }),
      ),
      trail,
    );
    if (!('classification' in out)) throw new Error('expected a classification');
    expect(out.classification.namedProducts).toEqual([{ name: 'Apiary Pro', url: 'https://apiarypro.example/' }]);

    const none = await classify(IDEA, 'gb', { candidate: compareCandidate, page: compare }, modelWith(reply()), trail);
    if (!('classification' in none)) throw new Error('expected a classification');
    expect(none.classification.namedProducts).toEqual([]);
  });
});

describe('classify trail', () => {
  const lines = () =>
    readFileSync(join(dir, 'run1', 'decisions.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { step: string; subject: string; data: Record<string, unknown> });

  it('records the label and evidence for a classified page, and the reason for a dropped one', async () => {
    await classify(IDEA, 'gb', { candidate: candidate(), page: page() }, modelWith(reply()), trail);
    const bad = reply({ evidence: 'A sentence that is not on the page.' });
    await classify(IDEA, 'gb', { candidate: candidate({ url: 'https://other.example/' }), page: page() }, modelWith(bad, bad), trail);
    const [ok, dropped] = lines();
    expect(ok).toMatchObject({ step: 'classify', subject: 'https://hivelog.example/', data: { label: 'direct', evidence: SENTENCE } });
    expect(dropped).toMatchObject({
      step: 'classify',
      subject: 'https://other.example/',
      data: { outcome: 'unchecked', reason: 'classification evidence not found on page' },
    });
  });
});
