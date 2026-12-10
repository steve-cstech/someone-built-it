import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

describe('loadConfig', () => {
  it('reads the thresholds from verdict.config.json', () => {
    const cfg = loadConfig({});
    expect(cfg.thresholds).toEqual({
      crowdedDirectRivals: 5,
      crowdedFreeRatings: 10000,
      lowConfidenceMinPages: 15,
    });
  });

  it('reads keys and applies path defaults', () => {
    const cfg = loadConfig({
      ANTHROPIC_API_KEY: 'a-key',
      BRAVE_SEARCH_API_KEY: 'b-key',
      GITHUB_TOKEN: 'g-token',
    });
    expect(cfg.anthropicKey).toBe('a-key');
    expect(cfg.braveKey).toBe('b-key');
    expect(cfg.githubToken).toBe('g-token');
    expect(cfg.cacheDir).toBe(join(homedir(), '.cache', 'someone-built-it'));
    expect(cfg.runsDir).toBe(resolve('./runs'));
    expect(cfg.firstRunMarker).toBe(join(homedir(), '.config', 'someone-built-it', 'first-run'));
  });

  it('secrets() lists only non-empty keys', () => {
    expect(loadConfig({ ANTHROPIC_API_KEY: 'a', BRAVE_SEARCH_API_KEY: '', GITHUB_TOKEN: ' ' }).secrets()).toEqual([
      'a',
    ]);
    expect(loadConfig({}).secrets()).toEqual([]);
    expect(
      loadConfig({ ANTHROPIC_API_KEY: 'a', BRAVE_SEARCH_API_KEY: 'b', GITHUB_TOKEN: 'g' }).secrets(),
    ).toEqual(['a', 'b', 'g']);
  });

  it('leaves githubToken undefined when unset', () => {
    expect(loadConfig({}).githubToken).toBeUndefined();
  });

  it('lets SBI_VERDICT_CONFIG point at another thresholds file', () => {
    const cfg = loadConfig({ SBI_VERDICT_CONFIG: resolve('test/fixtures/verdict.alt.json') });
    expect(cfg.thresholds.crowdedDirectRivals).toBe(3);
  });

  it('rejects a thresholds file with the wrong shape', () => {
    expect(() => loadConfig({ SBI_VERDICT_CONFIG: resolve('package.json') })).toThrow(/verdict config/i);
  });
});
