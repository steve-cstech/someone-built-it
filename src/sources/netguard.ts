import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP, type LookupFunction } from 'node:net';
import { Agent } from 'undici';

/**
 * Network safety (SSRF). The tool fetches addresses that search results and opened pages hand it, so any of them
 * can point at this machine, the local network or a cloud metadata service. Everything here decides one thing:
 * is a destination a public internet host. See docs/providers.md, "Network safety".
 */

/** The text shown under "What I could not check" for a refused address. */
export const REFUSAL_REASON = 'not opened: address is not a public internet host';

const REFUSAL_CODE = 'ERR_SBI_PRIVATE_ADDRESS';

/** Raised by the connect-time check. `fetch` wraps it as the `cause` of a TypeError; use `isRefusal` to find it. */
export class PrivateAddressError extends Error {
  readonly code = REFUSAL_CODE;
  constructor(readonly address: string) {
    super(`${address} is not a public internet address`);
    this.name = 'PrivateAddressError';
  }
}

/** True if `err`, or anything in its cause chain, is a refusal made by this module. */
export function isRefusal(err: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = err;
  while (current && typeof current === 'object' && !seen.has(current)) {
    if (current instanceof PrivateAddressError || (current as { code?: unknown }).code === REFUSAL_CODE) return true;
    seen.add(current);
    const inner = current as { cause?: unknown; errors?: unknown };
    if (Array.isArray(inner.errors) && inner.errors.some((e) => isRefusal(e))) return true;
    current = inner.cause;
  }
  return false;
}

function parseIPv4(text: string): number[] | undefined {
  const parts = text.split('.');
  if (parts.length !== 4) return undefined;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined;
    const n = Number(part);
    if (n > 255) return undefined;
    octets.push(n);
  }
  return octets;
}

/** Eight 16-bit groups, or undefined if the text is not a well-formed IPv6 address. A zone id (%eth0) is ignored. */
function parseIPv6(input: string): number[] | undefined {
  const text = input.split('%')[0] ?? '';
  if (isIP(text) !== 6) return undefined;
  let rest = text;
  const tail: number[] = [];
  const dotted = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(rest);
  if (dotted) {
    const v4 = parseIPv4(dotted[1] as string);
    if (!v4) return undefined;
    tail.push(((v4[0] as number) << 8) | (v4[1] as number), ((v4[2] as number) << 8) | (v4[3] as number));
    rest = rest.slice(0, rest.length - (dotted[1] as string).length) + '0:0';
  }
  const halves = rest.split('::');
  if (halves.length > 2) return undefined;
  const groups = (side: string): number[] => (side === '' ? [] : side.split(':').map((g) => Number.parseInt(g, 16)));
  const head = groups(halves[0] as string);
  const back = halves.length === 2 ? groups(halves[1] as string) : [];
  const fill = 8 - head.length - back.length;
  if (halves.length === 1 ? head.length !== 8 : fill < 1) return undefined;
  const all = [...head, ...new Array<number>(halves.length === 2 ? fill : 0).fill(0), ...back];
  if (all.length !== 8 || all.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff)) return undefined;
  if (dotted) {
    all[6] = tail[0] as number;
    all[7] = tail[1] as number;
  }
  return all;
}

function publicIPv4(o: number[]): boolean {
  const [a, b, c] = o as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return false; // "this network", RFC 1918, loopback
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return false; // link-local, including 169.254.169.254
  if (a === 172 && b >= 16 && b <= 31) return false; // RFC 1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // IETF protocol assignments, TEST-NET-1
  if (a === 192 && b === 168) return false; // RFC 1918
  if (a === 192 && b === 88 && c === 99) return false; // 6to4 relay anycast (deprecated)
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3
  if (a >= 224) return false; // multicast, reserved, broadcast
  return true;
}

function v4FromGroups(hi: number, lo: number): number[] {
  return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];
}

function publicIPv6(g: number[]): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [number, number, number, number, number, number, number, number];
  // IPv4-mapped (::ffff:a.b.c.d): judged as the IPv4 address it carries.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) return publicIPv4(v4FromGroups(g6, g7));
  // NAT64 well-known prefix (64:ff9b::/96): judged as the embedded IPv4 address.
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return publicIPv4(v4FromGroups(g6, g7));
  // Only global unicast 2000::/3 is public. That leaves out ::, ::1, fc00::/7, fe80::/10, fec0::/10, ff00::/8, 100::/64
  // and the IPv4-compatible ::a.b.c.d form.
  if ((g0 & 0xe000) !== 0x2000) return false;
  if (g0 === 0x2001 && g1 === 0x0db8) return false; // documentation
  if (g0 === 0x2001 && g1 === 0) return false; // Teredo
  if (g0 === 0x2001 && g1 >= 0x10 && g1 <= 0x2f) return false; // ORCHID and other IETF protocol ranges (2001:10::/28, 2001:20::/28)
  if (g0 === 0x2002) return publicIPv4(v4FromGroups(g1, g2)); // 6to4: the IPv4 address sits in bits 16 to 47
  if (g0 === 0x3fff && g1 < 0x1000) return false; // documentation (3fff::/20)
  return true;
}

/** True only for a well-formed address on the public internet. Anything unparseable is not public. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address.split('%')[0] ?? '');
  if (family === 4) {
    const octets = parseIPv4(address);
    return octets !== undefined && publicIPv4(octets);
  }
  if (family === 6) {
    const groups = parseIPv6(address);
    return groups !== undefined && publicIPv6(groups);
  }
  return false;
}

const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal'];

/** The host of a URL as it will be connected to: lower case, no brackets, no trailing dot. */
function hostOf(url: URL): string {
  return url.hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '');
}

/** True for a host name that is a local name by convention: localhost, *.localhost, *.local, *.internal. */
export function isLocalName(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return h === 'localhost' || BLOCKED_SUFFIXES.some((s) => h.endsWith(s));
}

export function isIpLiteral(host: string): boolean {
  return isIP(host.replace(/^\[(.*)\]$/, '$1').split('%')[0] ?? '') !== 0;
}

/**
 * Why a URL must not be fetched or listed as a candidate, judged from the text of the URL alone (no DNS), or
 * undefined if it may be. Refuses: anything not http or https, `localhost`, `*.localhost`, `*.local`, `*.internal`
 * and every IP literal. Name lookups are checked later, at connection time, by `createGuardedLookup`.
 */
export function hostRefusal(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'not an http or https address';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'not an http or https address';
  const host = hostOf(parsed);
  if (!host) return 'not an http or https address';
  if (isLocalName(host)) return 'not a public internet host (local name)';
  if (isIpLiteral(host)) return 'not a public internet host (IP address)';
  return undefined;
}

/**
 * Why a URL must not be requested at all, judged from its text alone (no DNS), or undefined if it may be. Narrower than
 * `hostRefusal`: a public IP literal may be requested, a private or reserved one, a local name or a non-web scheme may
 * not. This runs on every page, redirect hop and robots.txt address before a request is made.
 */
export function fetchRefusal(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'not an http or https address';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'not an http or https address';
  const host = hostOf(parsed);
  if (!host) return 'not an http or https address';
  if (isLocalName(host)) return 'not a public internet host (local name)';
  if (isIpLiteral(host) && !isPublicAddress(host)) return 'not a public internet host (private or reserved IP address)';
  return undefined;
}

export type ResolvedAddress = { address: string; family: number };
/** Turns a host name into its addresses. Injectable so tests make no DNS query. */
export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;

const systemResolver: Resolver = async (hostname) => (await dnsLookup(hostname, { all: true, verbatim: true })).map((a) => ({ address: a.address, family: a.family }));

type LookupOptions = { family?: number | string; all?: boolean } | number | null | undefined;
type LookupCallback = (err: Error | null, address?: string | ResolvedAddress[], family?: number) => void;

/**
 * A `lookup` function for a socket (undici `connect.lookup`). It resolves the name and refuses the connection if ANY
 * answer is not a public address, so a name that resolves to a private address, or to a mix, never gets a socket. The
 * address it returns is the one the socket connects to, so a second DNS answer cannot replace it afterwards.
 */
export function createGuardedLookup(resolver: Resolver = systemResolver): (hostname: string, options: LookupOptions, callback: LookupCallback) => void {
  return (hostname, options, callback) => {
    const opts = typeof options === 'object' && options !== null ? options : { family: options ?? 0 };
    const wanted = Number(opts.family ?? 0);
    resolver(hostname).then(
      (answers) => {
        if (answers.length === 0) {
          callback(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND', hostname }));
          return;
        }
        const bad = answers.find((a) => !isPublicAddress(a.address));
        if (bad) {
          callback(new PrivateAddressError(bad.address));
          return;
        }
        const usable = wanted === 4 || wanted === 6 ? answers.filter((a) => a.family === wanted) : answers;
        const first = usable[0];
        if (!first) {
          callback(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND', hostname }));
          return;
        }
        if (opts.all) callback(null, usable);
        else callback(null, first.address, first.family);
      },
      (err: unknown) => callback(err instanceof Error ? err : new Error(String(err))),
    );
  };
}

/**
 * A `fetch` that only connects to public internet hosts. A literal address or local name in the URL is refused before
 * anything is sent (a socket to an IP literal never calls `lookup`); a name is checked at connection time, on the
 * address the socket will use. A refusal rejects with a `PrivateAddressError` that `isRefusal` recognises.
 * The caller still follows redirects itself (`redirect: 'manual'`) and calls this once per hop.
 */
export function createGuardedFetch(resolver?: Resolver): typeof fetch {
  const dispatcher = new Agent({ connect: { lookup: createGuardedLookup(resolver) as LookupFunction } });
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (fetchRefusal(url)) throw new PrivateAddressError(url);
    try {
      // The global fetch is read at call time. The dispatcher option is undici's; the DOM RequestInit type does not list it.
      return await globalThis.fetch(input, { ...init, dispatcher } as RequestInit);
    } catch (err) {
      if (isRefusal(err)) throw new PrivateAddressError(url);
      throw err;
    }
  }) as typeof fetch;
}

let shared: typeof fetch | undefined;
/** The one guarded fetch the tool uses when no `fetchImpl` is injected. */
export function guardedFetch(): typeof fetch {
  shared ??= createGuardedFetch();
  return shared;
}
