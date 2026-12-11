import robotsParser from 'robots-parser';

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

async function loadRobots(origin: string, userAgent: string, fetchImpl: typeof fetch, timeoutMs: number): Promise<Robots | null> {
  const robotsUrl = `${origin}/robots.txt`;
  try {
    const response = await fetchImpl(robotsUrl, {
      headers: { 'User-Agent': userAgent, Accept: 'text/plain,*/*;q=0.1' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    // A missing file (4xx) means no rules. The plan also counts a server error or a failed fetch as allowed.
    if (!response.ok) return null;
    const body = (await response.text()).slice(0, MAX_ROBOTS_BYTES);
    return robotsParser(robotsUrl, body);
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
  fetchImpl: typeof fetch = fetch,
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
