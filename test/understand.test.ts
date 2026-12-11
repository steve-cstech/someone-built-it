import { describe, expect, it } from 'vitest';
import { SchemaError } from '../src/providers/model.js';
import { FakeModelProvider } from './helpers/fakes.js';
import { understand } from '../src/pipeline/understand.js';

const SENTENCE = 'A web tool that helps bell ringers schedule weekly practice nights';

describe('understand', () => {
  it('returns the canned fields with raw copied in from the input', async () => {
    const model = new FakeModelProvider(
      new Map([
        [
          'understand',
          [
            {
              job: 'schedule practice nights',
              audience: 'bell ringers',
              where: 'unspecified',
              platform: 'web tool',
            },
          ],
        ],
      ]),
    );
    const idea = await understand(SENTENCE, 'gb', model);
    expect(idea).toEqual({
      raw: SENTENCE,
      job: 'schedule practice nights',
      audience: 'bell ringers',
      where: 'unspecified',
      platform: 'web tool',
    });
  });

  it('retries once when platform is missing, then uses the second reply', async () => {
    const model = new FakeModelProvider(
      new Map([
        [
          'understand',
          [
            { job: 'schedule practice nights', audience: 'bell ringers', where: 'unspecified' },
            { job: 'schedule practice nights', audience: 'bell ringers', where: 'unspecified', platform: 'web tool' },
          ],
        ],
      ]),
    );
    const idea = await understand(SENTENCE, 'gb', model);
    expect(idea.platform).toBe('web tool');
  });

  it('throws SchemaError when platform is missing twice', async () => {
    const bad = { job: 'schedule practice nights', audience: 'bell ringers', where: 'unspecified' };
    const model = new FakeModelProvider(new Map([['understand', [bad, bad]]]));
    await expect(understand(SENTENCE, 'gb', model)).rejects.toBeInstanceOf(SchemaError);
  });

  it('treats a blank field as a schema failure rather than passing it on', async () => {
    const blank = { job: '  ', audience: 'bell ringers', where: 'unspecified', platform: 'web tool' };
    const model = new FakeModelProvider(new Map([['understand', [blank, blank]]]));
    await expect(understand(SENTENCE, 'gb', model)).rejects.toBeInstanceOf(SchemaError);
  });

  it('sends the idea and the country to the model, and asks for "unspecified" where unsaid', async () => {
    const seen: { system: string; user: string }[] = [];
    const model = {
      name: 'spy',
      model: 'spy',
      async complete<T>(req: { system: string; user: string; label: string }) {
        seen.push({ system: req.system, user: req.user });
        return {
          value: { job: 'j', audience: 'a', where: 'w', platform: 'p' } as T,
          usage: { inputTokens: 0, outputTokens: 0, usd: 0 },
        };
      },
    };
    await understand(SENTENCE, 'gb', model);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.user).toContain(SENTENCE);
    expect(seen[0]!.user.toLowerCase()).toContain('gb');
    expect(seen[0]!.system).toContain('unspecified');
  });
});
