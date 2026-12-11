/** Hosts where the domain says nothing about the product. *.substack.com and *.medium.com also count. */
export const SHARED_HOSTS: ReadonlySet<string> = new Set([
  'apps.apple.com',
  'itunes.apple.com',
  'play.google.com',
  'github.com',
  'reddit.com',
  'medium.com',
  'substack.com',
  'producthunt.com',
  'trustmrr.com', // revenue-verification listings: one page per product, the domain is not the product
  'youtube.com',
  'x.com',
  'twitter.com',
  'linkedin.com',
  'facebook.com',
  'news.ycombinator.com',
]);

/** github.com first path segments that are site sections, not account names. */
const GITHUB_RESERVED: ReadonlySet<string> = new Set([
  'about', 'apps', 'collections', 'contact', 'customer-stories', 'enterprise', 'events', 'explore',
  'features', 'issues', 'login', 'logout', 'marketplace', 'new', 'notifications', 'orgs', 'pricing',
  'pulls', 'search', 'security', 'settings', 'signup', 'sponsors', 'topics', 'trending',
]);

const TRACKING_PARAMS = new Set(['ref', 'gclid', 'fbclid']);

/** A query parameter that only tracks where a visitor came from, so it never makes a different page. */
export function isTrackingParam(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith('utm_') || TRACKING_PARAMS.has(lower);
}

function parse(url: string): URL | undefined {
  const trimmed = url.trim();
  // A scheme with no "//" that is not a port, such as mailto:a@b.com, is not a web address.
  if (/^[a-z][a-z0-9+.-]*:(?!\d|\/\/)/i.test(trimmed)) return undefined;
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    return undefined;
  }
}

function bareHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^www\./, '');
}

/** The full-address form used for the page cache, honesty rule 1 and de-duplication. */
export function normaliseUrl(url: string): string {
  const u = parse(url);
  if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) return url.trim().toLowerCase();
  const host = bareHost(u.hostname);
  const port = u.port ? `:${u.port}` : '';
  const path = u.pathname.replace(/\/+$/, '');
  const params = [...u.searchParams.entries()]
    .filter(([k]) => !isTrackingParam(k))
    .sort(([ak, av], [bk, bv]) => (ak === bk ? (av < bv ? -1 : av > bv ? 1 : 0) : ak < bk ? -1 : 1));
  const query = params.length
    ? `?${params.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')}`
    : '';
  return `https://${host}${port}${path}${query}`;
}

/** Lower case host without scheme, www, port, path or query. */
export function normaliseDomain(url: string): string {
  const u = parse(url);
  return u ? bareHost(u.hostname) : url.trim().toLowerCase();
}

/** Lower case with everything but [a-z0-9] removed. */
export function normaliseName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isSharedHost(host: string): boolean {
  return SHARED_HOSTS.has(host) || host.endsWith('.substack.com') || host.endsWith('.medium.com');
}

export function storeIds(url: string): { appStoreId?: string; playId?: string; githubRepo?: string } {
  const u = parse(url);
  if (!u) return {};
  const host = bareHost(u.hostname);
  if (host === 'apps.apple.com' || host === 'itunes.apple.com') {
    const m = /(?:^|\/)id(\d+)(?:[/?]|$)/.exec(u.pathname);
    return m ? { appStoreId: m[1] } : {};
  }
  if (host === 'play.google.com') {
    const id = u.searchParams.get('id');
    return id ? { playId: id } : {};
  }
  if (host === 'github.com') {
    const [owner, repo] = u.pathname.split('/').filter(Boolean);
    if (owner && repo && !GITHUB_RESERVED.has(owner.toLowerCase())) return { githubRepo: `${owner}/${repo.replace(/\.git$/i, '')}`.toLowerCase() };
  }
  return {};
}

interface RivalLike {
  appStoreId?: string;
  url?: string;
  name: string;
}

/** Strong keys by kind, e.g. { appstore: '1', domain: 'a.com' }. */
function strongKeys(r: RivalLike): Record<string, string> {
  const keys: Record<string, string> = {};
  const ids = r.url ? storeIds(r.url) : {};
  const appStoreId = r.appStoreId || ids.appStoreId;
  if (appStoreId) keys.appstore = appStoreId;
  if (ids.playId) keys.play = ids.playId;
  if (ids.githubRepo) keys.github = ids.githubRepo;
  if (r.url) {
    const host = normaliseDomain(r.url);
    if (host && !isSharedHost(host)) keys.domain = host;
  }
  return keys;
}

/** The one primary key used to merge candidates. */
export function rivalKey(r: RivalLike): string {
  const keys = strongKeys(r);
  if (keys.appstore) return `appstore:${keys.appstore}`;
  if (keys.play) return `play:${keys.play}`;
  if (keys.github) return `github:${keys.github}`;
  if (r.url && !keys.domain && normaliseDomain(r.url)) return `url:${normaliseUrl(r.url)}`;
  if (keys.domain) return `domain:${keys.domain}`;
  return `name:${normaliseName(r.name)}`;
}

/** Every strong key that applies; never a name key. */
export function rivalKeys(r: RivalLike): string[] {
  return Object.entries(strongKeys(r)).map(([kind, value]) => `${kind}:${value}`);
}

/** Same product: a shared strong key; else no conflicting strong key of one kind and equal names. */
export function sameRival(a: RivalLike, b: RivalLike): boolean {
  const ka = strongKeys(a);
  const kb = strongKeys(b);
  let conflict = false;
  for (const kind of Object.keys(ka)) {
    if (!(kind in kb)) continue;
    if (ka[kind] === kb[kind]) return true;
    conflict = true;
  }
  if (conflict) return false;
  const na = normaliseName(a.name);
  return na !== '' && na === normaliseName(b.name);
}
