import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { packagePath } from '../src/paths.js';
import { fetchRefusal, guardedFetch, isRefusal } from '../src/sources/netguard.js';
import { type Case, type DraftCase, type DraftRival, CASES_PATH, loadDrafts, writeCases } from './cases.js';

export interface LinkResult {
  case: string;
  rival: string;
  url: string;
  status: number;
  ok: boolean;
}

/** What check-links needs from fetch: the status of one address. Redirects are not followed. */
export type StatusFetch = (url: string) => Promise<{ status: number }>;

const CONCURRENCY = 5;
const TIMEOUT_MS = 15_000;

/** The address to check for a rival: its link, else its App Store page, else none. */
export function rivalUrl(rival: DraftRival): string {
  if (rival.url) return rival.url;
  if (rival.appStoreId) return `https://apps.apple.com/app/id${rival.appStoreId}`;
  return '';
}

/**
 * A status check over `fetchImpl` with a timeout and an honest User-Agent; a redirect counts as live, so it is not followed.
 * An address that is not a public internet host (a private IP literal, a local name, a name that resolves to a private
 * address) is never requested and counts as status 0.
 */
export function createStatusFetch(fetchImpl: typeof fetch): StatusFetch {
  return async (url) => {
    if (fetchRefusal(url)) return { status: 0 };
    try {
      const res = await fetchImpl(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { 'User-Agent': 'someone-built-it-link-check (+https://github.com/steve-cstech/someone-built-it)' },
      });
      await res.body?.cancel();
      return { status: res.status };
    } catch (err) {
      if (isRefusal(err)) return { status: 0 };
      throw err;
    }
  };
}

export const defaultFetch: StatusFetch = createStatusFetch(guardedFetch());

/** Checks every rival's link. A thrown fetch error is status 0; a rival with no address is not ok. */
export async function checkLinks(cases: DraftCase[], fetchStatus: StatusFetch): Promise<LinkResult[]> {
  const jobs = cases.flatMap((c) => c.known_rivals.map((r) => ({ caseId: c.id, rival: r, url: rivalUrl(r) })));
  const results: LinkResult[] = new Array<LinkResult>(jobs.length);
  let next = 0;
  async function worker(): Promise<void> {
    for (let i = next++; i < jobs.length; i = next++) {
      const { caseId, rival, url } = jobs[i];
      let status = 0;
      if (url !== '') {
        try {
          status = (await fetchStatus(url)).status;
        } catch {
          status = 0;
        }
      }
      results[i] = { case: caseId, rival: rival.name, url, status, ok: url !== '' && status >= 200 && status < 400 };
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, worker));
  return results;
}

/** Returns copies with checked_on set to `today` on rivals whose link was ok (and removed otherwise), and on every case. */
export function applyLinkChecks(cases: DraftCase[], results: LinkResult[], today: string): (DraftCase & { checked_on: string })[] {
  const ok = new Set(results.filter((r) => r.ok).map((r) => `${r.case}\u0000${r.rival}\u0000${r.url}`));
  return cases.map((c) => ({
    ...c,
    checked_on: today,
    known_rivals: c.known_rivals.map((r) => {
      const { checked_on: _old, ...rest } = r;
      void _old;
      return ok.has(`${c.id}\u0000${r.name}\u0000${rivalUrl(r)}`) ? { ...rest, checked_on: today } : rest;
    }),
  }));
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: { out: { type: 'string', default: packagePath(CASES_PATH) } },
    allowPositionals: true,
  });
  const input = positionals[0];
  if (!input) {
    console.error('Usage: npx tsx benchmark/check-links.ts benchmark/proposed.jsonl --out benchmark/cases.jsonl');
    process.exit(2);
  }
  const today = new Date().toISOString().slice(0, 10);
  const cases = loadDrafts(resolve(input));
  const results = await checkLinks(cases, defaultFetch);
  const failed = results.filter((r) => !r.ok);
  for (const r of failed) console.log(`FAIL  ${r.case}  ${r.rival}  ${r.url || '(no address)'}  status ${r.status}`);
  const dated = applyLinkChecks(cases, results, today);
  console.log(`${results.length - failed.length} of ${results.length} links ok, ${failed.length} failed.`);
  if (failed.length > 0) {
    console.error(`Not writing ${values.out}: fix or remove the failed rivals and run again.`);
    process.exit(1);
  }
  // Published fields only: the Case schema drops evidence and enforces checked_on everywhere.
  const published: Case[] = dated.map(({ evidence: _evidence, ...rest }) => {
    void _evidence;
    return rest as Case;
  });
  writeCases(resolve(values.out), published);
  console.log(`${published.length} cases written to ${values.out}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
