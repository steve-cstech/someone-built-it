import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createGuardedFetch,
  createGuardedLookup,
  fetchRefusal,
  hostRefusal,
  isPublicAddress,
  isRefusal,
  PrivateAddressError,
  REFUSAL_REASON,
  type Resolver,
} from '../src/sources/netguard.js';

describe('isPublicAddress: IPv4', () => {
  it.each([
    '0.0.0.0',
    '0.1.2.3',
    '10.0.0.1',
    '10.255.255.255',
    '100.64.0.1',
    '100.127.255.254',
    '127.0.0.1',
    '127.255.255.255',
    '169.254.169.254',
    '169.254.0.1',
    '172.16.0.1',
    '172.31.255.255',
    '192.0.0.1',
    '192.0.2.5',
    '192.168.1.1',
    '198.18.0.1',
    '198.19.255.255',
    '198.51.100.7',
    '203.0.113.9',
    '224.0.0.1',
    '239.255.255.255',
    '240.0.0.1',
    '255.255.255.255',
  ])('refuses %s', (ip) => {
    expect(isPublicAddress(ip)).toBe(false);
  });

  it.each(['8.8.8.8', '1.1.1.1', '93.184.216.34', '100.63.255.255', '100.128.0.1', '172.15.255.255', '172.32.0.1', '169.253.1.1', '11.0.0.1', '198.17.0.1', '198.20.0.1'])(
    'allows %s',
    (ip) => {
      expect(isPublicAddress(ip)).toBe(true);
    },
  );

  it('refuses anything that is not an address', () => {
    for (const bad of ['', 'example.com', '1.2.3', '1.2.3.4.5', '256.1.1.1', '1.2.3.-4']) expect(isPublicAddress(bad)).toBe(false);
  });
});

describe('isPublicAddress: IPv6', () => {
  it.each([
    '::',
    '::1',
    '0:0:0:0:0:0:0:1',
    'fc00::1',
    'fd12:3456:789a::1',
    'fe80::1',
    'fe80::1%eth0',
    'febf::1',
    'fec0::1',
    'ff02::1',
    'ff00::',
    '2001:db8::1',
    '2001::1',
    '100::1',
    '::2',
    '::1.2.3.4',
  ])('refuses %s', (ip) => {
    expect(isPublicAddress(ip)).toBe(false);
  });

  it('allows ordinary global unicast addresses', () => {
    for (const ip of ['2606:4700:4700::1111', '2a00:1450:4009:81f::200e', '2001:4860:4860::8888']) expect(isPublicAddress(ip)).toBe(true);
  });

  it.each([
    '::ffff:127.0.0.1',
    '::ffff:10.1.2.3',
    '::ffff:192.168.0.1',
    '::ffff:169.254.169.254',
    '::ffff:100.64.0.1',
    '::ffff:0.0.0.0',
    '::ffff:7f00:1',
    '::ffff:a9fe:a9fe',
    '0:0:0:0:0:ffff:c0a8:101',
    '64:ff9b::7f00:1',
    '64:ff9b::10.0.0.1',
    '2002:7f00:1::1',
    '2002:a9fe:a9fe::1',
  ])('refuses the IPv4-in-IPv6 form %s', (ip) => {
    expect(isPublicAddress(ip)).toBe(false);
  });

  it('allows an IPv4-mapped public address', () => {
    expect(isPublicAddress('::ffff:8.8.8.8')).toBe(true);
    expect(isPublicAddress('::ffff:808:808')).toBe(true);
  });

  it('refuses a malformed IPv6 address', () => {
    for (const bad of [':::', '1::2::3', '12345::1', 'g::1', '1:2:3:4:5:6:7:8:9']) expect(isPublicAddress(bad)).toBe(false);
  });
});

describe('hostRefusal', () => {
  it.each([
    'http://localhost/',
    'http://LOCALHOST:8080/x',
    'http://localhost./',
    'http://app.localhost/',
    'http://a.b.localhost/',
    'http://printer.local/',
    'http://db.internal/',
    'http://x.corp.internal./',
    'http://127.0.0.1/',
    'http://2130706433/',
    'http://0x7f.1/',
    'http://127.1/',
    'http://10.0.0.1:3000/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[fe80::1]/',
    'http://[fd00::1]:8080/',
    'http://8.8.8.8/',
    'http://[2606:4700:4700::1111]/',
    'ftp://example.com/',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'not a url',
  ])('refuses %s', (url) => {
    expect(hostRefusal(url)).toBeTruthy();
  });

  it.each(['https://example.com/', 'http://www.a.com/x?y=1', 'https://localhost.example.com/', 'https://notlocal.com/', 'https://internal.example/', 'https://my.local.example.org/'])(
    'accepts %s',
    (url) => {
      expect(hostRefusal(url)).toBeUndefined();
    },
  );
});

describe('fetchRefusal', () => {
  it('refuses private literals and local names but lets a public IP literal through', () => {
    expect(fetchRefusal('http://10.0.0.1/')).toBeTruthy();
    expect(fetchRefusal('http://[::ffff:7f00:1]/')).toBeTruthy();
    expect(fetchRefusal('http://localhost/')).toBeTruthy();
    expect(fetchRefusal('ftp://example.com/')).toBeTruthy();
    expect(fetchRefusal('http://8.8.8.8/')).toBeUndefined();
    expect(fetchRefusal('https://example.com/x')).toBeUndefined();
  });
});

/** A resolver stub, so no DNS query is made. */
function resolverFor(map: Record<string, string[]>): Resolver {
  return async (host) => {
    const found = map[host];
    if (!found) throw Object.assign(new Error(`ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
    return found.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };
}

type LookupResult = { err: Error | null; address?: unknown; family?: number };
function runLookup(lookup: ReturnType<typeof createGuardedLookup>, host: string, options: Record<string, unknown> | number = {}): Promise<LookupResult> {
  return new Promise((resolve) => {
    (lookup as unknown as (h: string, o: unknown, cb: (e: Error | null, a?: unknown, f?: number) => void) => void)(host, options, (err, address, family) =>
      resolve({ err, address, family }),
    );
  });
}

describe('createGuardedLookup (connect-time check on the resolved address)', () => {
  const lookup = createGuardedLookup(
    resolverFor({
      'public.example': ['93.184.216.34'],
      'rebind.example': ['10.0.0.5'],
      'metadata.example': ['169.254.169.254'],
      'loop6.example': ['::1'],
      'mapped.example': ['::ffff:127.0.0.1'],
      'mixed.example': ['93.184.216.34', '192.168.1.10'],
      'dual.example': ['2606:4700:4700::1111', '1.1.1.1'],
    }),
  );

  it('hands back a public address', async () => {
    const r = await runLookup(lookup, 'public.example');
    expect(r.err).toBeNull();
    expect(r.address).toBe('93.184.216.34');
    expect(r.family).toBe(4);
  });

  it('returns the whole list when asked for all addresses', async () => {
    const r = await runLookup(lookup, 'dual.example', { all: true });
    expect(r.err).toBeNull();
    expect(r.address).toEqual([
      { address: '2606:4700:4700::1111', family: 6 },
      { address: '1.1.1.1', family: 4 },
    ]);
  });

  it('honours a family filter', async () => {
    const r = await runLookup(lookup, 'dual.example', { family: 4 });
    expect(r.address).toBe('1.1.1.1');
  });

  it.each(['rebind.example', 'metadata.example', 'loop6.example', 'mapped.example'])('refuses a name that resolves to a private address: %s', async (host) => {
    for (const options of [{}, { all: true }, 4, 0]) {
      const r = await runLookup(lookup, host, options);
      expect(r.err).toBeInstanceOf(PrivateAddressError);
      expect(isRefusal(r.err)).toBe(true);
    }
  });

  it('refuses the whole name when any one of its addresses is private', async () => {
    const r = await runLookup(lookup, 'mixed.example', { all: true });
    expect(r.err).toBeInstanceOf(PrivateAddressError);
  });

  it('checks again on every call, so an address that changes between two lookups is caught', async () => {
    let calls = 0;
    const rebinding = createGuardedLookup(async () => {
      calls += 1;
      return [{ address: calls === 1 ? '93.184.216.34' : '127.0.0.1', family: 4 }];
    });
    expect((await runLookup(rebinding, 'flip.example')).err).toBeNull();
    expect((await runLookup(rebinding, 'flip.example')).err).toBeInstanceOf(PrivateAddressError);
  });

  it('passes a resolver failure on as an ordinary error, not a refusal', async () => {
    const r = await runLookup(lookup, 'unknown.example');
    expect(r.err).toBeInstanceOf(Error);
    expect(isRefusal(r.err)).toBe(false);
  });

  it('treats an empty answer as a failure', async () => {
    const empty = createGuardedLookup(async () => []);
    expect((await runLookup(empty, 'none.example')).err).toBeInstanceOf(Error);
  });
});

describe('isRefusal', () => {
  it('finds a refusal wrapped as the cause of another error, as fetch does', () => {
    const inner = new PrivateAddressError('10.0.0.1');
    const wrapped = new TypeError('fetch failed', { cause: inner });
    expect(isRefusal(wrapped)).toBe(true);
    expect(isRefusal(new TypeError('fetch failed', { cause: new Error('ECONNRESET') }))).toBe(false);
    expect(isRefusal('nope')).toBe(false);
    expect(isRefusal(undefined)).toBe(false);
  });

  it('carries the wording shown under "What I could not check"', () => {
    expect(REFUSAL_REASON).toBe('not opened: address is not a public internet host');
  });
});

describe('createGuardedFetch with a real dispatcher (loopback only, never leaves this machine)', () => {
  let server: Server | undefined;
  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  async function listen(): Promise<{ port: number; hits: () => number }> {
    let hits = 0;
    server = createServer((_req, res) => {
      hits += 1;
      res.end('secret');
    });
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    return { port: (server.address() as AddressInfo).port, hits: () => hits };
  }

  it('refuses a loopback IP literal without connecting', async () => {
    const { port, hits } = await listen();
    const guarded = createGuardedFetch();
    await expect(guarded(`http://127.0.0.1:${port}/`)).rejects.toSatisfy(isRefusal);
    expect(hits()).toBe(0);
  });

  it('refuses a name that resolves to loopback at connect time without connecting (DNS rebinding)', async () => {
    const { port, hits } = await listen();
    const guarded = createGuardedFetch(resolverFor({ 'rebind.example': ['127.0.0.1'] }));
    await expect(guarded(`http://rebind.example:${port}/`)).rejects.toSatisfy(isRefusal);
    expect(hits()).toBe(0);
  });

  it('refuses localhost by name without connecting', async () => {
    const { port, hits } = await listen();
    const guarded = createGuardedFetch();
    await expect(guarded(`http://localhost:${port}/`)).rejects.toSatisfy(isRefusal);
    expect(hits()).toBe(0);
  });
});
