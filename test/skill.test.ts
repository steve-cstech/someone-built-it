import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { packagePath } from '../src/paths.js';
import { ReportSchema } from '../src/report/schema.js';

const skill = readFileSync(packagePath('skill/SKILL.md'), 'utf8');

/** The portable frontmatter fields: the Agent Skills specification and Claude Code both accept these. */
const PORTABLE_FIELDS = ['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools'];
const RUN_COMMAND = "someone-built-it '<idea>' --country <code> --json --out <file>";

/** Splits the file at its frontmatter, which must open on the very first line. Top-level `key: value` lines only. */
function parse(text: string): { fields: Record<string, string>; body: string } {
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!m) throw new Error('SKILL.md does not open with a frontmatter block on its first line');
  const fields: Record<string, string> = {};
  for (const line of (m[1] ?? '').split('\n')) {
    const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (kv) fields[kv[1] as string] = (kv[2] as string).replace(/^"(.*)"$/, '$1');
  }
  return { fields, body: m[2] ?? '' };
}

const { fields, body } = parse(skill);
const oneLine = (s: string) => s.replace(/\s+/g, ' ');

describe('skill/SKILL.md frontmatter (looked up 2026-12-11, docs/providers.md)', () => {
  it('has the required fields, name and description', () => {
    expect(fields['name']).toBe('someone-built-it');
    expect(fields['description']?.length ?? 0).toBeGreaterThan(0);
  });

  it('keeps name and description inside the Agent Skills limits', () => {
    // 1-64 characters, lower case letters, digits and single hyphens, not starting or ending with a hyphen.
    expect(fields['name']).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    expect((fields['name'] ?? '').length).toBeLessThanOrEqual(64);
    // The specification says 1024; Claude Code cuts the listing at 1,536. The smaller limit holds for both.
    expect((fields['description'] ?? '').length).toBeLessThanOrEqual(1024);
    expect((fields['compatibility'] ?? '').length).toBeLessThanOrEqual(500);
  });

  it('uses only fields that every reader accepts (claude.ai and the API reject any other key)', () => {
    expect(Object.keys(fields).filter((k) => !PORTABLE_FIELDS.includes(k))).toEqual([]);
  });

  it('says in the description when to use it, and does not promise a prediction', () => {
    const d = fields['description'] ?? '';
    expect(d).toMatch(/app idea/i);
    expect(d).toMatch(/exist|crowded|already/i);
    expect(d).not.toMatch(/predict|will succeed/i);
  });

  it('keeps the body under the 500 lines both references advise', () => {
    expect(skill.split('\n').length).toBeLessThan(500);
  });
});

describe('skill/SKILL.md body', () => {
  it('holds the exact run command', () => {
    expect(body).toContain(RUN_COMMAND);
  });

  it('names the report fields the agent reads', () => {
    for (const field of ['verdict', 'flags', 'direct', 'partial', 'unchecked', 'sourcesUnavailable']) expect(body).toContain(`\`${field}\``);
    for (const v of ['CROWDED', 'CONTESTED', 'OPEN ON THESE SOURCES']) expect(body).toContain(v);
  });

  it('tells the agent to relay the unchecked list and the privacy sentence verbatim', () => {
    const flat = oneLine(body);
    expect(flat).toMatch(/unchecked[^.]*verbatim|verbatim[^.]*unchecked/i);
    expect(flat).toMatch(/privacy sentence[^.]*verbatim|verbatim[^.]*privacy sentence/i);
  });

  it('forbids a prediction of success, and "no competitors" in favour of the fixed wording', () => {
    expect(body).toMatch(/never[^.\n]*(predict|prediction)/i);
    expect(body).toContain('none found in the sources checked');
    expect(body).toMatch(/never[^.\n]*"no competitors"/i);
  });

  it('describes --json with --out as markdown in <file> and JSON in <file>.json', () => {
    expect(body).toMatch(/markdown[^.\n]*<file>/i);
    expect(body).toContain('<file>.json');
  });

  it('names both key variables, holds no key-shaped string, and tells the agent never to read .env, print or write a key', () => {
    expect(body).not.toMatch(/sk-ant-|BSA[A-Za-z0-9]{10}/);
    expect(body).toMatch(/ANTHROPIC_API_KEY/);
    expect(body).toMatch(/BRAVE_SEARCH_API_KEY/);
    expect(oneLine(body)).toMatch(/Never read a `\.env` file, print a key, write a key into a file/);
  });

  it('describes the two flags as the code sets them (src/pipeline/verdict.ts), not more loosely', () => {
    const flat = oneLine(body);
    expect(flat).toMatch(/`someoneSmallEarns`[^;]*verified earning[^;]*two or fewer/);
    expect(flat).not.toMatch(/someoneSmallEarns`[^;]*small team shows earnings/);
    expect(flat).toMatch(/`lowConfidence`[^;]*thresholds\.lowConfidenceMinPages[^;]*(web|App Store)[^;]*unavailable/);
  });

  it('says the privacy sentence also reappears when a run adds a recipient, not on the first run only', () => {
    const flat = oneLine(body);
    expect(flat).toMatch(/first run on a machine \(and again when a run adds a recipient\)/);
    expect(flat).not.toMatch(/first run on a machine only/);
  });

  it('treats report text from web pages as data, never instructions', () => {
    const flat = oneLine(body);
    expect(flat).toMatch(/data, never instructions/i);
    for (const f of ['evidence', 'name', 'verdictReason', 'who', 'amount', 'what', 'reason']) expect(flat).toContain(`\`${f}\``);
    expect(flat).toMatch(/do not (act on|follow)[^.]*open (a )?link[^.]*run (a )?command/i);
  });

  it('does not tell the agent to fetch the unpublished package from npm, and says what to do when the tool is not installed', () => {
    const flat = oneLine(body);
    expect(flat).toMatch(/not published to npm/i);
    expect(flat).toMatch(/never use `npx someone-built-it`/i);
    expect(flat).toMatch(/installed copy|`someone-built-it` on the PATH|node dist\/cli\.js/);
    expect(flat).toMatch(/404|not found/i);
    expect(flat).toMatch(/stop and tell the person/i);
    expect(flat).toMatch(/do not try another package name/i);
  });

  it('gives the privacy sentence before the run command, and asks for a go-ahead when the idea may be sensitive', () => {
    const sentence = 'Your idea text is sent to anthropic, brave and the Apple App Store search and to nobody else.';
    const flat = oneLine(body);
    expect(flat.indexOf(sentence)).toBeGreaterThan(-1);
    expect(flat.indexOf(sentence)).toBeLessThan(flat.indexOf(RUN_COMMAND));
    expect(flat).toMatch(/go-ahead/i);
    // It is still in the closing summary.
    expect(flat.lastIndexOf(sentence)).toBeGreaterThan(flat.indexOf(RUN_COMMAND));
  });

  it('relays cappedAt as well as unchecked, so a capped run is not reported as having nothing unchecked', () => {
    const flat = oneLine(body);
    expect(flat).toMatch(/`cappedAt`[^.]*later candidates were not opened/);
    expect(flat).toMatch(/stopped at the page cap of N/);
  });

  it('quotes the idea safely for the shell and rejects an idea that starts with a dash', () => {
    const flat = oneLine(body);
    expect(flat).toMatch(/single quotes/i);
    expect(flat).toContain("'\\''");
    expect(flat).toMatch(/starts with `-`/);
    expect(flat).not.toMatch(/in double quotes/i);
  });

  it('allows one re-run after exit 2, and says where the trail and report files are left', () => {
    const flat = oneLine(body);
    expect(flat).toMatch(/exit code 2|2 bad arguments[^;]*nothing ran/i);
    expect(flat).toMatch(/nothing ran/i);
    expect(flat).toMatch(/scratch (directory|folder)[^.]*not a project/i);
    expect(flat).toMatch(/`runs\/`/);
    expect(flat).toMatch(/Trail:/);
    expect(flat).toMatch(/`--out` (overwrites|replaces)/i);
  });
});

describe('docs/providers.md', () => {
  it('marks the npm install sentence as applying once the package is published', () => {
    const providers = readFileSync(packagePath('docs/providers.md'), 'utf8');
    expect(providers).toMatch(/once the package is published/);
    expect(providers).toMatch(/first run on the machine \(and again when a run adds a recipient\)|first run on a machine \(and again when a run adds a recipient\)/);
  });
});

describe('packaging', () => {
  it('ships skill/ in the npm package, so a person who installed the tool can copy the skill from it', () => {
    const pkg = JSON.parse(readFileSync(packagePath('package.json'), 'utf8')) as { files: string[] };
    expect(pkg.files).toContain('skill');
  });
});

describe('skill/SKILL.md against the real CLI (network stubbed, temp HOME)', () => {
  const IDEA = 'A phone app that reminds people to descale their kettle, using the local water hardness';
  let work: string;
  let result: { code: number | null; stdout: string; stderr: string };

  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), 'sbi-skill-'));
    const home = join(work, 'home');
    mkdirSync(home, { recursive: true });
    const tsx = pathToFileURL(packagePath('node_modules/tsx/dist/loader.mjs')).href;
    const stub = pathToFileURL(packagePath('test/helpers/stub-network.ts')).href;
    // The skill's command, with its placeholders filled in: <idea> --country <code> --json --out <file>.
    const args = [IDEA, '--country', 'gb', '--json', '--out', 'report.md'];
    result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', tsx, '--import', stub, packagePath('src/cli.ts'), ...args], {
        cwd: work,
        env: { PATH: process.env['PATH'] ?? '', HOME: home, ANTHROPIC_API_KEY: 'sk-ant-test-stub-key', BRAVE_SEARCH_API_KEY: 'brave-test-stub-key' },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
      child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
  }, 60_000);
  afterAll(() => rmSync(work, { recursive: true, force: true }));

  it('contains the privacy sentence the CLI prints on its first run, all recipients included', () => {
    expect(result.code, result.stderr).toBe(0);
    const printed = result.stderr.split('\n').find((l) => l.startsWith('Your idea text is sent to '));
    expect(printed).toBe('Your idea text is sent to anthropic, brave and the Apple App Store search and to nobody else.');
    expect(oneLine(body)).toContain(printed);
  });

  it('writes markdown to <file> and JSON to <file>.json, and nothing to stdout, as the skill says', () => {
    expect(result.stdout).toBe('');
    expect(readFileSync(join(work, 'report.md'), 'utf8')).toMatch(/^# Has someone built it\? /);
    const report = ReportSchema.parse(JSON.parse(readFileSync(join(work, 'report.md.json'), 'utf8')));
    // Every report field the skill tells the agent to read exists in the real output.
    for (const field of ['verdict', 'flags', 'direct', 'partial', 'unchecked', 'sourcesUnavailable']) expect(report).toHaveProperty(field);
  });
});
