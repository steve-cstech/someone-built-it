import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { packagePath } from '../src/paths.js';
import { showPrivacyNoticeOnce } from '../src/privacy.js';
import { ReportSchema } from '../src/report/schema.js';

const IDEA = 'A web app where allotment holders swap spare seedlings with neighbours';
const NOTICE = /Your idea text is sent to .+ and to nobody else\./;

interface Result {
  code: number | null;
  stdout: string;
  stderr: string;
}

let work: string;
let home: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'sbi-cli-'));
  home = join(work, 'home');
  mkdirSync(home, { recursive: true });
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

/** Runs the real CLI source under tsx in a temp working folder, with a temp HOME and only the env given. */
function cli(args: string[], env: Record<string, string> = {}, opts: { stubNetwork?: boolean } = {}): Promise<Result> {
  const tsx = pathToFileURL(packagePath('node_modules/tsx/dist/loader.mjs')).href;
  const imports = ['--import', tsx];
  if (opts.stubNetwork) imports.push('--import', pathToFileURL(packagePath('test/helpers/stub-network.ts')).href);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...imports, packagePath('src/cli.ts'), ...args], {
      cwd: work,
      env: { PATH: process.env['PATH'] ?? '', HOME: home, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

const KEYS = { ANTHROPIC_API_KEY: 'sk-ant-test-stub-key', BRAVE_SEARCH_API_KEY: 'brave-test-stub-key' };

describe('argument checks (Review Focus 5): exit 2 with a one-line message, before any key check or provider call', () => {
  it.each([
    ['a three-letter country', [IDEA, '--country', 'gbr'], /country/i],
    ['a one-letter country', [IDEA, '--country', 'g'], /country/i],
    ['a country with a digit', [IDEA, '--country', 'g1'], /country/i],
    ['an unassigned country code', [IDEA, '--country', 'zz'], /unknown country/i],
    ['an idea that is too short', ['qr'], /at least 10 characters/],
    ['an idea of spaces', ['            '], /at least 10 characters/],
    ['no idea', [], /idea/i],
    ['a bad depth', [IDEA, '--depth', 'deep'], /depth/i],
    ['a zero page cap', [IDEA, '--max-pages', '0'], /max-pages/],
    ['a page cap that is not a number', [IDEA, '--max-pages', 'lots'], /max-pages/],
  ])('%s', async (_name, args, message) => {
    // No keys in the environment at all: if the key check ran first this would be exit 3.
    const r = await cli(args);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(message);
    expect(r.stdout).toBe('');
    expect(r.stderr.trim().split('\n').filter((l) => l.startsWith('someone-built-it:') || l.startsWith('error:'))).toHaveLength(1);
  });
});

describe('missing keys exit 3 and name the key', () => {
  it('names ANTHROPIC_API_KEY', async () => {
    const r = await cli([IDEA], { BRAVE_SEARCH_API_KEY: 'brave-test-stub-key' });
    expect(r.code).toBe(3);
    expect(r.stderr).toContain('ANTHROPIC_API_KEY');
    expect(r.stderr).not.toContain('BRAVE_SEARCH_API_KEY');
  });

  it('names BRAVE_SEARCH_API_KEY', async () => {
    const r = await cli([IDEA], { ANTHROPIC_API_KEY: 'sk-ant-test-stub-key' });
    expect(r.code).toBe(3);
    expect(r.stderr).toContain('BRAVE_SEARCH_API_KEY');
  });

  it('shows no privacy notice when it exits for a missing key, and leaves no marker', async () => {
    const r = await cli([IDEA]);
    expect(r.code).toBe(3);
    expect(r.stderr).not.toMatch(NOTICE);
    expect(existsSync(join(home, '.config', 'someone-built-it', 'first-run'))).toBe(false);
  });
});

describe('help', () => {
  it('lists the options and hides --record', async () => {
    const r = await cli(['--help']);
    expect(r.code).toBe(0);
    for (const opt of ['--country', '--depth', '--json', '--out', '--max-pages', '--browser']) expect(r.stdout).toContain(opt);
    expect(r.stdout).not.toContain('--record');
  });
});

describe('a run with the network stubbed', () => {
  it('prints the privacy notice on the first run only', async () => {
    const first = await cli([IDEA, '--json'], KEYS, { stubNetwork: true });
    expect(first.code, first.stderr).toBe(0);
    expect(first.stderr).toMatch(NOTICE);
    expect(first.stdout).not.toMatch(NOTICE);
    expect(existsSync(join(home, '.config', 'someone-built-it', 'first-run'))).toBe(true);

    const second = await cli([IDEA, '--json'], KEYS, { stubNetwork: true });
    expect(second.code, second.stderr).toBe(0);
    expect(second.stderr).not.toMatch(NOTICE);
  }, 60_000);

  it('prints JSON that passes ReportSchema on stdout with --json and no --out, and progress on stderr', async () => {
    const r = await cli([IDEA, '--json', '--max-pages', '10'], KEYS, { stubNetwork: true });
    expect(r.code, r.stderr).toBe(0);
    const report = ReportSchema.parse(JSON.parse(r.stdout));
    expect(report.country).toBe('gb');
    expect(report.direct.map((d) => d.name)).toEqual(['BedSwap']);
    // The App Store stub refuses, which the report says rather than hides.
    expect(report.sourcesUnavailable.some((s) => s.startsWith('appstore:'))).toBe(true);
    expect(r.stderr.length).toBeGreaterThan(0);
    // The trail is written in the working folder and holds both report files.
    const runs = readdirSync(join(work, 'runs'));
    expect(runs).toHaveLength(1);
    expect(existsSync(join(work, 'runs', runs[0] as string, 'report.md'))).toBe(true);
    expect(existsSync(join(work, 'runs', runs[0] as string, 'report.json'))).toBe(true);
  }, 60_000);

  it('prints markdown on stdout by default', async () => {
    const r = await cli([IDEA], KEYS, { stubNetwork: true });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout.startsWith('# Has someone built it? ')).toBe(true);
    expect(r.stdout).toContain('## Direct rivals (1)');
  }, 60_000);

  it('writes the markdown to --out, and the JSON beside it with --json', async () => {
    const out = join(work, 'report.md');
    const r = await cli([IDEA, '--out', out, '--json', '--country', 'US'], KEYS, { stubNetwork: true });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe('');
    expect(readFileSync(out, 'utf8').startsWith('# Has someone built it? ')).toBe(true);
    expect(ReportSchema.parse(JSON.parse(readFileSync(`${out}.json`, 'utf8'))).country).toBe('us');
  }, 60_000);

  it('never writes a key to the output or the trail', async () => {
    const r = await cli([IDEA, '--json'], KEYS, { stubNetwork: true });
    expect(r.code, r.stderr).toBe(0);
    const runs = join(work, 'runs');
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
    for (const file of walk(runs)) {
      for (const key of Object.values(KEYS)) expect(readFileSync(file, 'utf8')).not.toContain(key);
    }
    for (const key of Object.values(KEYS)) expect(r.stdout + r.stderr).not.toContain(key);
  }, 60_000);

  it('--record saves the model replies, the hits and the pages so the run can be replayed', async () => {
    const rec = join(work, 'rec');
    const r = await cli([IDEA, '--json', '--record', rec], KEYS, { stubNetwork: true });
    expect(r.code, r.stderr).toBe(0);
    const model = JSON.parse(readFileSync(join(rec, 'model.json'), 'utf8')) as Record<string, unknown[]>;
    // understand, queries, one classify and one extract, each saved under label#hash.
    expect(Object.keys(model).map((k) => k.split('#')[0]).sort()).toEqual(['classify', 'extract', 'queries', 'understand']);
    const hits = JSON.parse(readFileSync(join(rec, 'hits.json'), 'utf8')) as { web: Record<string, unknown[]> };
    // 6 searches for the idea (the quick depth sends at most 6 per source) plus the 2 earnings searches.
    expect(Object.keys(hits.web)).toHaveLength(8);
    expect(readdirSync(join(rec, 'pages')).length).toBeGreaterThanOrEqual(1);
    // The recording never holds a key.
    for (const f of [join(rec, 'model.json'), join(rec, 'hits.json')]) {
      for (const key of Object.values(KEYS)) expect(readFileSync(f, 'utf8')).not.toContain(key);
    }
  }, 60_000);
});

describe('showPrivacyNoticeOnce', () => {
  it('writes the notice and creates the marker the first time only', () => {
    const marker = join(work, 'cfg', 'sub', 'first-run');
    const lines: string[] = [];
    showPrivacyNoticeOnce({ firstRunMarker: marker }, (s) => lines.push(s), ['anthropic', 'brave']);
    expect(lines.join('')).toBe('Your idea text is sent to anthropic and brave and to nobody else.\n');
    expect(existsSync(marker)).toBe(true);

    showPrivacyNoticeOnce({ firstRunMarker: marker }, (s) => lines.push(s), ['anthropic', 'brave']);
    expect(lines).toHaveLength(1);
  });

  it('names every provider the idea goes to, with commas before the last', () => {
    const lines: string[] = [];
    showPrivacyNoticeOnce({ firstRunMarker: join(work, 'm') }, (s) => lines.push(s), ['anthropic', 'brave', 'the Apple App Store search']);
    expect(lines.join('')).toBe('Your idea text is sent to anthropic, brave and the Apple App Store search and to nobody else.\n');
  });

  it('still shows the notice when the marker cannot be written', () => {
    const lines: string[] = [];
    // A marker path under a regular file: the folder cannot be created.
    const blocker = join(work, 'a-file');
    writeFileSync(blocker, 'x');
    expect(() => showPrivacyNoticeOnce({ firstRunMarker: join(blocker, 'sub', 'first-run') }, (s) => lines.push(s), ['a', 'b'])).not.toThrow();
    expect(lines).toHaveLength(1);
  });
});

describe('showPrivacyNoticeOnce when a later run adds a recipient', () => {
  it('shows the notice again when a recipient is new (GitHub at full depth), and then not again', () => {
    const marker = join(work, 'cfg', 'first-run');
    const lines: string[] = [];
    const quick = ['anthropic', 'brave', 'the Apple App Store search'];
    const full = [...quick, 'GitHub repository search'];
    showPrivacyNoticeOnce({ firstRunMarker: marker }, (s) => lines.push(s), quick);
    showPrivacyNoticeOnce({ firstRunMarker: marker }, (s) => lines.push(s), quick);
    expect(lines).toHaveLength(1);
    showPrivacyNoticeOnce({ firstRunMarker: marker }, (s) => lines.push(s), full);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('GitHub repository search');
    showPrivacyNoticeOnce({ firstRunMarker: marker }, (s) => lines.push(s), full);
    showPrivacyNoticeOnce({ firstRunMarker: marker }, (s) => lines.push(s), quick);
    expect(lines).toHaveLength(2);
  });

  it('treats a marker from an older version (a timestamp only) as covering no recipient', () => {
    const marker = join(work, 'old-marker');
    writeFileSync(marker, '2026-12-11T10:00:00.000Z\n');
    const lines: string[] = [];
    showPrivacyNoticeOnce({ firstRunMarker: marker }, (s) => lines.push(s), ['a', 'b']);
    expect(lines).toHaveLength(1);
  });
});
