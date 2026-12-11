import { describe, expect, it } from 'vitest';
import {
  SHARED_HOSTS,
  normaliseDomain,
  normaliseName,
  normaliseUrl,
  rivalKey,
  rivalKeys,
  sameRival,
  storeIds,
} from '../src/match.js';

describe('normaliseUrl', () => {
  it('lowercases, upgrades http, strips www, tracking params, fragment, trailing slash, sorts query', () => {
    expect(normaliseUrl('http://www.A.com/pricing/?utm_source=x&b=2&a=1#top')).toBe(
      'https://a.com/pricing?a=1&b=2',
    );
  });
  it('strips ref, gclid, fbclid and utm_* but keeps other parameters', () => {
    expect(normaliseUrl('https://a.com/p?ref=x&gclid=1&fbclid=2&utm_medium=m&id=7')).toBe(
      'https://a.com/p?id=7',
    );
  });
  it('strips default ports, including port 80 on http', () => {
    expect(normaliseUrl('http://a.com:80/x')).toBe('https://a.com/x');
    expect(normaliseUrl('https://a.com:443/x')).toBe('https://a.com/x');
  });
  it('keeps a port that is not the default for its scheme', () => {
    expect(normaliseUrl('https://a.com:80/x')).toBe('https://a.com:80/x');
    expect(normaliseUrl('http://a.com:443/x')).toBe('https://a.com:443/x');
    expect(normaliseUrl('https://a.com:80/x')).not.toBe(normaliseUrl('https://a.com/x'));
  });
  it('returns addresses with a non-web scheme unchanged apart from trim and case', () => {
    expect(normaliseUrl(' mailto:A@B.com ')).toBe('mailto:a@b.com');
    expect(normaliseUrl('ftp://A.com/x')).toBe('ftp://a.com/x');
    expect(normaliseUrl('mailto:a@b.com')).not.toBe(normaliseUrl('https://b.com'));
    expect(normaliseUrl('a.com:8080/x')).toBe('https://a.com:8080/x');
  });
  it('turns a bare root into the host alone', () => {
    expect(normaliseUrl('https://a.com/')).toBe('https://a.com');
    expect(normaliseUrl('http://www.a.com')).toBe('https://a.com');
  });
  it('treats address variants as equal', () => {
    const variants = [
      'http://www.x.com/y/',
      'https://x.com/y',
      'https://X.com/y?utm_campaign=z',
      'https://x.com/y#frag',
    ];
    expect(new Set(variants.map(normaliseUrl)).size).toBe(1);
  });
  it('does not throw on an unparsable address', () => {
    expect(() => normaliseUrl('not a url')).not.toThrow();
  });
});

describe('normaliseDomain', () => {
  it('lowercases and strips scheme, www, path, port and query', () => {
    expect(normaliseDomain('https://www.ProjectionLab.com/pricing?x=1')).toBe('projectionlab.com');
    expect(normaliseDomain('http://a.com:8080/x')).toBe('a.com');
  });
});

describe('normaliseName', () => {
  it('lowercases and strips everything but a-z0-9', () => {
    expect(normaliseName('Gather & Group')).toBe('gathergroup');
  });
});

describe('SHARED_HOSTS', () => {
  it('lists hosts whose domain says nothing about the product', () => {
    for (const h of ['apps.apple.com', 'play.google.com', 'github.com', 'reddit.com', 'news.ycombinator.com']) {
      expect(SHARED_HOSTS).toContain(h);
    }
  });
});

describe('storeIds', () => {
  it('reads the App Store id, Play package and GitHub repo', () => {
    expect(storeIds('https://apps.apple.com/gb/app/x/id456')).toEqual({ appStoreId: '456' });
    expect(storeIds('https://play.google.com/store/apps/details?id=com.x.app&hl=en')).toEqual({
      playId: 'com.x.app',
    });
    expect(storeIds('https://github.com/Owner/Repo/issues')).toEqual({ githubRepo: 'owner/repo' });
    expect(storeIds('https://example.com/id123')).toEqual({});
  });
  it('does not treat github.com pages that are not repositories as repos', () => {
    expect(storeIds('https://github.com/topics/x')).toEqual({});
    expect(storeIds('https://github.com/orgs/foo/people')).toEqual({});
    expect(storeIds('https://github.com/marketplace/actions')).toEqual({});
    expect(storeIds('https://github.com/features/copilot')).toEqual({});
    expect(rivalKey({ url: 'https://github.com/topics/x', name: 'T' }).startsWith('url:')).toBe(true);
  });
});

describe('rivalKey', () => {
  it('prefers the appStoreId field', () => {
    expect(rivalKey({ appStoreId: '123', url: 'https://a.com', name: 'A' })).toBe('appstore:123');
  });
  it('reads the id from an App Store address', () => {
    expect(rivalKey({ url: 'https://apps.apple.com/gb/app/x/id456', name: 'X' })).toBe('appstore:456');
  });
  it('reads a Play package', () => {
    expect(rivalKey({ url: 'https://play.google.com/store/apps/details?id=com.x.app&hl=en', name: 'X' })).toBe(
      'play:com.x.app',
    );
  });
  it('reads a GitHub repo', () => {
    expect(rivalKey({ url: 'https://github.com/Owner/Repo/issues', name: 'R' })).toBe('github:owner/repo');
  });
  it('gives two Reddit threads two different url keys', () => {
    const a = rivalKey({ url: 'https://www.reddit.com/r/x/comments/1/a', name: 'a' });
    const b = rivalKey({ url: 'https://reddit.com/r/x/comments/2/b', name: 'b' });
    expect(a.startsWith('url:')).toBe(true);
    expect(b.startsWith('url:')).toBe(true);
    expect(a).not.toBe(b);
  });
  it('uses the domain for an ordinary address and the name when there is no address', () => {
    expect(rivalKey({ url: 'http://www.wealthr.co.uk/pricing', name: 'WealthR' })).toBe('domain:wealthr.co.uk');
    expect(rivalKey({ name: 'Gather & Group' })).toBe('name:gathergroup');
  });
  it('gives two TrustMRR listings two different url keys, so they never merge', () => {
    const a = { url: 'https://trustmrr.com/startup/alpha', name: 'Alpha' };
    const b = { url: 'https://www.trustmrr.com/startup/beta', name: 'Beta' };
    expect(rivalKey(a).startsWith('url:')).toBe(true);
    expect(rivalKey(a)).not.toBe(rivalKey(b));
    expect(sameRival(a, b)).toBe(false);
  });
  it('treats substack and medium subdomains as shared hosts', () => {
    expect(rivalKey({ url: 'https://foo.substack.com/p/x', name: 'F' }).startsWith('url:')).toBe(true);
    expect(rivalKey({ url: 'https://foo.medium.com/x', name: 'F' }).startsWith('url:')).toBe(true);
  });
});

describe('rivalKeys', () => {
  it('returns every strong key and never a name key', () => {
    expect(rivalKeys({ name: 'W', appStoreId: '9', url: 'https://wealthr.co.uk' }).sort()).toEqual([
      'appstore:9',
      'domain:wealthr.co.uk',
    ]);
    expect(rivalKeys({ name: 'W' })).toEqual([]);
    expect(rivalKeys({ name: 'W', url: 'https://reddit.com/r/x/comments/1' })).toEqual([]);
  });
});

describe('sameRival', () => {
  it('matches the same site under different address forms', () => {
    expect(
      sameRival(
        { name: 'WealthR', url: 'https://wealthr.co.uk' },
        { name: 'wealth r', url: 'http://www.wealthr.co.uk/' },
      ),
    ).toBe(true);
  });
  it('matches a website to its App Store page when names agree and no strong key conflicts', () => {
    expect(
      sameRival(
        { name: 'WealthR', url: 'https://wealthr.co.uk' },
        { name: 'WealthR', appStoreId: '99', url: 'https://apps.apple.com/gb/app/wealthr/id99' },
      ),
    ).toBe(true);
  });
  it('does not match two different App Store ids', () => {
    expect(sameRival({ name: 'Snap', appStoreId: '1' }, { name: 'Snap', appStoreId: '2' })).toBe(false);
  });
  it('does not match two different product domains even with equal names', () => {
    expect(
      sameRival({ name: 'Snap', url: 'https://snap.com' }, { name: 'Snap', url: 'https://snap.io' }),
    ).toBe(false);
  });
  it('matches on a shared strong key whatever the names', () => {
    expect(sameRival({ name: 'A', appStoreId: '5' }, { name: 'B', url: 'https://apps.apple.com/us/app/b/id5' })).toBe(
      true,
    );
  });
  it('falls back to normalised names', () => {
    expect(sameRival({ name: 'Ghillie' }, { name: 'ghillie' })).toBe(true);
    expect(sameRival({ name: 'Ghillie' }, { name: 'Guiide' })).toBe(false);
  });
  it('does not match two empty names', () => {
    expect(sameRival({ name: '' }, { name: '!!' })).toBe(false);
  });
});
