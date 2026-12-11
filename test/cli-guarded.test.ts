import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli.js';
import { runPipeline } from '../src/pipeline/run.js';
import { createBraveProvider } from '../src/providers/brave.js';
import { createAppStoreSource } from '../src/sources/appstore.js';
import { createGitHubSource } from '../src/sources/github.js';

// The pipeline and the privacy notice are replaced, as in cli-depth.test.ts, so nothing is searched or fetched. The
// guarded fetch is a marker function: the test only checks which fetch each provider and source was built with.
const guarded = vi.hoisted(() => vi.fn());
vi.mock('../src/sources/netguard.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/sources/netguard.js')>()),
  guardedFetch: () => guarded,
}));
vi.mock('../src/pipeline/run.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/pipeline/run.js')>()), runPipeline: vi.fn() }));
vi.mock('../src/privacy.js', () => ({ showPrivacyNoticeOnce: vi.fn() }));
vi.mock('../src/providers/brave.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/providers/brave.js')>();
  return { ...real, createBraveProvider: vi.fn(real.createBraveProvider) };
});
vi.mock('../src/sources/appstore.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/sources/appstore.js')>();
  return { ...real, createAppStoreSource: vi.fn(real.createAppStoreSource) };
});
vi.mock('../src/sources/github.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/sources/github.js')>();
  return { ...real, createGitHubSource: vi.fn(real.createGitHubSource) };
});

const IDEA = 'A booking page where local bicycle repair workshops list open slots for walk-in customers';
const ENV = { ANTHROPIC_API_KEY: 'sk-ant-test-stub-key', BRAVE_SEARCH_API_KEY: 'brave-test-stub-key' };

let work: string;
let previousCwd: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'sbi-guarded-'));
  previousCwd = process.cwd();
  process.chdir(work);
  vi.mocked(runPipeline).mockReset();
  vi.mocked(runPipeline).mockRejectedValue(new Error('stop here'));
  vi.mocked(createBraveProvider).mockClear();
  vi.mocked(createAppStoreSource).mockClear();
  vi.mocked(createGitHubSource).mockClear();
});
afterEach(() => {
  process.chdir(previousCwd);
  rmSync(work, { recursive: true, force: true });
});

describe('the CLI builds its network clients with the guarded fetch', () => {
  it('gives the Brave provider and the App Store source guardedFetch(), not the global fetch', async () => {
    await runCli([IDEA], { stdout: () => undefined, stderr: () => undefined, env: ENV });
    expect(createBraveProvider).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createBraveProvider).mock.calls[0]?.[1]).toBe(guarded);
    expect(createAppStoreSource).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createAppStoreSource).mock.calls[0]?.[0]).toBe(guarded);
  });

  it('gives the GitHub source the guarded fetch too at full depth', async () => {
    await runCli([IDEA, '--depth', 'full'], { stdout: () => undefined, stderr: () => undefined, env: ENV });
    expect(vi.mocked(createGitHubSource).mock.calls[0]?.[1]).toBe(guarded);
  });
});
