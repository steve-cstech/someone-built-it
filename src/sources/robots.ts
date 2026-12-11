import robotsParser from 'robots-parser';
import { fetchRefusal, guardedFetch, isRefusal } from './netguard.js';

type Robots = ReturnType<typeof robotsParser>;

/** RFC 9309 2.3.1.4: a robots.txt that answers 5xx or cannot be reached means complete disallow. */
const UNREADABLE = 'unreadable';

/** Per-run store of robots.txt answers: one fetch per origin, shared by concurrent callers. `null` means no rules apply. */
export type RobotsCache = Map<string, Promise<Robots | null | typeof UNREADABLE>>;

/** Whether a page may be fetched: `unreadable` means robots.txt answered 5xx or could not be reached, so it may not. */
export type RobotsVerdict = 'allowed' | 'disallowed' | 'unreadable';

export function createRobotsCache(): RobotsCache {
  return new Map();
}

// RFC 9309 asks parsers to read at least 500 KiB; anything larger is cut off.
const MAX_ROBOTS_BYTES = 512 * 1024;
export const ROBOTS_TIMEOUT_MS = 10_000;

/** The product token a robots.txt group is matched on: "someone-built-it/0.1.0 (+...)" becomes "someone-built-it". */
function productToken(userAgent: string): string {
  return userAgent.split(/[\s/]/)[0] || userAgent;
}

const MAX_ROBOTS_REDIRECTS = 5;

/** The robots.txt response, following redirects one hop at a time and checking each hop's address. Undefined if there is none. */
async function fetchRobotsResponse(robotsUrl: string, userAgent: string, fetchImpl: typeof fetch, signal: AbortSignal): Promise<Response | undefined> {
  let current = robotsUrl;
  for (let hop = 0; hop <= MAX_ROBOTS_REDIRECTS; hop += 1) {
    // A private address is never requested, on the first address or on any redirect to one.
    if (fetchRefusal(current)) return undefined;
    const response = await fetchImpl(current, {
      headers: { 'User-Agent': userAgent, Accept: 'text/plain,*/*;q=0.1' },
      redirect: 'manual',
      signal,
    });
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location) {
      response.body?.cancel().catch(() => undefined);
      current = new URL(location, current).href;
      continue;
    }
    return response;
  }
  return undefined;
}

/**
 * The first MAX_ROBOTS_BYTES of the body, read as a stream so a huge or endless file is never held whole. A declared
 * Content-Length does not change what is read: an oversized file is cut at the cap like a chunked one, so its rules
 * before the cap still apply and the outcome does not depend on a header.
 */
async function readCapped(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const room = MAX_ROBOTS_BYTES - total;
    if (value.byteLength >= room) {
      chunks.push(value.subarray(0, room));
      // Not awaited: some streams only settle a cancel once their other readers are done.
      reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  return new TextDecoder('utf-8').decode(Buffer.concat(chunks));
}

/**
 * The rules for one origin, following RFC 9309 2.3.1: a 2xx file is parsed; a 4xx (no file) means no rules; a 5xx, a
 * timeout or a network failure means complete disallow. Two cases still count as no rules: more than five redirects
 * (which the RFC lets a crawler treat as unavailable), and a robots.txt on a private address, which is never requested
 * (the page fetch refuses such an address itself and says so).
 */
async function loadRobots(origin: string, userAgent: string, fetchImpl: typeof fetch, timeoutMs: number): Promise<Robots | null | typeof UNREADABLE> {
  const robotsUrl = `${origin}/robots.txt`;
  try {
    const response = await fetchRobotsResponse(robotsUrl, userAgent, fetchImpl, AbortSignal.timeout(timeoutMs));
    if (!response) return null;
    if (response.status >= 500) {
      response.body?.cancel().catch(() => undefined);
      return UNREADABLE;
    }
    if (!response.ok) return null;
    const body = await readCapped(response);
    return robotsParser(robotsUrl, body);
  } catch (err) {
    return isRefusal(err) ? null : UNREADABLE;
  }
}

/**
 * Whether `userAgent` may fetch `url` under the host's robots.txt, and why not. A missing robots.txt allows everything;
 * one that answers 5xx or cannot be reached allows nothing (`unreadable`).
 * Pass the same `cache` for a whole run so each origin is read once; without one every call fetches.
 */
export async function robotsVerdict(
  url: string,
  userAgent: string,
  fetchImpl: typeof fetch = guardedFetch(),
  cache: RobotsCache = createRobotsCache(),
  timeoutMs: number = ROBOTS_TIMEOUT_MS,
): Promise<RobotsVerdict> {
  let origin: string;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'disallowed';
    origin = parsed.origin;
  } catch {
    return 'disallowed';
  }
  let pending = cache.get(origin);
  if (!pending) {
    pending = loadRobots(origin, userAgent, fetchImpl, timeoutMs);
    cache.set(origin, pending);
  }
  const robots = await pending;
  if (robots === UNREADABLE) return 'unreadable';
  if (!robots) return 'allowed';
  // `undefined` means the address does not belong to this robots.txt; nothing forbids it.
  return robots.isAllowed(url, productToken(userAgent)) !== false ? 'allowed' : 'disallowed';
}

/** `robotsVerdict` as a yes or no: true only when the page may be fetched. */
export async function isAllowed(
  url: string,
  userAgent: string,
  fetchImpl: typeof fetch = guardedFetch(),
  cache: RobotsCache = createRobotsCache(),
  timeoutMs: number = ROBOTS_TIMEOUT_MS,
): Promise<boolean> {
  return (await robotsVerdict(url, userAgent, fetchImpl, cache, timeoutMs)) === 'allowed';
}
