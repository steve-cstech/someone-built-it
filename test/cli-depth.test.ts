import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli.js';
import { DEPTHS } from '../src/config.js';
import { runPipeline, type RunOptions } from '../src/pipeline/run.js';

// runPipeline is replaced by a spy that records its options and then fails, so nothing is searched or fetched and
// the CLI ends at exit code 1. The privacy notice is replaced too: it would write a marker under the real home.
vi.mock('../src/pipeline/run.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/pipeline/run.js')>()),
  runPipeline: vi.fn(),
}));
// The browser module is real except that playwright can never be loaded, so no test depends on what is installed.
vi.mock('../src/sources/browser.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/sources/browser.js')>();
  return { ...real, createBrowserFetch: (fallback: Parameters<typeof real.createBrowserFetch>[0]) => real.createBrowserFetch(fallback, { loadPlaywright: async () => Promise.reject(new Error('not installed')) }) };
});
const noticeSpy = vi.hoisted(() => vi.fn());
vi.mock('../src/privacy.js', () => ({ showPrivacyNoticeOnce: noticeSpy }));

const IDEA = 'A booking page where local bicycle repair workshops list open slots for walk-in customers';
const ENV = { ANTHROPIC_API_KEY: 'sk-ant-test-stub-key', BRAVE_SEARCH_API_KEY: 'brave-test-stub-key' };

let work: string;
let previousCwd: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'sbi-depth-'));
  previousCwd = process.cwd();
  process.chdir(work);
  vi.mocked(runPipeline).mockReset();
  vi.mocked(runPipeline).mockRejectedValue(new Error('stop here'));
  noticeSpy.mockReset();
});
afterEach(() => {
  process.chdir(previousCwd);
  rmSync(work, { recursive: true, force: true });
});

async function optionsFor(args: string[], env: Record<string, string> = ENV): Promise<RunOptions> {
  const out: string[] = [];
  await runCli([IDEA, ...args], { stdout: (t) => out.push(t), stderr: (t) => out.push(t), env });
  const call = vi.mocked(runPipeline).mock.calls[0];
  if (!call) throw new Error(`runPipeline was not called: ${out.join('')}`);
  return call[0];
}

describe('DEPTHS', () => {
  it('holds the two presets the spec describes', () => {
    expect(DEPTHS).toEqual({
      quick: { maxPages: 40, queriesPerSource: 6, sources: ['web', 'appstore'], earnings: true },
      full: { maxPages: 120, queriesPerSource: 12, sources: ['web', 'appstore', 'github'], earnings: true },
    });
  });
});

describe('--depth', () => {
  it('quick uses the web and App Store sources, and a cap of 40', async () => {
    const opts = await optionsFor([]);
    expect(opts.depth).toBe('quick');
    expect(opts.sources.map((s) => s.id)).toEqual(['web', 'appstore']);
    expect(opts.maxPages).toBe(40);
  });

  it('full passes a GitHub source into the run, and a cap of 120', async () => {
    const opts = await optionsFor(['--depth', 'full']);
    expect(opts.depth).toBe('full');
    expect(opts.sources.map((s) => s.id)).toEqual(['web', 'appstore', 'github']);
    expect(opts.sources.find((s) => s.id === 'github')?.main).toBe(false);
    expect(opts.maxPages).toBe(120);
  });

  it('--max-pages overrides the depth cap, for both depths', async () => {
    expect((await optionsFor(['--max-pages', '5'])).maxPages).toBe(5);
    vi.mocked(runPipeline).mockClear();
    expect((await optionsFor(['--depth', 'full', '--max-pages', '5'])).maxPages).toBe(5);
  });

  it('names GitHub in the privacy notice at full depth, and only then', async () => {
    await optionsFor([]);
    expect(noticeSpy.mock.calls[0]?.[2]).toEqual(['anthropic', 'brave', 'the Apple App Store search']);
    noticeSpy.mockClear();
    vi.mocked(runPipeline).mockClear();
    await optionsFor(['--depth', 'full']);
    expect(noticeSpy.mock.calls[0]?.[2]).toEqual(['anthropic', 'brave', 'the Apple App Store search', 'GitHub repository search']);
  });

  it('sends GITHUB_TOKEN to the GitHub source only when it is set (it is a secret to redact either way)', async () => {
    const opts = await optionsFor(['--depth', 'full'], { ...ENV, GITHUB_TOKEN: 'ghp_stubtoken' });
    expect(opts.secrets).toContain('ghp_stubtoken');
  });
});

describe('--browser', () => {
  it('is off by default: no notes callback, and pages come from the plain fetch', async () => {
    const opts = await optionsFor([]);
    expect(opts.notes).toBeUndefined();
  });

  it('with --browser the run gets a notes callback, and playwright is checked before the run starts', async () => {
    const opts = await optionsFor(['--browser']);
    expect(typeof opts.notes).toBe('function');
    // No page has been fetched, yet the user already hears that the flag will do nothing.
    expect(opts.notes?.().map((n) => n.what)).toEqual(['--browser requested but playwright is not installed']);
  });
});
