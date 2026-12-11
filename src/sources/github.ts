import { USER_AGENT } from '../config.js';
import { redactSecrets, secretForms } from '../redact.js';
import type { Query, QueryAngle, SearchHit } from '../types.js';
import { readBody } from './fetch.js';
import { guardedFetch, hostRefusal } from './netguard.js';
import type { Source, SourceResult } from './source.js';

const SEARCH_URL = 'https://api.github.com/search/repositories';
const API_VERSION = '2022-11-28';
const RESULTS_PER_QUERY = 10;
const QUERY_MAX = 256;
const SNIPPET_MAX = 300;
const REQUEST_TIMEOUT_MS = 15_000;
// A ten-item search reply is well under 100 KB; anything near this is not a GitHub reply.
const MAX_REPLY_BYTES = 1024 * 1024;
// docs/providers.md, "GitHub repository search": search allows 10 requests a minute without a token and 30 with
// one. 6.5 s and 2.5 s give about 9 and 24 a minute, under both with margin.
const GAP_NO_TOKEN_MS = 6500;
const GAP_TOKEN_MS = 2500;
// A service that is down fails every call; stop paying that wait.
const MAX_CONSECUTIVE_FAILURES = 3;

/** Only these angles are repository searches; an audience or a country phrase finds no repository. */
const REPO_ANGLES: ReadonlySet<QueryAngle> = new Set<QueryAngle>(['job', 'app-for', 'user-wording', 'broadened']);

class GitHubError extends Error {
  constructor(
    message: string,
    /** True when every later call would fail too (rate limited or credential rejected), so the source stops. */
    readonly fatal: boolean,
  ) {
    super(message);
  }
}

/** A failure reason for the report and trail. The token is taken out: an error message can echo the request header. */
function reason(err: unknown, token?: string): string {
  const message = err instanceof Error ? err.message : String(err);
  const clean = token ? redactSecrets(message, secretForms([token])) : message;
  return clean.replace(/\s+/g, ' ').trim().slice(0, 200) || 'unknown error';
}

function snippetOf(description: unknown): string {
  if (typeof description !== 'string') return '';
  const flat = description.replace(/\s+/g, ' ').trim();
  return flat.length <= SNIPPET_MAX ? flat : `${flat.slice(0, SNIPPET_MAX - 1).trimEnd()}…`;
}

/**
 * Hosts where a homepage names a package, a docs site or a user's pages, not a product: rivalKey() would key every
 * repo on one of them as the same candidate. Such a repo keeps its repository address, which keys by owner/repo.
 */
const NON_PRODUCT_HOSTS: readonly string[] = [
  'pypi.org', 'npmjs.com', 'npmjs.org', 'crates.io', 'pkg.go.dev', 'docs.rs', 'hub.docker.com', 'rubygems.org',
  'packagist.org', 'nuget.org', 'readthedocs.io', 'readthedocs.org', 'github.io',
];

function isNonProductHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  return NON_PRODUCT_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

/** The repository's homepage as a public http(s) address, or undefined. A bare host such as `example.com/app` gets https. */
function homepageOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text || /\s/.test(text)) return undefined;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return undefined;
  }
  // A repo owner can write anything here. Only a public web host is passed on.
  if (hostRefusal(parsed.href)) return undefined;
  // A single word ("none", "tbd") parses as https://none/ but is no web address.
  if (!parsed.hostname.includes('.')) return undefined;
  if (isNonProductHost(parsed.hostname)) return undefined;
  return parsed.href;
}

function toHit(raw: unknown, query: string): SearchHit | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  const fullName = r['full_name'];
  const repoUrl = r['html_url'];
  if (typeof fullName !== 'string' || !fullName || typeof repoUrl !== 'string' || !repoUrl) return undefined;
  return {
    title: fullName,
    url: homepageOf(r['homepage']) ?? repoUrl,
    snippet: snippetOf(r['description']),
    source: 'github',
    query,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resetNote(res: Response): string {
  const epoch = Number(res.headers.get('x-ratelimit-reset'));
  if (!Number.isFinite(epoch) || epoch <= 0) return '';
  return ` (resets ${new Date(epoch * 1000).toISOString()})`;
}

/**
 * The GitHub source: repository search, sorted by stars. Not a main source: GitHub holds code, not the product
 * pages the verdict rests on, so its failure does not set Low confidence. Calls go through the guarded fetch
 * unless a `fetchImpl` is injected, and only to api.github.com, which is where the token is sent.
 */
export function createGitHubSource(token?: string, fetchImpl: typeof fetch = guardedFetch()): Source {
  const gap = token ? GAP_TOKEN_MS : GAP_NO_TOKEN_MS;
  let lastCallAt: number | undefined;

  async function callOnce(term: string): Promise<{ items: unknown[]; exhausted: string | undefined }> {
    if (lastCallAt !== undefined) {
      const wait = lastCallAt + gap - Date.now();
      if (wait > 0) await sleep(wait);
    }
    lastCallAt = Date.now();

    const url = new URL(SEARCH_URL);
    url.searchParams.set('q', term.slice(0, QUERY_MAX));
    url.searchParams.set('sort', 'stars');
    url.searchParams.set('per_page', String(RESULTS_PER_QUERY));

    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': API_VERSION,
      'User-Agent': USER_AGENT,
    };
    if (token) headers['Authorization'] = `Bearer ${token}`;

    let res: Response;
    try {
      // redirect: 'error' so a redirect can never carry the request, or the token, to another host.
      res = await fetchImpl(url, { headers, redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (err) {
      throw new GitHubError(reason(err, token), false);
    }
    if (!res.ok) {
      if (res.status === 403 || res.status === 429) {
        const hint = token ? '' : '; set GITHUB_TOKEN for a higher limit';
        throw new GitHubError(`${res.status} rate limit reached${resetNote(res)}${hint}`, true);
      }
      if (res.status === 401) throw new GitHubError('401 the GITHUB_TOKEN was rejected', true);
      throw new GitHubError(String(res.status), false);
    }
    let text: string | undefined;
    try {
      text = await readBody(res, MAX_REPLY_BYTES);
    } catch (err) {
      throw new GitHubError(reason(err, token), false);
    }
    if (text === undefined) throw new GitHubError('reply was too large', false);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new GitHubError('reply was not valid JSON', false);
    }
    const items = typeof body === 'object' && body !== null ? (body as Record<string, unknown>)['items'] : undefined;
    if (!Array.isArray(items)) throw new GitHubError('reply had no items list', false);
    // The reply that used the last request of the window is fine, but the next one would be refused.
    const exhausted = res.headers.get('x-ratelimit-remaining') === '0' ? `rate limit reached${resetNote(res)}` : undefined;
    return { items, exhausted };
  }

  return {
    id: 'github',
    main: false,
    // GitHub has no country filter, so the country is not read.
    async search(queries: Query[]): Promise<SourceResult> {
      const eligible = queries.filter((query) => REPO_ANGLES.has(query.angle));
      const seen = new Set<string>();
      const hits: SearchHit[] = [];
      const perQuery: SourceResult['perQuery'] = [];
      let calls = 0;
      let failures = 0;
      let consecutive = 0;
      let firstReason: string | undefined;
      let notRun = 0;
      let exhausted: string | undefined;

      for (const [i, query] of eligible.entries()) {
        calls += 1;
        try {
          const out = await callOnce(query.text);
          consecutive = 0;
          const found = out.items.flatMap((r) => toHit(r, query.text) ?? []);
          perQuery.push({ query: query.text, hits: found });
          for (const hit of found) {
            if (seen.has(hit.url)) continue;
            seen.add(hit.url);
            hits.push(hit);
          }
          if (out.exhausted) {
            exhausted = out.exhausted;
            notRun = eligible.length - i - 1;
            break;
          }
        } catch (err) {
          failures += 1;
          consecutive += 1;
          const why = reason(err, token);
          firstReason ??= why;
          perQuery.push({ query: query.text, hits: [], error: why });
          if ((err instanceof GitHubError && err.fatal) || consecutive >= MAX_CONSECUTIVE_FAILURES) {
            notRun = eligible.length - i - 1;
            break;
          }
        }
      }

      if (exhausted && notRun > 0) {
        return { hits, calls, perQuery, unavailable: `github: ${notRun} of ${eligible.length} searches not run (${exhausted})` };
      }
      if (failures === 0) return { hits, calls, perQuery };
      if (hits.length === 0) {
        const skipped = notRun > 0 ? ` (${notRun} of ${eligible.length} searches not run)` : '';
        return { hits, calls, perQuery, unavailable: `github: ${firstReason}${skipped}` };
      }
      const skipped = notRun > 0 ? `, ${notRun} not run` : '';
      return { hits, calls, perQuery, unavailable: `github: ${failures} of ${eligible.length} searches failed${skipped} (${firstReason})` };
    },
  };
}
