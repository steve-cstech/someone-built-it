import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { packagePath } from '../src/paths.js';

describe('packagePath', () => {
  it('finds package.json for someone-built-it', () => {
    const p = packagePath('package.json');
    expect(existsSync(p)).toBe(true);
    expect(JSON.parse(readFileSync(p, 'utf8')).name).toBe('someone-built-it');
  });
});
