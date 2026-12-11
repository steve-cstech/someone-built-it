/**
 * Preloaded into a spawned CLI (`node --import tsx --import <this file> src/cli.ts ...`) so the real
 * Anthropic and Brave adapters, the fetch step and the pipeline run end to end with no network.
 * It replaces the global fetch and answers by host. Test use only.
 */
const PAGE_SENTENCE = 'BedSwap lets allotment holders list spare seedlings and swap them with neighbours.';
const PAGE_HTML = `<html><head><title>BedSwap</title></head><body><main><h1>BedSwap</h1>
<p>${PAGE_SENTENCE}</p>
<p>Free for up to ten listings, then two pounds a month. Available across the UK. Create an account to start swapping seedlings today.</p>
<a href="/pricing">Pricing</a></main></body></html>`;

function replyFor(system: string, user: string): unknown {
  if (system.includes('# Extract facts')) {
    return { price: 'Free for up to ten listings', isFree: null, freeTier: true, based: null, platform: null, lastUpdate: null, ratingsCount: null };
  }
  if (system.includes('# The rival rule')) {
    void user;
    return { sameJob: true, sameAudience: true, liveInCountry: true, evidence: PAGE_SENTENCE, namedProducts: [] };
  }
  if (system.includes('write web and app store search queries')) {
    return {
      queries: [
        { text: 'seedling swap app', angle: 'job' },
        { text: 'swap spare plants with neighbours', angle: 'job' },
        { text: 'allotment seed sharing website', angle: 'audience' },
        { text: 'alternative to seed swap groups', angle: 'alternative-to' },
        { text: 'app for swapping garden plants', angle: 'app-for' },
        { text: 'seedling exchange uk', angle: 'country' },
      ],
    };
  }
  return { job: 'swap spare seedlings', audience: 'allotment holders', where: 'unspecified', platform: 'web app' };
}

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (url.hostname === 'api.anthropic.com') {
    const body = JSON.parse(String(init?.body ?? '{}')) as { system?: string; messages?: { content: string }[] };
    const text = JSON.stringify(replyFor(body.system ?? '', body.messages?.[0]?.content ?? ''));
    return Response.json({
      id: 'msg_stub',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-5-5',
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 1000, output_tokens: 200 },
    });
  }
  if (url.hostname === 'api.search.brave.com') {
    return Response.json({ web: { results: [{ title: 'BedSwap - swap spare seedlings', url: 'https://bedswap.example/', description: 'Swap seedlings.' }] } });
  }
  if (url.hostname === 'itunes.apple.com') {
    // Refused at once, so the App Store source stops after one call instead of pacing seven.
    return new Response('forbidden', { status: 403 });
  }
  if (url.pathname === '/robots.txt') return new Response('not found', { status: 404 });
  if (url.hostname === 'bedswap.example') {
    return new Response(PAGE_HTML, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
  }
  return new Response('not found', { status: 404 });
}) as typeof fetch;
