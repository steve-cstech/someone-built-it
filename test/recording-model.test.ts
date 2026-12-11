import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { RecordingModelProvider, requestKey, SchemaError, type CompleteRequest, type ModelProvider } from '../src/providers/model.js';
import { FakeModelProvider } from './helpers/fakes.js';

const schema = z.object({ answer: z.string() });
const req = (user: string, label = 'demo'): CompleteRequest<{ answer: string }> => ({ system: 'sys', user, schema, label });

/** A model that echoes the user text back and prices each call. */
function inner(): ModelProvider & { calls: number } {
  const p = {
    name: 'inner',
    model: 'inner-model',
    calls: 0,
    async complete<T>(r: CompleteRequest<T>) {
      p.calls += 1;
      return { value: { answer: `re: ${r.user}` } as unknown as T, usage: { inputTokens: 3, outputTokens: 2, usd: 0.25 } };
    },
  };
  return p;
}

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sbi-rec-'));
  file = join(dir, 'nested', 'model.json');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('RecordingModelProvider', () => {
  it('passes the name, model, value and usage of the wrapped provider through', async () => {
    const rec = new RecordingModelProvider(inner(), file);
    expect(rec.name).toBe('inner');
    expect(rec.model).toBe('inner-model');
    const out = await rec.complete(req('one'));
    expect(out.value).toEqual({ answer: 're: one' });
    expect(out.usage).toEqual({ inputTokens: 3, outputTokens: 2, usd: 0.25 });
  });

  it('saves each reply under its requestKey, creating the folder', async () => {
    const rec = new RecordingModelProvider(inner(), file);
    await rec.complete(req('one'));
    await rec.complete(req('two', 'other'));
    const saved = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown[]>;
    expect(saved[requestKey('demo', 'sys', 'one')]).toEqual([{ answer: 're: one' }]);
    expect(saved[requestKey('other', 'sys', 'two')]).toEqual([{ answer: 're: two' }]);
    expect(Object.keys(saved)).toHaveLength(2);
  });

  it('keeps every reply to an identical request, in order', async () => {
    let n = 0;
    const changing: ModelProvider = {
      name: 'c',
      model: 'c',
      async complete<T>() {
        n += 1;
        return { value: { answer: `call ${n}` } as unknown as T, usage: { inputTokens: 0, outputTokens: 0, usd: 0 } };
      },
    };
    const rec = new RecordingModelProvider(changing, file);
    await rec.complete(req('same'));
    await rec.complete(req('same'));
    const saved = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown[]>;
    expect(saved[requestKey('demo', 'sys', 'same')]).toEqual([{ answer: 'call 1' }, { answer: 'call 2' }]);
  });

  it('replays through FakeModelProvider to the same values, whatever order the calls arrive in', async () => {
    const real = inner();
    const rec = new RecordingModelProvider(real, file);
    const a = await rec.complete(req('first'));
    const b = await rec.complete(req('second'));

    const replies = new Map(Object.entries(JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown[]>));
    const replay = new FakeModelProvider(replies);
    // Reverse order on purpose: replay is by request, not by position.
    expect((await replay.complete(req('second'))).value).toEqual(b.value);
    expect((await replay.complete(req('first'))).value).toEqual(a.value);
    expect(real.calls).toBe(2);
  });

  it('records nothing for a call that failed, and passes the error on', async () => {
    const failing: ModelProvider = {
      name: 'f',
      model: 'f',
      complete: () => Promise.reject(new SchemaError('demo', 2, 'bad')),
    };
    const rec = new RecordingModelProvider(failing, file);
    await expect(rec.complete(req('x'))).rejects.toBeInstanceOf(SchemaError);
    expect(() => readFileSync(file, 'utf8')).toThrow();
  });
});
