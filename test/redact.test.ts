import { describe, expect, it } from 'vitest';
import { redactDeep, redactSecrets, secretForms } from '../src/redact.js';

describe('redactSecrets', () => {
  it('replaces a key inside an error string', () => {
    expect(redactSecrets('401 invalid x-api-key: sk-abc (request failed)', ['sk-abc'])).toBe(
      '401 invalid x-api-key: [REDACTED] (request failed)',
    );
  });
  it('replaces every occurrence of every secret', () => {
    expect(redactSecrets('a1 b2 a1', ['a1', 'b2'])).toBe('[REDACTED] [REDACTED] [REDACTED]');
  });
  it('ignores empty secrets', () => {
    expect(redactSecrets('hello', [''])).toBe('hello');
  });
  it('leaves text without secrets unchanged', () => {
    expect(redactSecrets('nothing here', ['sk-abc'])).toBe('nothing here');
  });
  it('treats regex characters in a secret literally', () => {
    expect(redactSecrets('key=a.b+c', ['a.b+c'])).toBe('key=[REDACTED]');
    expect(redactSecrets('key=aXb+c', ['a.b+c'])).toBe('key=aXb+c');
  });
});

describe('secretForms', () => {
  it('adds the percent-encoded and JSON-escaped forms and skips empty secrets', () => {
    expect(secretForms(['a b"c', ''])).toEqual(['a b"c', 'a%20b%22c', 'a b\\"c']);
  });
});

describe('redactDeep', () => {
  const key = 'sk-ant-api03-AbC_dEf-gh*ij';
  it('redacts every string in nested objects and arrays, and every object key, without touching other values', () => {
    const input = { a: `x ${key}`, n: 3, ok: true, none: undefined, list: [`${key}`, { [key]: 'v', deep: encodeURIComponent(key) }] };
    const out = redactDeep(input, [key]);
    expect(JSON.stringify(out)).not.toContain('AbC');
    expect(out).toEqual({ a: 'x [REDACTED]', n: 3, ok: true, none: undefined, list: ['[REDACTED]', { '[REDACTED]': 'v', deep: '[REDACTED]' }] });
  });
  it('returns the input unchanged when there are no secrets', () => {
    const input = { a: 'x' };
    expect(redactDeep(input, [])).toEqual(input);
  });
});
