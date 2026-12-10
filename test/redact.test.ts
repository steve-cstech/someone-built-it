import { describe, expect, it } from 'vitest';
import { redactSecrets } from '../src/redact.js';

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
