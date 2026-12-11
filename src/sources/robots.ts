import robotsParser from 'robots-parser';
import { fetchRefusal, guardedFetch } from './netguard.js';

type Robots = ReturnType<typeof robotsParser>;

/** Per-run store of robots.txt answers: one fetch per origin, shared by concurrent callers. `null` means no usable file. */
export type RobotsCache = Map<string, Promise<Robots | null>>;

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
 * The first MAX_ROBOTS_BYTES of the body, read as a stream so a huge or endless file is never held whole.
 * Undefined when the declared length is already over the cap (the caller treats that like a failed fetch).
 */
async function readCapped(response: Response): Promise<string | undefined> {
  const declared = Number(response.headers.get('content-length'));
  if (response.headers.get('content-length') !== null && Number.isFinite(declared) && declared > MAX_ROBOTS_BYTES) {
    response.body?.cancel().catch(() => undefined);
    return undefined;
  }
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

async function loadRobots(origin: string, userAgent: string, fetchImpl: typeof fetch, timeoutMs: number): Promise<Robots | null> {
  const robotsUrl = `${origin}/robots.txt`;
  try {
    const response = await fetchRobotsResponse(robotsUrl, userAgent, fetchImpl, AbortSignal.timeout(timeoutMs));
    // A missing file (4xx) means no rules. The plan also counts a server error or a failed fetch as allowed.
    if (!response?.ok) return null;
    const body = await readCapped(response);
    return body === undefined ? null : robotsParser(robotsUrl, body);
  } catch {
    return null;
  }
}

/**
 * Whether `userAgent` may fetch `url` under the host's robots.txt. A robots.txt that cannot be fetched counts as allowed.
 * Pass the same `cache` for a whole run so each origin is read once; without one every call fetches.
 */
export async function isAllowed(
  url: string,
  userAgent: string,
  fetchImpl: typeof fetch = guardedFetch(),
  cache: RobotsCache = createRobotsCache(),
  timeoutMs: number = ROBOTS_TIMEOUT_MS,
): Promise<boolean> {
  let origin: string;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    origin = parsed.origin;
  } catch {
    return false;
  }
  let pending = cache.get(origin);
  if (!pending) {
    pending = loadRobots(origin, userAgent, fetchImpl, timeoutMs);
    cache.set(origin, pending);
  }
  const robots = await pending;
  if (!robots) return true;
  // `undefined` means the address does not belong to this robots.txt; nothing forbids it.
  return robots.isAllowed(url, productToken(userAgent)) !== false;
}
