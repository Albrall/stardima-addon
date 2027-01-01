import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);
const fs = require('node:fs');
const os = require('node:os');
const vm = require('node:vm');
const pkg = require('../package.json');

const stardima = require('../src/lib/stardima.js');
const hosts = require('../src/lib/hosts.js');
const unpacker = require('../src/lib/unpacker.js');
const { LruCache } = require('../src/lib/async-tools.js');
const safeFetch = require('../src/lib/safe-fetch.js');
const relayHandler = require('../src/lib/relay-handler.js');
const catalogBuilder = require('../src/build-index.js');
const paginatedScan = require('../src/lib/paginated-scan.js');
const genreBuilder = require('../src/build-genres.js');
const familyBuilder = require('../src/build-families.js');

test('Arabic Title Normalization (normTitle)', () => {
  assert.equal(stardima.normTitle('أَبْطَالُ الدِّيجِيتَالِ'), 'ابطال الديجيتال');
  assert.equal(stardima.normTitle('المُحَقِّقُ كُونَان'), 'المحقق كونان');
  assert.equal(stardima.normTitle('مُغَامَرَاتٌ شَيِّقَةٌ'), 'مغامرات شيقه');
  assert.equal(stardima.normTitle('إِلَى الأَبَدِ'), 'الي الابد');
  assert.equal(stardima.normTitle('  سبيستون  '), 'سبيستون');
  assert.equal(stardima.normTitle('كابتن تسوباسا ١٩٨٣'), stardima.normTitle('كابتن تسوباسا 1983'));
  assert.equal(stardima.normTitle('كابتن تسوباسا ۱۹۸۳'), stardima.normTitle('كابتن تسوباسا 1983'));
});

test('Bounded LRU cache evicts least-recently-used entries', () => {
  const cache = new LruCache(3);
  cache.set('a', 1).set('b', 2).set('c', 3);
  assert.equal(cache.get('a'), 1); // a becomes most recently used
  cache.set('d', 4);              // b is now the least-recently-used entry
  assert.deepEqual([...cache.keys()], ['c', 'a', 'd']);
  assert.equal(cache.has('b'), false);
  cache.set('a', 10);             // updating a also refreshes its recency
  cache.set('e', 5);              // c is now oldest
  assert.deepEqual([...cache.keys()], ['d', 'a', 'e']);
  assert.equal(cache.get('a'), 10);
  assert.equal(cache.size, 3);
});

test('Safe fetch revalidates every redirect and applies browser-style POST downgrade', async () => {
  const calls = [];
  const result = await safeFetch.fetchAllowed('https://v2.hyperwatching.com/validate', {
    method: 'POST', headers: { Authorization: 'Bearer internal', 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'token=one',
  }, 1000, async (url, options) => {
    calls.push({ url, options });
    if (calls.length === 1) return new Response(null, { status: 302, headers: { location: 'https://cdn.stardima.com/continue' } });
    return new Response('ok', { status: 200 });
  });
  assert.equal(result.response.status, 200);
  assert.deepEqual(calls.map(call => call.url), [
    'https://v2.hyperwatching.com/validate', 'https://cdn.stardima.com/continue',
  ]);
  assert.ok(calls.every(call => call.options.redirect === 'manual'));
  assert.equal(calls[1].options.method, 'GET');
  assert.equal(calls[1].options.body, undefined);
  assert.equal(calls[1].options.headers.get('content-type'), null);
  assert.equal(calls[1].options.headers.get('authorization'), null);

  let attempted = 0;
  const blocked = await safeFetch.fetchAllowed('https://mixdrop.co/file', {}, 1000, async () => {
    attempted++;
    return new Response(null, { status: 302, headers: { location: 'https://attacker.example/collect' } });
  });
  assert.equal(blocked.forbidden, true);
  assert.equal(attempted, 1, 'Never fetch an off-allowlist redirect destination');
  assert.equal(safeFetch.isAllowedProxyUrl('ftp://mixdrop.co/file'), false);
  assert.equal(safeFetch.isAllowedProxyUrl('https://user@mixdrop.co/file'), false);
  assert.equal(safeFetch.isAllowedProxyUrl('https://mixdrop.co:8443/file'), false);
  assert.equal(safeFetch.isAllowedProxyUrl('https://site.word.tn/video.mp4', ['site.word.tn']), true);
  assert.equal(safeFetch.isAllowedProxyUrl('https://not-site.word.tn/video.mp4', ['site.word.tn']), false);
  assert.equal(safeFetch.isAllowedProxyUrl('https://lulustream.com/e/qzo743fgg29c'), true);
  assert.equal(safeFetch.isAllowedProxyUrl('https://luplaylu.com/e/qzo743fgg29c'), true);
  assert.equal(safeFetch.isAllowedProxyUrl('https://iimag.top/embed2/?id=https%3A%2F%2Flulustream.com%2Fe%2Fqzo743fgg29c'), true);
  assert.equal(safeFetch.isAllowedProxyUrl('https://lulustream.com.attacker.example/e/qzo743fgg29c'), false);
  assert.equal(safeFetch.isAllowedProxyUrl('https://luplaylu.com.attacker.example/e/qzo743fgg29c'), false);
  assert.equal(safeFetch.isSafePublicHttpsUrl('https://cdn-a.edge-example.net/master.m3u8'), true);
  assert.equal(safeFetch.isSafePublicHttpsUrl('http://cdn-a.edge-example.net/master.m3u8'), false);
  assert.equal(safeFetch.isSafePublicHttpsUrl('https://user@cdn-a.edge-example.net/master.m3u8'), false);
  assert.equal(safeFetch.isSafePublicHttpsUrl('https://cdn-a.edge-example.net:8443/master.m3u8'), false);
  for (const url of [
    'https://127.0.0.1/file', 'https://10.2.3.4/file', 'https://192.168.1.8/file',
    'https://169.254.169.254/latest/meta-data', 'https://172.20.1.1/file',
    'https://100.64.0.1/file', 'https://localhost/file', 'https://service.internal/file',
    'https://[::1]/file', 'https://[fe80::1]/file', 'https://[fc00::1]/file',
    'https://[::ffff:192.168.1.1]/file', 'https://[2001:db8::1]/file',
  ]) assert.equal(safeFetch.isSafePublicHttpsUrl(url), false, url);
  assert.equal(safeFetch.isSafePublicHttpsUrl('https://8.8.8.8/file'), true);
  assert.equal(safeFetch.isAllowedProxyUrl('https://cdn-a.edge-example.net/master.m3u8', [], ['cdn-a.edge-example.net']), true);
  assert.equal(safeFetch.isAllowedProxyUrl('https://cdn-a.edge-example.net.attacker.org/master.m3u8', [], ['cdn-a.edge-example.net']), false);

  let dynamicCalls = 0;
  const dynamic = await safeFetch.fetchAllowed('https://cdn-a.edge-example.net/master.m3u8', {}, 1000,
    async (input) => {
      dynamicCalls++;
      if (String(input).includes('cdn-a')) return new Response(null, { status: 302, headers: { location: 'https://cdn-b.edge-example.org/master.m3u8' } });
      return new Response('playlist');
    }, [], ['cdn-a.edge-example.net'], true);
  assert.equal(dynamic.response.status, 200);
  assert.equal(dynamicCalls, 2, 'A public dynamic CDN redirect is checked and followed');

  // Signed media targets can rotate through several unlisted CDN hosts. Include
  // every hop in this request-local allowlist, including a runtime-reported URL.
  const signedTarget = 'https://cdn-a.edge-example.net/hls/segment.ts?sig=1';
  const reportedRedirect = 'https://cdn-b.edge-example.org/hls/segment.ts?sig=2';
  const secondRedirect = 'https://cdn-c.edge-example.io/hls/segment.ts?sig=3';
  const finalRedirect = 'https://cdn-d.edge-example.co/hls/segment.ts?sig=4';
  const dynamicChainCalls = [];
  const dynamicChain = await safeFetch.fetchAllowed(signedTarget, {}, 1000, async input => {
    const requestUrl = String(input);
    dynamicChainCalls.push(requestUrl);
    if (requestUrl === signedTarget) {
      const response = new Response(null, { status: 302, headers: { location: 'stage-2.ts?sig=2' } });
      Object.defineProperty(response, 'url', { value: reportedRedirect });
      return response;
    }
    if (requestUrl === 'https://cdn-b.edge-example.org/hls/stage-2.ts?sig=2') {
      return new Response(null, { status: 307, headers: { location: secondRedirect } });
    }
    if (requestUrl === secondRedirect) {
      return new Response(null, { status: 302, headers: { location: finalRedirect } });
    }
    if (requestUrl === finalRedirect) return new Response('segment bytes');
    throw new Error('unexpected redirect hop ' + requestUrl);
  }, [], ['cdn-a.edge-example.net'], true);
  assert.equal(dynamicChain.response.status, 200);
  assert.equal(dynamicChain.url, finalRedirect);
  assert.deepEqual(dynamicChainCalls, [
    signedTarget, 'https://cdn-b.edge-example.org/hls/stage-2.ts?sig=2', secondRedirect, finalRedirect,
  ], 'Every safe public HTTPS host in the signed redirect chain is manually followed');

  dynamicCalls = 0;
  const privateRedirect = await safeFetch.fetchAllowed('https://cdn-a.edge-example.net/master.m3u8', {}, 1000,
    async input => {
      dynamicCalls++;
      return new Response(null, { status: 302, headers: { location: String(input).includes('cdn-a')
        ? 'https://cdn-b.edge-example.org/continue' : 'https://169.254.169.254/latest/meta-data' } });
    }, [], ['cdn-a.edge-example.net'], true);
  assert.equal(privateRedirect.forbidden, true);
  assert.equal(dynamicCalls, 2, 'An unsafe later redirect hop is rejected before its destination is fetched');

  const callerController = new AbortController();
  const aborted = safeFetch.fetchAllowed('https://mixdrop.co/slow', { signal: callerController.signal }, 1000,
    (_url, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new Error('request aborted')), { once: true });
    }));
  callerController.abort();
  await assert.rejects(aborted, /request aborted/);
});

test('Bounded response readers reject oversized and stalled upstream bodies', async () => {
  assert.deepEqual(await safeFetch.readResponseJson(new Response('{"ok":true}'), { maxBytes: 32 }), { ok: true });

  const oversized = new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(9)); controller.close(); },
  }));
  await assert.rejects(safeFetch.readResponseText(oversized, { maxBytes: 8 }), /body too large/);

  let cancelled = false;
  const stalled = new Response(new ReadableStream({
    pull() { return new Promise(() => {}); },
    cancel() { cancelled = true; },
  }));
  await assert.rejects(safeFetch.readResponseText(stalled, { timeoutMs: 20 }), /deadline exceeded/);
  assert.equal(cancelled, true, 'A timed-out upstream body must be cancelled');
});

test('Lulustream uses its luplaylu player alias and canonical CDN headers', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const initial = 'https://lulustream.com/e/qzo743fgg29c';
  const final = 'https://luplaylu.com/e/qzo743fgg29c';
  const media = 'https://ab12.tnmr.org/stream/master.m3u8';
  try {
    globalThis.fetch = async (input, options) => {
      const url = String(input);
      calls.push({ url, redirect: options.redirect, headers: options.headers });
      if (url === final) return new Response(`<script>file="${media}"</script>`);
      throw new Error('Unexpected fetch ' + url);
    };
    const resolved = await hosts.resolveHost(initial);
    assert.equal(resolved.url, media);
    assert.equal(resolved.type, 'hls');
    assert.equal(resolved.referer, 'https://lulustream.com/');
    assert.deepEqual(calls.map(call => call.url), [final], 'Use the player alias directly instead of failing on the canonical upload hostname');
    assert.ok(calls.every(call => call.redirect === 'manual'));
    assert.equal(hosts.normalizeLulustreamPlayerUrl(initial), final);
    assert.ok(calls.every(call => call.headers.get('referer') === 'https://lulustream.com/'));
    assert.ok(calls.every(call => call.headers.get('origin') === 'https://lulustream.com'));
    assert.equal(hosts.canonicalReferer(final), 'https://lulustream.com/');
    assert.deepEqual(hosts.mediaRequestHeaders('https://luplaylu.com/e/file', { Accept: '*/*' }), {
      Accept: '*/*', Referer: 'https://lulustream.com/', Origin: 'https://lulustream.com',
    });
  } finally { globalThis.fetch = originalFetch; }
});

test('Uqload embed requests use the provider Referer and reject a promo-only source', async () => {
  const originalFetch = globalThis.fetch;
  const embed = 'https://uqload.vc/embed-22hj3yn68pjn.html';
  const promo = 'https://strm1.uqload.vc/taunt/promo/master.m3u8';
  let request;
  try {
    globalThis.fetch = async (input, options) => {
      request = { url: String(input), headers: options.headers };
      return new Response(`<script>file="${promo}"</script>`);
    };
    const resolved = await hosts.resolveHost(embed);
    assert.equal(resolved, null, 'A promo-only embed must not be emitted as episode media');
    assert.equal(request.url, embed);
    assert.equal(request.headers.get('referer'), 'https://uqload.vc/');
    assert.equal(request.headers.get('origin'), 'https://uqload.vc');
  } finally { globalThis.fetch = originalFetch; }
});

test('Embed extraction accepts safe HTTPS CDN hosts outside the static list and rejects unsafe targets', async () => {
  const originalFetch = globalThis.fetch;
  const embed = 'https://uqload.vc/embed-dynamic-cdn.html';
  try {
    for (const [media, expected] of [
      ['https://edge-77.asset-example.net/path/master.m3u8?token=opaque', true],
      ['http://edge-77.asset-example.net/path/master.m3u8', false],
      ['https://127.0.0.1/path/master.m3u8', false],
      ['https://user@edge-77.asset-example.net/path/master.m3u8', false],
      ['https://edge-77.asset-example.net:9443/path/master.m3u8', false],
    ]) {
      globalThis.fetch = async () => new Response(`<script>file="${media}"</script>`);
      const resolved = await hosts.resolveHost(embed);
      assert.equal(!!resolved, expected, media);
      if (resolved) {
        assert.equal(resolved.url, media);
        assert.equal(resolved.type, 'hls');
      }
    }
  } finally { globalThis.fetch = originalFetch; }
});

test('Private relay authenticates resolve and only proxies signed, target-scoped HLS tickets', async () => {
  const originalFetch = globalThis.fetch;
  const secret = 'unit-test-shared-secret-with-more-than-32-bytes';
  const origin = 'https://relay.example.com';
  const embed = 'https://uqload.vc/embed-22hj3yn68pjn.html';
  const master = 'https://fresh-edge.asset-example.net/hls/master.m3u8?token=live';
  const segment = 'https://chunk-cdn.asset-example.org/hls/segment-01.ts?token=segment';
  const relayHop1 = 'https://relay-cdn-1.asset-example.com/hls/segment-01.ts?token=hop1';
  const relayHop2 = 'https://relay-cdn-2.edge-example.net/hls/segment-01.ts?token=hop2';
  const relayHop3 = 'https://relay-cdn-3.edge-example.org/hls/segment-01.ts?token=hop3';
  const upstream = [];
  try {
    globalThis.fetch = async (input, options = {}) => {
      const url = String(input);
      upstream.push({ url, headers: options.headers, redirect: options.redirect });
      if (url === embed) return new Response(`<script>file="${master}"</script>`);
      if (url === master) return new Response(`#EXTM3U\n#EXTINF:6,\n${segment}\n#EXT-X-ENDLIST\n`, {
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      });
      if (url === segment) return new Response(null, { status: 302, headers: { location: relayHop1 } });
      if (url === relayHop1) return new Response(null, { status: 307, headers: { location: relayHop2 } });
      if (url === relayHop2) return new Response(null, { status: 302, headers: { location: relayHop3 } });
      if (url === relayHop3) return new Response(new Uint8Array([1, 2, 3, 4]), { status: 206, headers: {
        'content-type': 'video/mp2t', 'content-range': 'bytes 0-3/100', 'accept-ranges': 'bytes',
      } });
      throw new Error('unexpected relay upstream ' + new URL(url).hostname);
    };

    const encodedEmbed = Buffer.from(embed).toString('base64url');
    const denied = await relayHandler.handleRelayRequest(
      new Request(`${origin}/relay/v1/resolve?u=${encodedEmbed}`), secret,
    );
    assert.equal(denied.status, 401);
    assert.equal(upstream.length, 0, 'Unauthenticated /resolve must not trigger source fetches');

    const resolved = await relayHandler.handleRelayRequest(new Request(
      `${origin}/relay/v1/resolve?u=${encodedEmbed}`, { headers: { Authorization: 'Bearer ' + secret } },
    ), secret);
    assert.equal(resolved.status, 200);
    const resolution = await resolved.json();
    assert.equal(resolution.url, master);
    assert.equal(resolution.type, 'hls');
    assert.ok(!resolution.url.includes('/taunt/promo/'));

    const embedTicket = await relayHandler.issueTicket({ kind: 'relay-embed', embed }, secret);
    const wrongOrigin = await relayHandler.handleRelayRequest(
      new Request(`${origin}/relay/v1/embed?t=${encodeURIComponent(embedTicket)}`), secret, 'https://another-relay.example.net',
    );
    assert.equal(wrongOrigin.status, 421, 'Configured canonical relay origin prevents Host-header ticket rewriting');
    const playlistResponse = await relayHandler.handleRelayRequest(
      new Request(`${origin}/relay/v1/embed?t=${encodeURIComponent(embedTicket)}`), secret, origin,
    );
    assert.equal(playlistResponse.status, 200);
    assert.match(playlistResponse.headers.get('content-type') || '', /mpegurl/i);
    const playlist = await playlistResponse.text();
    const mediaUrl = playlist.split(/\r?\n/).find(line => line.startsWith(`${origin}/relay/v1/media?t=`));
    assert.ok(mediaUrl, 'Playlist segments are rewritten to signed Relay media tickets');
    const mediaTicket = new URL(mediaUrl).searchParams.get('t');
    assert.ok(mediaTicket);
    assert.ok(!mediaTicket.includes(secret), 'The shared HMAC secret is never included in tickets');

    const beforeInvalid = upstream.length;
    const invalid = await relayHandler.handleRelayRequest(
      new Request(`${origin}/relay/v1/media?t=${encodeURIComponent(mediaTicket + 'tampered')}`), secret,
    );
    assert.equal(invalid.status, 403);
    assert.equal(upstream.length, beforeInvalid, 'Forged tickets must not fetch a target');

    const mediaResponse = await relayHandler.handleRelayRequest(new Request(mediaUrl, {
      headers: { Range: 'bytes=0-3' },
    }), secret);
    assert.equal(mediaResponse.status, 206);
    assert.equal(mediaResponse.headers.get('content-range'), 'bytes 0-3/100');
    assert.deepEqual(Array.from(new Uint8Array(await mediaResponse.arrayBuffer())), [1, 2, 3, 4]);
    const mediaRequest = upstream.find(item => item.url === segment);
    assert.equal(mediaRequest.headers.get('range'), 'bytes=0-3');
    assert.equal(mediaRequest.headers.get('referer'), 'https://uqload.vc/');
    assert.equal(mediaRequest.redirect, 'manual');
    assert.deepEqual(upstream.filter(item => [segment, relayHop1, relayHop2, relayHop3].includes(item.url)).map(item => item.url),
      [segment, relayHop1, relayHop2, relayHop3], 'Signed Relay media tickets follow every safe public CDN redirect hop');

    const openProxy = await relayHandler.handleRelayRequest(
      new Request(`${origin}/relay/v1/media?u=${encodedEmbed}`), secret,
    );
    assert.equal(openProxy.status, 403, 'No raw-URL or unauthenticated proxy form is exposed');
  } finally { globalThis.fetch = originalFetch; }
});

test('Private Relay handles Lulustream HLS and follows safe CDN redirects for playlist and segment', async () => {
  const originalFetch = globalThis.fetch;
  const secret = 'lulustream-relay-test-secret-with-more-than-32-bytes';
  const origin = 'https://relay.example.com';
  const embed = 'https://lulustream.com/e/qzo743fgg29c';
  const player = 'https://luplaylu.com/e/qzo743fgg29c';
  const master = 'https://ab12.tnmr.org/hls/master.m3u8?sig=fixture';
  const finalMaster = 'https://master-edge.rotated.example.net/hls/final.m3u8?sig=rotated';
  const segment = 'https://ab12.tnmr.org/hls/segment-00001.ts?sig=fixture';
  const redirectedSegment = 'https://segment-edge.rotated.example.org/hls/segment-00001.ts?sig=rotated';
  const upstream = [];
  try {
    assert.equal(relayHandler.isLulustreamEmbed(embed), true);
    assert.equal(relayHandler.isRelayEmbed(embed), true);
    assert.equal(relayHandler.isRelayEmbed('https://lulustream.com.attacker.example/e/1'), false);
    globalThis.fetch = async (input, options = {}) => {
      const url = String(input);
      upstream.push({ url, headers: options.headers, redirect: options.redirect });
      if (url === player) return new Response(`<script>file="${master}"</script>`);
      if (url === master) return new Response(null, { status: 302, headers: { location: finalMaster } });
      if (url === finalMaster) return new Response(
        `#EXTM3U
#EXTINF:6.0,
${segment}
#EXT-X-ENDLIST
`,
        { headers: { 'content-type': 'application/vnd.apple.mpegurl' } },
      );
      if (url === segment) return new Response(null, { status: 307, headers: { location: redirectedSegment } });
      if (url === redirectedSegment) return new Response(new Uint8Array([1, 2, 3, 4]), { status: 206, headers: {
        'content-type': 'video/mp2t', 'content-range': 'bytes 0-3/100', 'accept-ranges': 'bytes',
      } });
      throw new Error('unexpected Lulustream relay upstream ' + new URL(url).hostname);
    };

    const ticket = await relayHandler.issueTicket({ kind: 'relay-embed', embed }, secret);
    const response = await relayHandler.handleRelayRequest(
      new Request(`${origin}/relay/v1/embed?t=${encodeURIComponent(ticket)}`), secret, origin,
    );
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /mpegurl/i);
    const playlist = await response.text();
    const mediaUrl = playlist.split(/\r?\n/).find(line => line.startsWith(`${origin}/relay/v1/media?t=`));
    assert.ok(mediaUrl, 'Lulustream HLS segments are rewritten to signed Relay routes');

    const media = await relayHandler.handleRelayRequest(new Request(mediaUrl, {
      headers: { Range: 'bytes=0-3' },
    }), secret, origin);
    assert.equal(media.status, 206);
    assert.equal(media.headers.get('content-range'), 'bytes 0-3/100');
    assert.deepEqual(Array.from(new Uint8Array(await media.arrayBuffer())), [1, 2, 3, 4]);
    assert.deepEqual(upstream.map(row => row.url), [player, master, finalMaster, segment, redirectedSegment]);
    for (const row of upstream) {
      assert.equal(row.headers.get('referer'), 'https://lulustream.com/');
      assert.equal(row.headers.get('origin'), 'https://lulustream.com');
      assert.equal(row.redirect, 'manual');
    }
  } finally { globalThis.fetch = originalFetch; }
});

test('Uqload prefers its full HLS source when the embed also contains a promo URL', async () => {
  const originalFetch = globalThis.fetch;
  const embed = 'https://uqload.vc/embed-22hj3yn68pjn.html';
  const promo = 'https://strm1.uqload.vc/taunt/promo/master.m3u8';
  const episode = 'https://strm2.uqload.vc/hls2/file/master.m3u8?token=fixture';
  let request;
  try {
    globalThis.fetch = async (input, options) => {
      request = { url: String(input), headers: options.headers };
      return new Response(`<script>ad="${promo}";sources=[{file:"${episode}"}]</script>`);
    };
    const resolved = await hosts.resolveHost(embed);
    assert.equal(resolved.url, episode, 'The promo must not shadow a full episode candidate');
    assert.equal(resolved.type, 'hls');
    assert.equal(resolved.referer, 'https://uqload.vc/');
    assert.equal(request.url, embed);
    assert.equal(request.headers.get('referer'), 'https://uqload.vc/');
  } finally { globalThis.fetch = originalFetch; }
});
test('Embed-page resolution accepts allowlisted redirects and blocks redirects to arbitrary hosts', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const initial = 'https://mixdrop.co/e/sample';
  const final = 'https://cdn.stardima.com/player';
  try {
    globalThis.fetch = async (input, options) => {
      const url = String(input);
      calls.push({ url, redirect: options.redirect, headers: options.headers });
      if (url === initial) return new Response(null, { status: 302, headers: { location: final } });
      if (url === final) return new Response('<script>file="https://cdn.stardima.com/video.mp4"</script>');
      throw new Error('Unexpected fetch ' + url);
    };
    const resolved = await hosts.resolveHost(initial);
    assert.equal(resolved.url, 'https://cdn.stardima.com/video.mp4');
    assert.deepEqual(calls.map(call => call.url), [initial, final]);
    assert.ok(calls.every(call => call.redirect === 'manual'));
    assert.ok(calls.every(call => call.headers.get('referer') === 'https://mixdrop.co/'));
    assert.ok(calls.every(call => call.headers.get('origin') === 'https://mixdrop.co'));

    calls.length = 0;
    globalThis.fetch = async (input, options) => {
      calls.push({ url: String(input), redirect: options.redirect });
      return new Response(null, { status: 302, headers: { location: 'https://attacker.example/collect' } });
    };
    assert.equal(await hosts.resolveHost(initial), null);
    assert.equal(calls.length, 1, 'The disallowed destination is rejected before any fetch');
    assert.equal(calls[0].redirect, 'manual');
  } finally { globalThis.fetch = originalFetch; }
});

test('Catalog snapshot scanner accepts a complete census and rejects partial or changing pagination', async () => {
  const pages = [
    { pagination: { last_page: 3, total: 3 }, videos: [{ url: '/tvshow/one', title: 'أبطال', poster_url: '/one.jpg' }] },
    { pagination: { last_page: 3, total: 3 }, videos: [{ url: '/tvshow/two', title: 'Ben 10', poster_url: '/two.jpg' }] },
    { pagination: { last_page: 3, total: 3 }, videos: [{ url: '/movie/three', title: 'توم وجيري', poster_url: '/three.jpg' }] },
  ];
  const fetchPages = async input => {
    const page = Number(new URL(String(input)).searchParams.get('page'));
    return pages[page - 1];
  };
  const complete = await catalogBuilder.build('mosalsalat', 'series', {
    base: 'https://catalog.example', getJsonImpl: fetchPages, concurrency: 2,
    attempts: 1, retryDelay: 0, pageDelay: 0, onProgress() {},
  });
  assert.equal(complete.count, 3);
  assert.deepEqual(complete.items.map(row => row[0]).sort(), ['one', 'three', 'two']);

  const missingPage = async input => {
    const page = Number(new URL(String(input)).searchParams.get('page'));
    if (page === 2) throw new Error('HTTP 503');
    return pages[page - 1];
  };
  await assert.rejects(catalogBuilder.build('mosalsalat', 'series', {
    base: 'https://catalog.example', getJsonImpl: missingPage, concurrency: 1,
    attempts: 2, retryDelay: 0, pageDelay: 0,
  }), /page 2 failed after 2 attempt/);

  const changingPage = async input => {
    const page = Number(new URL(String(input)).searchParams.get('page'));
    if (page === 1) return { pagination: { last_page: 2, total: 2 }, videos: pages[0].videos };
    return { pagination: { last_page: 3, total: 3 }, videos: pages[1].videos };
  };
  await assert.rejects(catalogBuilder.build('mosalsalat', 'series', {
    base: 'https://catalog.example', getJsonImpl: changingPage, concurrency: 1,
    attempts: 1, retryDelay: 0, pageDelay: 0,
  }), /pagination changed/);

  const shortPageWithoutTotals = async input => {
    const page = Number(new URL(String(input)).searchParams.get('page'));
    if (page === 1) return { pagination: { last_page: 2 }, videos: pages[0].videos };
    return { pagination: { last_page: 2 }, videos: [] };
  };
  await assert.rejects(catalogBuilder.build('mosalsalat', 'series', {
    base: 'https://catalog.example', getJsonImpl: shortPageWithoutTotals, concurrency: 1,
    attempts: 1, retryDelay: 0, pageDelay: 0,
  }), /invalid last-page size/);
});

test('Catalog builder normalizes Inertia and HTML listings with unknown total and variable page sizes', async () => {
  assert.equal(typeof stardima.listingRows, 'function');
  assert.equal(typeof stardima.listingLastPage, 'function');
  assert.equal(catalogBuilder.DEFAULT_CONCURRENCY, 2);
  assert.ok(catalogBuilder.DEFAULT_PAGE_DELAY >= 300);

  // Inertia shape as getJson returns it: props spread at the top level, the
  // paginator nested under props.videos, no total. Page sizes vary (2, 1, 1)
  // and the last page is short; both must be accepted.
  const inertiaRow = slug => ({ slug, title: 'عمل ' + slug, poster_url: '/' + slug + '.jpg', year: 2001 });
  const inertiaPages = {
    1: ['one', 'two'], 2: ['three'], 3: ['four'],
  };
  const getInertia = async input => {
    const page = Number(new URL(String(input)).searchParams.get('page'));
    const props = { videos: { data: inertiaPages[page].map(inertiaRow), last_page: 3, current_page: page } };
    return { ...props, __inertia: { props, version: 'fixture' } };
  };
  const fromInertia = await catalogBuilder.build('mosalsalat', 'series', {
    base: 'https://catalog.example', getJsonImpl: getInertia, concurrency: 2,
    attempts: 1, retryDelay: 0, pageDelay: 0, onProgress() {},
  });
  assert.equal(fromInertia.last_page, 3);
  assert.equal(fromInertia.count, 4);
  assert.deepEqual(fromInertia.items.map(row => row[0]).sort(), ['four', 'one', 'three', 'two']);

  const normalized = catalogBuilder.normalizeListing(await getInertia('https://catalog.example/mosalsalat?page=2'), 2);
  assert.deepEqual(normalized.pagination, { last_page: 3, total: null, current_page: 2 });
  assert.deepEqual(normalized.videos.map(row => row.url), ['/tvshow/three']);

  // HTML fallback shape: no Inertia props, cards scraped from markup and
  // last_page read from pagination links.
  const card = slug => `<a href="/tvshow/${slug}"><h3>عمل ${slug}</h3></a>`;
  const getHtmlListing = async input => {
    const page = Number(new URL(String(input)).searchParams.get('page'));
    const cards = page === 1 ? card('alpha') + card('beta') : card('gamma');
    return { __html: `<html><body>${cards}<a href="/mosalsalat?page=2">2</a></body></html>` };
  };
  const fromHtml = await catalogBuilder.build('mosalsalat', 'series', {
    base: 'https://catalog.example', getJsonImpl: getHtmlListing, concurrency: 1,
    attempts: 1, retryDelay: 0, pageDelay: 0, onProgress() {},
  });
  assert.equal(fromHtml.last_page, 2);
  assert.deepEqual(fromHtml.items.map(row => row[0]).sort(), ['alpha', 'beta', 'gamma']);

  // An empty non-last page is still fatal even with variable page sizes.
  const emptyMiddle = async input => {
    const page = Number(new URL(String(input)).searchParams.get('page'));
    const rows = page === 2 ? [] : [inertiaRow('p' + page)];
    const props = { videos: { data: rows, last_page: 3, current_page: page } };
    return { ...props, __inertia: { props } };
  };
  await assert.rejects(catalogBuilder.build('mosalsalat', 'series', {
    base: 'https://catalog.example', getJsonImpl: emptyMiddle, concurrency: 1,
    attempts: 1, retryDelay: 0, pageDelay: 0,
  }), /empty page in multi-page listing/);
});

test('Strict paginated scans reject missing pages, changing totals, and boundary churn', async () => {
  const fixture = {
    1: { pagination: { last_page: 2, total: 3, current_page: 1 }, videos: [{ url: '/tvshow/one' }, { url: '/tvshow/two' }] },
    2: { pagination: { last_page: 2, total: 3, current_page: 2 }, videos: [{ url: '/tvshow/three' }] },
  };
  const complete = await paginatedScan.scanListing({
    label: 'fixture', fetchPage: async page => fixture[page], keyOf: row => row.url.split('/').pop(),
    concurrency: 1, attempts: 1, retryDelay: 0,
  });
  assert.equal(complete.rowCount, 3);
  assert.deepEqual(complete.rows.map(row => row.url), ['/tvshow/one', '/tvshow/two', '/tvshow/three']);

  await assert.rejects(paginatedScan.scanListing({
    label: 'changed-total',
    fetchPage: async page => page === 1 ? fixture[1] : {
      pagination: { last_page: 2, total: 4, current_page: 2 }, videos: fixture[2].videos,
    },
    keyOf: row => row.url.split('/').pop(), concurrency: 1, attempts: 1, retryDelay: 0,
  }), /total changed/);

  let firstCalls = 0;
  await assert.rejects(paginatedScan.scanListing({
    label: 'changed-boundary',
    fetchPage: async page => {
      if (page === 1 && ++firstCalls > 1) return {
        pagination: fixture[1].pagination, videos: [{ url: '/tvshow/replaced' }, { url: '/tvshow/two' }],
      };
      return fixture[page];
    },
    keyOf: row => row.url.split('/').pop(), concurrency: 1, attempts: 1, retryDelay: 0,
  }), /boundary rows changed/);
});

test('Genre refresh writes only a complete category census and preserves the old file on failure', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stardima-genres-test-'));
  const output = path.join(dir, 'genres.json');
  const html = '<label for="category-all"><span>كل التصنيفات</span>الكل</label>'
    + '<label for="category-action"><span>تصنيف</span>أكشن</label>';
  const getHtmlImpl = async () => html;
  const getJsonImpl = async input => {
    const url = new URL(String(input));
    const page = Number(url.searchParams.get('page'));
    const section = url.pathname.split('/').pop();
    const category = url.searchParams.get('category');
    if (category !== 'action') throw new Error('unexpected category');
    if (section === 'mosalsalat') {
      return page === 1
        ? { pagination: { last_page: 2, total: 2, current_page: 1 }, videos: [{ url: '/tvshow/one' }] }
        : { pagination: { last_page: 2, total: 2, current_page: 2 }, videos: [{ url: '/tvshow/two' }] };
    }
    return { pagination: { last_page: 1, total: 1, current_page: 1 }, videos: [{ url: '/movie/three' }] };
  };
  try {
    const { snapshot } = await genreBuilder.refreshGenres({
      base: 'https://catalog.example', output, getHtmlImpl, getJsonImpl,
      groupConcurrency: 2, pageConcurrency: 1, attempts: 1, retryDelay: 0, onProgress() {},
    });
    assert.deepEqual(snapshot.labels, [['action', 'أكشن']]);
    assert.equal(snapshot.counts.action, 3);
    assert.equal(snapshot.items.one, '0');
    assert.equal(snapshot.items.three, '0');
    assert.equal(JSON.parse(fs.readFileSync(output, 'utf8')).counts.action, 3);

    fs.writeFileSync(output, 'preserve-this-snapshot');
    await assert.rejects(genreBuilder.refreshGenres({
      base: 'https://catalog.example', output, getHtmlImpl,
      getJsonImpl: async input => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/mosalsalat') && url.searchParams.get('page') === '2') throw new Error('incomplete page');
        return getJsonImpl(input);
      },
      groupConcurrency: 2, pageConcurrency: 1, attempts: 1, retryDelay: 0, onProgress() {},
    }), /failed after 1 attempt/);
    assert.equal(fs.readFileSync(output, 'utf8'), 'preserve-this-snapshot');

    let htmlCalls = 0;
    await assert.rejects(genreBuilder.refreshGenres({
      base: 'https://catalog.example', output,
      getHtmlImpl: async () => (++htmlCalls === 1 ? html : html.replace('أكشن', 'أكشن محدث')),
      getJsonImpl, htmlAttempts: 1,
      groupConcurrency: 2, pageConcurrency: 1, attempts: 1, retryDelay: 0, onProgress() {},
    }), /category labels changed/);
    assert.equal(fs.readFileSync(output, 'utf8'), 'preserve-this-snapshot');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Family refresh requires complete language and episode scans before replacing the snapshot', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stardima-families-test-'));
  const output = path.join(dir, 'families.json');
  const langOutput = path.join(dir, 'lang-map.json');
  const catalogData = {
    series: { items: [
      ['one', 'مسلسل الاختبار', '', '2000'],
      ['two', 'مسلسل الاختبار', '', '2000'],
      ['other', 'عمل منفرد', '', '2001'],
    ] },
    movies: { items: [['film', 'فيلم مستقل', '', '2000']] },
  };
  const titlesData = { one: { d: 'وصف المسلسل' }, two: { d: 'وصف مختلف' } };
  const languageRows = {
    'mosalsalat:dub': [{ url: '/tvshow/one' }],
    'mosalsalat:sub': [{ url: '/tvshow/two' }],
    'aflam:dub': [{ url: '/movie/film' }],
    'aflam:sub': [],
  };
  const getJsonImpl = async input => {
    const url = new URL(String(input));
    const section = url.pathname.split('/').pop();
    const language = url.searchParams.get('language');
    const videos = languageRows[`${section}:${language}`];
    if (!videos) throw new Error('unexpected filter');
    return { pagination: { last_page: 1, total: videos.length, current_page: 1 }, videos };
  };
  const getSeriesMetaImpl = async slug => ({
    type: 'series', videos: [{ season: 1, episode: 1, episodeId: slug === 'one' ? '101' : '201' }],
  });
  const options = {
    output, langOutput, titlesData, catalogData, getJsonImpl, getSeriesMetaImpl,
    filterConcurrency: 2, pageConcurrency: 1, attempts: 1, metaAttempts: 1,
    retryDelay: 0, onProgress() {},
  };
  try {
    fs.writeFileSync(output, 'old-family-snapshot');
    const { snapshot } = await familyBuilder.refreshFamilies(options);
    assert.equal(snapshot.families.one.members.length, 2);
    assert.deepEqual(JSON.parse(fs.readFileSync(langOutput, 'utf8')), snapshot.lang);
    assert.deepEqual(snapshot.epMap.one['1:1'], [['one', '101'], ['two', '201']]);
    assert.equal(snapshot.lang.one, 'dub');
    assert.equal(snapshot.lang.two, 'sub');
    assert.equal(JSON.parse(fs.readFileSync(output, 'utf8')).families.one.members.length, 2);

    fs.writeFileSync(output, 'preserve-this-snapshot');
    fs.writeFileSync(langOutput, 'preserve-this-language-map');
    await assert.rejects(familyBuilder.refreshFamilies({
      ...options,
      getSeriesMetaImpl: async () => { throw new Error('metadata unavailable'); },
    }), /series metadata .* failed after 1 attempt/);
    assert.equal(fs.readFileSync(output, 'utf8'), 'preserve-this-snapshot');
    assert.equal(fs.readFileSync(langOutput, 'utf8'), 'preserve-this-language-map');

    await assert.rejects(familyBuilder.refreshFamilies({
      ...options,
      getJsonImpl: async input => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/mosalsalat') && url.searchParams.get('language') === 'sub') throw new Error('incomplete filter');
        return getJsonImpl(input);
      },
    }), /failed after 1 attempt/);
    assert.equal(fs.readFileSync(output, 'utf8'), 'preserve-this-snapshot');

    await assert.rejects(familyBuilder.refreshFamilies({
      ...options,
      getSeriesMetaImpl: async () => ({ type: 'series', videos: [
        { season: 1, episode: 1, episodeId: '101' }, { season: 1, episode: 2, episodeId: '101' },
      ] }),
    }), /reuses episode ID 101/);
    assert.equal(fs.readFileSync(output, 'utf8'), 'preserve-this-snapshot');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Strict series metadata rejects a failed season request while normal metadata remains tolerant', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async input => {
    const url = String(input);
    if (url.includes('/tvshow/strict-show/play/123')) {
      return new Response('<div data-season-id="9" data-season-number="1"></div>', { headers: { 'content-type': 'text/html' } });
    }
    if (url.includes('/tvshow/strict-show')) {
      return new Response('<meta property="og:title" content="Strict Show"><a href="/tvshow/strict-show/play/123">play</a>', {
        headers: { 'content-type': 'text/html' },
      });
    }
    if (url.includes('/series/season/9')) return new Response('temporarily unavailable', { status: 503 });
    if (url.includes('stardima-proxy')) return new Response('temporarily unavailable', { status: 503 });
    throw new Error('Unexpected mocked URL');
  };
  try {
    const tolerant = await stardima.getSeriesMeta('strict-show');
    assert.deepEqual(tolerant.videos, []);
    await assert.rejects(stardima.getSeriesMeta('strict-show', { strict: true }), /503/);
  } finally { globalThis.fetch = originalFetch; }
});

test('Inferred season order stays display-only while explicit Arabic season digits remain usable', async () => {
  const originalFetch = globalThis.fetch;
  let seasonLabel = 'موسم غير مرقم';
  globalThis.fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname === '/tvshow/season-check') {
      return new Response('<meta property="og:title" content="Season check"><a href="/tvshow/season-check/play/123">play</a>', {
        headers: { 'content-type': 'text/html' },
      });
    }
    if (url.pathname === '/tvshow/season-check/play/123') {
      return new Response(`<div data-season-id="9" data-season-number="${seasonLabel}"></div>`, {
        headers: { 'content-type': 'text/html' },
      });
    }
    if (url.pathname === '/series/season/9') {
      return new Response(JSON.stringify({ episodes: [{ id: '456', title: 'الحلقة الأولى', episode_number: 1 }] }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error('Unexpected mocked URL ' + url.pathname);
  };
  try {
    const inferred = await stardima.getSeriesMeta('season-check');
    assert.equal(inferred.videos[0].season, 1, 'Keep the old listing-order number for display compatibility');
    assert.equal(inferred.videos[0].seasonExplicit, false, 'Do not treat inferred listing order as source evidence');

    seasonLabel = 'الموسم ٢';
    const explicit = await stardima.getSeriesMeta('season-check');
    assert.equal(explicit.videos[0].season, 2);
    assert.equal(explicit.videos[0].seasonExplicit, true, 'Normalize explicit Arabic-Indic digits before linking');
  } finally { globalThis.fetch = originalFetch; }
});

test('Arabic Collation Sorting (byTitleAr - Arabic before English/Numbers)', () => {
  const titles = ['CatDog', 'سبيستون', '101 مئة مرقش', 'أبطال', 'بائع الحليب', 'Ben 10', 'توم وجيري'];
  titles.sort(stardima.byTitleAr);
  assert.deepEqual(titles, ['أبطال', 'بائع الحليب', 'توم وجيري', 'سبيستون', '101 مئة مرقش', 'Ben 10', 'CatDog']);
});

test('Unwrap Embed URL (unwrapEmbed)', () => {
  const wrapped = 'https://strema.top/embed2/?id=https%3A%2F%2Fuqload.vc%2Fembed-6z9p5k.html';
  const unwrapped = hosts.unwrapEmbed(wrapped);
  assert.equal(unwrapped, 'https://uqload.vc/embed-6z9p5k.html');

  const direct = 'https://mixdrop.co/e/abcdef';
  assert.equal(hosts.unwrapEmbed(direct), direct);
});

test('Dean Edwards Unpacker (unpackAll without eval)', () => {
  // A standard p.a.c.k.e.r encoded snippet
  const packed = "eval(function(p,a,c,k,e,d){e=function(c){return c};if(!''.replace(/^/,String)){while(c--){d[c]=k[c]||c}k=[function(e){return d[e]}];e=function(){return'\\\\w+'};c=1};while(c--){if(k[c]){p=p.replace(new RegExp('\\\\b'+e(c)+'\\\\b','g'),k[c])}}return p}('0 1=\"2://3.4/5.6\";',7,7,'var|video_url|https|cdn|example|stream|m3u8'.split('|'),0,{}))";
  const unpacked = unpacker.unpackAll(packed);
  assert.match(unpacked, /var video_url="https:\/\/cdn\.example\/stream\.m3u8";/);

  const candidates = hosts.extractCandidates(unpacked);
  assert.equal(candidates.m3u8.length, 1);
  assert.equal(candidates.m3u8[0], 'https://cdn.example/stream.m3u8');
});

test('Worker Bundle Integration Check', async () => {
  const mod = await import('file://' + path.join(__dirname, '../worker-addon.js'));
  const worker = mod.default || mod;
  assert.equal(typeof worker.fetch, 'function');

  // The disabled JCartoon series retain only artwork hints in the deployed bundle.
  const bundleText = fs.readFileSync(path.join(__dirname, '../worker-addon.js'), 'utf8');
  const jcSeriesSample = require('../src/jcartoon.json').series.find(x => x.episodes && x.episodes.length);
  assert.ok(jcSeriesSample && bundleText.includes(jcSeriesSample.title));
  assert.ok(bundleText.includes(jcSeriesSample.poster), 'Keep the poster hints used by Dima cards');
  assert.ok(!bundleText.includes(jcSeriesSample.episodes[0][0]), 'Do not embed inactive JCartoon episode IDs');

  // Test local /health endpoint
  const req = new Request('http://localhost:7000/health');
  const res = await worker.fetch(req, {}, { waitUntil: () => {} });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.version, pkg.version);
  assert.equal(typeof data.index.series, 'number');
  assert.ok(data.index.series > 1000);

  // Test /manifest.json catalogs and order
  const manifestReq = new Request('http://localhost:7000/manifest.json');
  const manifestRes = await worker.fetch(manifestReq, {}, { waitUntil: () => {} });
  assert.equal(manifestRes.status, 200);
  const manifest = await manifestRes.json();
  assert.equal(manifest.version, pkg.version);
  assert.match(manifest.logo, /logo\.png$/);
  assert.match(manifest.background, /background\.svg/);
  const catalogIds = manifest.catalogs.map(c => c.id);
  assert.ok(catalogIds.includes('dimatoon'));
  assert.ok(catalogIds.includes('stardima-new'));
  assert.ok(catalogIds.includes('stardima-spacetoon'));
  assert.ok(catalogIds.includes('stardima-classic'));
  const dimaCatalogIndex = catalogIds.indexOf('dimatoon');
  assert.equal(dimaCatalogIndex, catalogIds.length - 1, 'Dima is appended after the Stardima catalogs as an extra source');
  assert.match(manifest.catalogs[dimaCatalogIndex].name, /ديما تون.*مصدر إضافي/);
  assert.ok(catalogIds.indexOf('stardima') < dimaCatalogIndex, 'Stardima catalog appears before the Dima extra shelf');
  assert.match(manifest.description, /كتالوج ستارديما أساسي/);

  // Test /logo.svg endpoint
  const logoReq = new Request('http://localhost:7000/logo.svg');
  const logoRes = await worker.fetch(logoReq, {}, { waitUntil: () => {} });
  assert.equal(logoRes.status, 200);
  assert.equal(logoRes.headers.get('content-type'), 'image/svg+xml');
  const logoText = await logoRes.text();
  assert.match(logoText, /<svg/);

  // The active manifest serves the selected add-on artwork as a real PNG.
  const logoPngRes = await worker.fetch(new Request('http://localhost:7000/logo.png'), {}, { waitUntil: () => {} });
  assert.equal(logoPngRes.status, 200);
  assert.equal(logoPngRes.headers.get('content-type'), 'image/png');
  assert.equal(logoPngRes.headers.get('access-control-allow-origin'), '*');
  const servedLogo = Buffer.from(await logoPngRes.arrayBuffer());
  const sourceLogo = fs.readFileSync(path.join(__dirname, '../assets/addon-logo.png'));
  assert.deepEqual(servedLogo, sourceLogo, 'Worker logo bytes must match the checked-in PNG asset');
  assert.deepEqual([...servedLogo.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], 'Logo route must return a PNG signature');

  // Test /catalog/series/stardima-spacetoon.json
  const stReq = new Request('http://localhost:7000/catalog/series/stardima-spacetoon.json');
  const stRes = await worker.fetch(stReq, {}, { waitUntil: () => {} });
  assert.equal(stRes.status, 200);
  const stData = await stRes.json();
  assert.ok(Array.isArray(stData.metas) && stData.metas.length > 50);

  // Test /catalog/series/stardima-classic.json
  const clReq = new Request('http://localhost:7000/catalog/series/stardima-classic.json');
  const clRes = await worker.fetch(clReq, {}, { waitUntil: () => {} });
  assert.equal(clRes.status, 200);
  const clData = await clRes.json();
  assert.ok(Array.isArray(clData.metas) && clData.metas.length > 50);

  // Test /proxy domain allowlist security (block disallowed external hosts & bypass attempts)
  const bypassHosts = [
    'https://evil-hacker.com/malware.exe',
    'https://attackerstream.example/stream.m3u8',
    'https://mixdrop.evil.com/video.mp4',
    'https://evilmp4.org/file.mp4',
    'https://fake-stardima.com/exploit.js',
    'https://stardima.com.attacker.com/leak',
  ];

  for (const evilUrl of bypassHosts) {
    const forbiddenReq = new Request('http://localhost:7000/proxy?u=' + Buffer.from(evilUrl).toString('base64url'));
    const forbiddenRes = await worker.fetch(forbiddenReq, {}, { waitUntil: () => {} });
    assert.equal(forbiddenRes.status, 403, `Should block ${evilUrl} on /proxy`);

    const embedReq = new Request('http://localhost:7000/proxy/embed?u=' + Buffer.from(evilUrl).toString('base64url'));
    const embedRes = await worker.fetch(embedReq, {}, { waitUntil: () => {} });
    assert.equal(embedRes.status, 403, `Should block ${evilUrl} on /proxy/embed`);

    const resolveReq = new Request('http://localhost:7000/resolve/' + encodeURIComponent(evilUrl));
    const resolveRes = await worker.fetch(resolveReq, {}, { waitUntil: () => {} });
    assert.equal(resolveRes.status, 403, `Should block ${evilUrl} on /resolve`);
  }

  // Test IMDb mapping integrity (e.g. إيروكا, هزيم الرعد, strict 1-to-1 bijection)
  const idsData = require('../src/ids.json');
  assert.equal(idsData.map['69185154e10c1'], 'tt0302119', 'إيروكا must map to Idol Densetsu Eriko (tt0302119)');
  assert.equal(idsData.map['6956bfc17f121'], 'tt0346280', 'هزيم الرعد must map to Thunder Jet (tt0346280)');
  assert.equal(idsData.map['69e7e59bc7fc7'], 'tt0289036', 'يوميات أندي must map to What\'s with Andy? (tt0289036)');
  assert.equal(idsData.map['68cbf047bd967'], 'tt8975220', 'سوبر سونيك سبنر must map to Super Yo-Yo (tt8975220)');

  // Ensure strict 1-to-1 mapping (no two works share the same IMDb ID)
  const imdbCount = {};
  for (const [slug, imdb] of Object.entries(idsData.map)) {
    imdbCount[imdb] = (imdbCount[imdb] || 0) + 1;
    assert.equal(imdbCount[imdb], 1, `Duplicate IMDb mapping detected for ${imdb} (slug: ${slug})`);
  }
});

test('HLS proxy preserves adaptive quality variants unless highest quality is requested', async () => {
  const mod = await import('file://' + path.join(__dirname, '../worker-addon.js') + '?hls-adaptive-test');
  const worker = mod.default || mod;
  const target = 'https://stardima-s7.stardima.com.im/test/master.m3u8';
  const playlist = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=700000,RESOLUTION=640x360', 'low/stream.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2200000,RESOLUTION=1280x720', 'mid/stream.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080', 'high/stream.m3u8',
  ].join('\n');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(playlist, { headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
  const get = async quality => {
    const url = new URL('https://addon.example/proxy');
    url.searchParams.set('u', Buffer.from(target).toString('base64url'));
    if (quality) url.searchParams.set('q', quality);
    return worker.fetch(new Request(url), {}, { waitUntil() {} });
  };
  try {
    const adaptive = await get();
    assert.equal(adaptive.status, 200);
    const adaptiveText = await adaptive.text();
    assert.equal((adaptiveText.match(/#EXT-X-STREAM-INF/g) || []).length, 3);
    assert.match(adaptiveText, /RESOLUTION=640x360/);
    assert.match(adaptiveText, /RESOLUTION=1280x720/);
    assert.match(adaptiveText, /RESOLUTION=1920x1080/);

    const best = await get('best');
    const bestText = await best.text();
    assert.equal((bestText.match(/#EXT-X-STREAM-INF/g) || []).length, 1);
    assert.match(bestText, /RESOLUTION=1920x1080/);
    const legacyAuto = await get('auto');
    assert.equal((await legacyAuto.text()).match(/#EXT-X-STREAM-INF/g).length, 3);
  } finally { globalThis.fetch = originalFetch; }
});

test('Deep diagnostics are private and the authorised alert-test path remains usable', async () => {
  const mod = await import('file://' + path.join(__dirname, '../worker-addon.js') + '?diagnostics-auth-test');
  const worker = mod.default || mod;
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error('unexpected unauthorised network call'); };
  try {
    for (const route of ['/health?deep=1', '/alert-test']) {
      const response = await worker.fetch(new Request('https://addon.example' + route), {}, { waitUntil() {} });
      assert.equal(response.status, 404, route);
    }
    assert.equal(calls, 0, 'Unauthorised diagnostic requests must not trigger network work');

    globalThis.fetch = async (input, options = {}) => {
      calls++;
      const url = String(input);
      assert.equal(options.redirect, 'manual', 'GitHub requests must not follow token-bearing redirects');
      assert.equal(new Headers(options.headers).get('authorization'), 'Bearer local-gh-token');
      if (url.includes('/issues?state=open&labels=alert')) return new Response('[]', { status: 200 });
      if (url === 'https://api.github.com/repos/Albrall/stardima-addon/issues') {
        return new Response(JSON.stringify({ number: 17, html_url: 'https://github.com/Albrall/stardima-addon/issues/17' }), { status: 201 });
      }
      throw new Error('Unexpected mocked URL ' + url);
    };
    const authorizedRequest = () => worker.fetch(new Request('https://addon.example/alert-test', {
      headers: { authorization: 'Bearer local-test-token' },
    }), { DIAGNOSTICS_TOKEN: 'local-test-token', ALERT_GH_TOKEN: 'local-gh-token' }, { waitUntil() {} });
    const response = await authorizedRequest();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal((await response.json()).sent, true);
    assert.equal(calls, 2);

    calls = 0;
    globalThis.fetch = async (input, options = {}) => {
      calls++;
      const url = String(input);
      assert.equal(options.redirect, 'manual');
      assert.equal(new Headers(options.headers).get('authorization'), 'Bearer local-gh-token');
      if (url.includes('/issues?state=open&labels=alert')) {
        return new Response(JSON.stringify([{ number: 18, comments_url: 'https://attacker.example/steal-token' }]), { status: 200 });
      }
      if (url === 'https://api.github.com/repos/Albrall/stardima-addon/issues/18/comments') {
        return new Response('{}', { status: 201 });
      }
      throw new Error('Unexpected mocked URL ' + url);
    };
    assert.equal((await (await authorizedRequest()).json()).sent, true);
    assert.equal(calls, 2, 'Comment URL is rebuilt on api.github.com; response comments_url is ignored');

    globalThis.fetch = async () => new Response('{"videos":[]}', { status: 200 });
    const health = await worker.fetch(new Request('https://addon.example/health'), {}, { waitUntil() {} });
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('cache-control'), 'no-store', 'Health responses should not be cached as stale status');
  } finally { globalThis.fetch = originalFetch; }
});

test('Manifest responds from its saved index while upstream requests are stalled', async () => {
  const mod = await import('file://' + path.join(__dirname, '../worker-addon.js') + '?manifest-fast-test');
  const worker = mod.default || mod;
  const originalFetch = globalThis.fetch;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const background = [];
  let upstreamCalls = 0;
  globalThis.fetch = () => { upstreamCalls++; return gate.then(() => new Response('unavailable', { status: 503 })); };
  const route = worker.fetch(new Request('https://addon.example/manifest.json'), {}, { waitUntil: p => background.push(p) });
  let timer;
  try {
    const response = await Promise.race([
      route,
      new Promise(resolve => { timer = setTimeout(() => resolve(null), 250); }),
    ]);
    assert.ok(response, 'Manifest must not wait for the stalled upstream');
    assert.equal(response.status, 200);
    assert.ok(upstreamCalls > 0, 'The self-check may run in the background');
    const manifest = await response.json();
    assert.ok(Array.isArray(manifest.catalogs) && manifest.catalogs.length > 0);
  } finally {
    clearTimeout(timer);
    release();
    await route.catch(() => {});
    await Promise.allSettled(background);
    globalThis.fetch = originalFetch;
  }
});

test('Catalog search stays responsive and keeps local matches when the source stalls', async () => {
  const mod = await import('file://' + path.join(__dirname, '../worker-addon.js') + '?search-budget-test');
  const worker = mod.default || mod;
  const originalFetch = globalThis.fetch;
  let aborted = false;
  globalThis.fetch = (_input, options = {}) => new Promise((resolve, reject) => {
    if (options.signal?.aborted) { aborted = true; reject(new Error('aborted')); return; }
    options.signal?.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); }, { once: true });
  });
  const started = Date.now();
  try {
    const response = await worker.fetch(new Request(
      'https://addon.example/catalog/series/stardima/search=' + encodeURIComponent('المحقق كونان') + '.json',
    ), {}, { waitUntil() {} });
    assert.equal(response.status, 200);
    assert.ok(Date.now() - started < 3000, 'Search must fit Nuvio\'s documented response target');
    assert.equal(aborted, true, 'A stalled upstream search is cancelled after the budget');
    const result = await response.json();
    assert.ok(result.metas.some(meta => meta.name.includes('المحقق كونان')),
      'The embedded index must still answer while the live source is stalled');
  } finally { globalThis.fetch = originalFetch; }
});

test('Nuvio paging follows skip/pageSize and never depends on User-Agent', async () => {
  const mod = await import('file://' + path.join(__dirname, '../worker-addon.js') + '?nuvio-chunk-test');
  const worker = mod.default || mod;
  const originalFetch = globalThis.fetch;
  const background = [];
  globalThis.fetch = async () => new Response('unavailable', { status: 503 });
  const ctx = { waitUntil: p => background.push(p) };
  const nuvioHeaders = { 'user-agent': 'Nuvio/1.0' };
  const get = async (route, headers = nuvioHeaders) => {
    const response = await worker.fetch(new Request('https://addon.example' + route, { headers }), {}, ctx);
    assert.equal(response.status, 200, route);
    assert.equal(response.headers.get('access-control-allow-origin'), '*', `${route} must be CORS-accessible`);
    return (await response.json()).metas;
  };
  try {
    const manifestResponse = await worker.fetch(new Request('https://addon.example/manifest.json', { headers: nuvioHeaders }), {}, ctx);
    assert.equal(manifestResponse.status, 200);
    assert.equal(manifestResponse.headers.get('access-control-allow-origin'), '*', 'Manifest must be CORS-accessible');
    const manifest = await manifestResponse.json();
    const preflight = await worker.fetch(new Request('https://addon.example/manifest.json', { method: 'OPTIONS' }), {}, ctx);
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*', 'Preflight response must allow Nuvio clients');
    assert.ok(manifest.catalogs.every(c => c.pageSize === 100), 'Single-mode catalogs declare the server page size');

    const plainFirst = await get('/catalog/series/stardima.json', {});
    const nuvioFirst = await get('/catalog/series/stardima.json', nuvioHeaders);
    assert.equal(plainFirst.length, 100);
    assert.deepEqual(nuvioFirst.map(x => x.id), plainFirst.map(x => x.id), 'UA must not change page contents');

    const singlePages = [];
    let skip = 0;
    while (true) {
      const route = skip === 0 ? '/catalog/series/stardima.json' : `/catalog/series/stardima/skip=${skip}.json`;
      const rows = await get(route);
      if (!rows.length) break;
      singlePages.push(...rows);
      skip += rows.length; // Nuvio advances by the number actually returned
      assert.ok(skip <= 10000, 'Pagination must terminate');
    }
    const singleIds = singlePages.map(x => x.id);
    assert.equal(new Set(singleIds).size, singleIds.length, 'Single-mode pages do not overlap');
    assert.ok(singleIds.length > 1000, 'Nuvio can page through the whole single-mode catalog');

    const searchPrefix = '/catalog/series/stardima/search=' + encodeURIComponent('المحقق كونان');
    const searchFirst = await get(searchPrefix + '.json');
    const searchNext = await get(searchPrefix + '&skip=' + searchFirst.length + '.json');
    assert.ok(searchFirst.length <= 100);
    assert.deepEqual(searchNext, [], 'Search pagination must return an empty next page, not repeat the first results');
    const daily = await get('/catalog/series/stardima-daily.json');
    assert.equal(daily.length, 20);
    assert.deepEqual(await get('/catalog/series/stardima-daily/skip=20.json'), [],
      'Short daily shelves must stop paginating instead of repeating items');
    assert.deepEqual(await get('/catalog/series/stardima-daily/skip=-1.json'), daily,
      'Negative offsets must clamp to the first page rather than selecting from the end');

    const dimaPages = [];
    let dimaSkip = 0;
    while (true) {
      const route = dimaSkip === 0 ? '/catalog/series/dimatoon.json' : `/catalog/series/dimatoon/skip=${dimaSkip}.json`;
      const rows = await get(route);
      if (!rows.length) break;
      assert.ok(rows.length <= 100, 'The standalone Dima catalog respects its advertised page size');
      dimaPages.push(...rows);
      dimaSkip += rows.length;
      assert.ok(dimaSkip <= 1000, 'Standalone Dima pagination must terminate');
    }
    assert.equal(new Set(dimaPages.map(x => x.id)).size, dimaPages.length,
      'Standalone Dima pages must not overlap');

    const chunkManifest = await (await worker.fetch(new Request('https://addon.example/manifest.json?mode=chunked', { headers: nuvioHeaders }), {}, ctx)).json();
    assert.equal(chunkManifest.catalogs[0].id, 'stardima-s1', 'Stardima remains the first catalog in chunked mode');
    assert.equal(chunkManifest.catalogs.at(-1).id, 'dimatoon', 'Dima stays the last extra catalog in chunked mode');
    const chunkIds = chunkManifest.catalogs.map(c => c.id).filter(id => /^stardima-s\d+$/.test(id));
    assert.ok(chunkIds.length > 1);
    for (const catalog of chunkManifest.catalogs.filter(c => /^stardima-[sm]\d+$/.test(c.id))) {
      assert.equal(catalog.pageSize, 450, `${catalog.id} declares its chunk size`);
    }

    const chunked = [];
    for (const id of chunkIds) {
      let chunkSkip = 0;
      while (true) {
        const route = chunkSkip === 0
          ? `/catalog/series/${id}.json?mode=chunked`
          : `/catalog/series/${id}/skip=${chunkSkip}.json?mode=chunked`;
        const rows = await get(route);
        if (!rows.length) break;
        assert.ok(rows.length <= 450, `${id} must stay within the chunk limit`);
        chunked.push(...rows);
        chunkSkip += rows.length;
        assert.ok(chunkSkip <= 900, `${id} pagination must terminate`);
      }
    }
    const fullIds = singleIds.slice().sort();
    const chunkedIds = chunked.map(x => x.id).sort();
    assert.equal(new Set(chunkedIds).size, chunkedIds.length, 'Chunked pages must not overlap');
    assert.deepEqual(chunkedIds, fullIds, 'Chunked mode must preserve full catalog coverage');
  } finally {
    await Promise.allSettled(background);
    globalThis.fetch = originalFetch;
  }
});

test('Catalog Pagination, Skip Support, and Cartoon Network Shelf', async () => {
  const mod = await import('file://' + path.join(__dirname, '../worker-addon.js'));
  const worker = mod.default || mod;

  // 1. Verify Manifest
  const mReq = new Request('http://localhost:7000/manifest.json');
  const mRes = await worker.fetch(mReq, {}, { waitUntil: () => {} });
  const manifest = await mRes.json();
  const catIds = manifest.catalogs.map(c => c.id);
  assert.ok(catIds.includes('stardima-cn'), 'Must contain stardima-cn shelf');
  assert.ok(catIds.includes('stardima-cn-movies'), 'Must contain stardima-cn-movies shelf');

  for (const c of manifest.catalogs) {
    const hasSkip = c.extra && c.extra.some(e => e.name === 'skip');
    assert.ok(hasSkip, `Catalog ${c.id} must declare skip in extra for Stremio pagination`);
    assert.equal(c.pageSize, 100, `Single-mode catalog ${c.id} declares its actual page size for Nuvio`);
  }

  // 2. Cartoon Network shelf contains Kids Next Door
  const cnReq = new Request('http://localhost:7000/catalog/series/stardima-cn.json');
  const cnRes = await worker.fetch(cnReq, {}, { waitUntil: () => {} });
  const cnData = await cnRes.json();
  assert.ok(cnData.metas.some(m => m.name.includes('أولاد الجيران')), 'stardima-cn must contain أولاد الجيران');

  // 3. Stremio pagination on main series catalog (skip=500 reaches item 529)
  const p0Req = new Request('http://localhost:7000/catalog/series/stardima.json');
  const p0Res = await worker.fetch(p0Req, {}, { waitUntil: () => {} });
  const p0Data = await p0Res.json();
  assert.equal(p0Data.metas.length, 100, 'First page must be capped at 100 for Stremio');

  const p5Req = new Request('http://localhost:7000/catalog/series/stardima/skip=500.json');
  const p5Res = await worker.fetch(p5Req, {}, { waitUntil: () => {} });
  const p5Data = await p5Res.json();
  assert.equal(p5Data.metas.length, 100, 'skip=500 page must have 100 items');
  assert.ok(p5Data.metas.some(m => m.name.includes('أولاد الجيران')), 'skip=500 page must contain أولاد الجيران');
});

test('Dima standalone shelf works with all upstream requests offline', async () => {
  const { default: worker } = await import('../worker-addon.js');
  const dima = require('../src/dima.json');
  const originalFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = async () => { networkCalls++; throw new Error('offline'); };
  const request = async (route) => {
    const response = await worker.fetch(new Request('https://addon.example' + route), {}, { waitUntil() {} });
    assert.equal(response.status, 200, route);
    return response.json();
  };
  try {
    const first = await request('/catalog/series/dimatoon.json');
    assert.equal(first.metas.length, 100);
    assert.ok(first.metas.every(m => /^https:\/\//.test(m.poster)), 'Every Dima card has an HTTPS poster or local fallback');
    const digimon = first.metas.find(m => m.id === 'dimatoon-digimon-adventure-part-1');
    assert.ok(!digimon.poster.endsWith('/logo.png'), 'Known series uses exact-title cached artwork rather than the generic addon logo');
    const digimonMeta = await request(`/meta/series/${digimon.id}.json`);
    assert.equal(digimonMeta.meta.poster, digimon.poster, 'Detail and catalog artwork agree');
    const second = await request('/catalog/series/dimatoon/skip=100.json');
    const native = require('../src/dima-library.json').works.filter(w => !w.legacy && w.episodes.some(e => e[2])).length;
    assert.equal(second.metas.length, dima.series.length + native - 100);
    assert.equal(new Set([...first.metas, ...second.metas].map(x => x.id)).size, dima.series.length + native);
    const source = dima.series.find(s => s.parts.some(p => p.p > 1));
    const id = 'dimatoon-' + source.parts[0].f;
    const { meta } = await request(`/meta/series/${id}.json`);
    assert.equal(meta.name, (require('../src/dima-presentation.json').items[source.parts[0].f] || {}).name || source.n);
    assert.equal(meta.videos.length, source.parts.reduce((n, p) => n + p.e.length, 0));
    const episode = meta.videos.find(v => v.season > 1);
    const part = source.parts.find(p => p.p === episode.season);
    const expected = part.b + ((part.x && part.x[episode.episode]) || `${part.f}-${episode.episode}.mp4`);
    const { streams } = await request(`/stream/series/${episode.id}.json`);
    assert.equal(streams[0].url, expected);
    assert.ok(!streams[0].name.includes('يعمل'), 'Do not claim untested playback works');
    assert.deepEqual((await request(`/stream/series/${id}:999:1.json`)).streams, []);
    assert.deepEqual((await request(`/stream/series/${id}:1:99999.json`)).streams, []);
    assert.deepEqual((await request(`/stream/series/${id}.json`)).streams, []);
    assert.deepEqual((await request('/catalog/series/dimatoon/skip=99999.json')).metas, []);
    const results = await request('/catalog/series/dimatoon/search=' + encodeURIComponent(source.n) + '.json');
    assert.ok(results.metas.some(x => x.id === id));
    const wrongType = await worker.fetch(new Request(`https://addon.example/meta/movie/${id}.json`), {}, {});
    assert.equal(wrongType.status, 404);
    assert.equal(networkCalls, 0, 'Independent routes must never contact Stardima or other upstreams');
  } finally { globalThis.fetch = originalFetch; }
});

test('Dima backup requires an eligible mapping and exact part/episode', async () => {
  const fs = await import('node:fs');
  const vm = await import('node:vm');
  const source = fs.readFileSync(path.join(__dirname, '../src/worker-router.js'), 'utf8');
  const start = source.indexOf('function dimaCoordinate(');
  const end = source.indexOf('// Independent Dima shelf:', start);
  const context = vm.createContext({ INDEX: { dima: {
    map: { mapped: 0 }, playbackMap: { mapped: 0 }, series: [{ parts: [
      { p: 1, f: 'part-one', b: 'https://media.example/one/', e: [1, 3] },
      { p: 2, f: 'part-two', b: 'https://media.example/two/', e: [1], x: { 1: 'special.mp4' } },
    ] }],
  } } });
  vm.runInContext(source.slice(start, end), context);
  assert.equal(context.dimaEpisode('mapped', 1, 3), 'https://media.example/one/part-one-3.mp4');
  assert.equal(context.dimaEpisode('mapped', 2, 1), 'https://media.example/two/special.mp4');
  for (const [slug, season, episode] of [
    ['unknown', 1, 1], ['mapped', 3, 1], ['mapped', 1, 2], ['mapped', 1, '1junk'],
    ['mapped', null, 1], ['mapped', undefined, 1], ['mapped', '1e0', 1],
  ]) assert.equal(context.dimaEpisode(slug, season, episode), null);
  assert.equal(context.dimaStreams('mapped', null, 1).length, 0, 'A missing source season cannot default to Dima part 1');
  const stream = context.dimaStreams('mapped', 2, 1)[0];
  assert.equal(stream.name, 'ديما تون · مباشر — خيار احتياطي');
  assert.ok(!stream.name.includes('✓'));
  assert.ok(source.includes('const finalStreams = [...directFast, ...luluDirect, ...cloudFallback, ...luluProxy, ...jcFirst, ...dimaBackup, ...externalLinks];'),
    'Stardima direct/cloud alternatives and JCartoon remain ahead of Dima; external-only pages stay last');
});

test('Media probe rejects error pages and verifies HLS media bytes', async () => {
  const { probeMedia } = require('../src/lib/media-probe.js');
  const original = globalThis.fetch;
  const mp4 = new Uint8Array(24); mp4.set([102, 116, 121, 112], 4);
  const run = async (responses) => {
    let calls = 0;
    globalThis.fetch = async (url, opts) => {
      assert.equal(opts.headers.get('range'), 'bytes=0-65535');
      const entry = responses[calls++];
      assert.ok(entry, 'Probe must have a bounded request count');
      if (entry.url) assert.equal(url, entry.url);
      return new Response(entry.body, { status: entry.status || 200 });
    };
    return probeMedia('https://cdn.stardima.com/start', { timeout: 100 });
  };
  try {
    assert.equal(await run([{ body: '<html>Access denied</html>' }]), false);
    assert.equal(await run([{ body: '' }]), false);
    assert.equal(await run([{ body: mp4, status: 403 }]), false);
    assert.equal(await run([{ body: mp4, status: 206 }]), true);
    assert.equal(await run([
      { body: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\nchild.m3u8' },
      { url: 'https://cdn.stardima.com/child.m3u8', body: '#EXTM3U\n#EXTINF:10,\nchunk.mp4' },
      { url: 'https://cdn.stardima.com/chunk.mp4', body: mp4 },
    ]), true);
    assert.equal(await run([
      { body: '#EXTM3U\n#EXTINF:10,\nchunk.ts' },
      { body: '<html>Expired token</html>' },
    ]), false);
    assert.equal(await run([{ body: '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key"\nchunk.ts' }]), false);
    globalThis.fetch = async () => { throw new Error('network failure'); };
    assert.equal(await probeMedia('https://cdn.stardima.com/start'), false);
  } finally { globalThis.fetch = original; }
});

test('Server verification cache is episode-specific and expires', async () => {
  const fs = await import('node:fs');
  const vm = await import('node:vm');
  let now = 100000;
  const context = vm.createContext({
    module: { exports: {} }, Date: { now: () => now }, setTimeout, clearTimeout,
    URL, AbortController,
    require(name) {
      if (name === './stardima') return {};
      if (name === './hosts') return {
        UA: 'test', unwrapEmbed: u => u, resolveHost: async url => ({ url: url + '/media', type: 'mp4' }),
        mediaRequestHeaders: hosts.mediaRequestHeaders,
      };
      if (name === './media-probe') return { probeMedia: async () => true };
      if (name === './safe-fetch') return safeFetch;
      if (name === './async-tools') return require('../src/lib/async-tools.js');
      throw new Error(name);
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/lib/resolver.js'), 'utf8'), context);
  const resolver = context.module.exports;
  const first = { embedUrl: 'https://host.example.net/episode-one', name: 'test' };
  const second = { embedUrl: 'https://host.example.net/episode-two', name: 'test' };
  const jobs = [];
  await resolver.orderServers([first], { waitUntil: p => jobs.push(p) });
  await Promise.all(jobs);
  assert.equal(resolver.serverHealth(first), 'ok');
  assert.equal(resolver.serverHealth(second), 'unknown');
  assert.equal(resolver.serverResolved(second), null, 'Do not return another episode video');
  now += 31 * 60 * 1000;
  assert.equal(resolver.serverHealth(first), 'unknown');
  assert.equal(resolver.serverResolved(first), null, 'Expired signed URLs must not be reused');
});

test('Dima mapping audit excludes spin-offs, remakes and guessed seasons', () => {
  const { auditDima } = require('../src/lib/dima-audit.js');
  const dima = require('../src/dima.json');
  const catalog = require('../src/catalog-index.min.json');
  const audit = auditDima(dima, catalog);
  assert.equal(audit.summary.indexIssues, 0);
  for (const slug of ['68ce88449595e', 'video-198', '68d14a4495d5f', '695c02df309a5']) {
    assert.ok(dima.map[slug] != null, 'Regression fixture must exist');
    assert.equal(audit.playbackMap[slug], undefined, 'Do not substitute a spin-off/remake');
  }
  assert.equal(audit.playbackMap['video-98'], dima.map['video-98'], 'Exact title remains eligible');
  assert.ok(audit.summary.eligibleMappings > 0);
  assert.ok(audit.summary.excludedMappings > 0);
  assert.equal(audit.summary.eligibleMappings + audit.summary.excludedMappings, Object.keys(dima.map).length);
  // Ambiguous duplicate season/episode coordinates must fail closed.
  const broken = auditDima({ map: { a: 0 }, series: [{ n: 'اختبار', parts: [
    { p: 1, f: 'test', b: 'https://media.example/', e: [1, 1] },
  ] }] }, { series: { items: [['a', 'اختبار']] } });
  assert.equal(broken.playbackMap.a, undefined);
  assert.equal(broken.summary.indexIssues, 1);
});

test('Unavailable playback returns an honest informational row, not a video', async () => {
  const { default: worker } = await import('../worker-addon.js');
  const original = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('offline'); };
  try {
    const response = await worker.fetch(new Request('https://addon.example/stream/series/stardima:missing-work:123.json'), {}, { waitUntil() {} });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.json();
    assert.equal(body.diagnostics.reason, 'source_unavailable');
    assert.equal(body.streams.length, 1);
    assert.equal(body.streams[0].url, undefined);
    assert.ok(body.streams[0].externalUrl.startsWith('https://addon.example/playback-help?'));
    const help = await worker.fetch(new Request(body.streams[0].externalUrl), {}, {});
    assert.equal(help.status, 200);
    assert.ok((await help.text()).includes('وليست رابط فيديو'));
    const unsafe = await worker.fetch(new Request('https://addon.example/playback-help?reason=%3Cscript%3Ebad%3C/script%3E'), {}, {});
    assert.ok(!(await unsafe.text()).includes('<script>'));
  } finally { globalThis.fetch = original; }
});

test('TMDB collisions route to the playable Stardima record and keep TMDB episode IDs', async () => {
  const { default: worker } = await import('../worker-addon.js');
  const originalFetch = globalThis.fetch;
  const sourceBase = 'https://stardima-s7.stardima.com.im';
  const sourceSlug = '69c55b0a05de4';
  const calls = [];
  globalThis.fetch = async input => {
    const url = String(input);
    calls.push(url);
    const parsed = new URL(url);
    if (parsed.origin === sourceBase) {
      if (parsed.pathname === `/tvshow/${sourceSlug}`) {
        return new Response(`<meta property="og:title" content="المقاتل النبيل"><a href="/tvshow/${sourceSlug}/play/100">play</a>`);
      }
      if (parsed.pathname === `/tvshow/${sourceSlug}/play/100`) {
        return new Response('<div data-season-id="200" data-season-number="1"></div>');
      }
      if (parsed.pathname === '/series/season/200') {
        return new Response(JSON.stringify({ episodes: [{ id: 123, episode_number: 1, title: 'الحلقة الأولى' }] }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      if (parsed.pathname === '/series/episode/123') {
        return new Response(JSON.stringify({ episode: { watch_url: 'https://v2.hyperwatching.com/watch/tmdb-regression', can_watch: true } }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      if (parsed.pathname === '/mosalsalat' || parsed.pathname === '/aflam') {
        return new Response(JSON.stringify({ videos: [], pagination: { last_page: 1 } }), {
          headers: { 'content-type': 'application/json' },
        });
      }
    }
    if (url === 'https://v2.hyperwatching.com/watch/tmdb-regression') {
      const page = JSON.stringify({ props: { video: { hashid: 'tmdb-hash', servers: [{ id: 'one', name: 'Uqload' }] } } }).replaceAll('"', '&quot;');
      return new Response(`<div data-page="${page}"></div>`);
    }
    if (url === 'https://v2.hyperwatching.com/embed/tmdb-hash/server/one/url') {
      return new Response(JSON.stringify({ watch_url: 'https://uqload.io/embed-tmdb-regression.html' }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === 'https://uqload.io/embed-tmdb-regression.html') {
      return new Response('var video_url="https://cdn.stardima.com/tmdb-regression.mp4";');
    }
    if (url === 'https://cdn.stardima.com/tmdb-regression.mp4') {
      return new Response(new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 2, 0, 105, 115, 111, 109]), {
        status: 206,
        headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-19/1000' },
      });
    }
    return new Response('not found', { status: 404 });
  };
  const request = path => worker.fetch(new Request('https://addon.example' + path), {}, { waitUntil() {} });
  try {
    const metaResponse = await request('/meta/series/tmdb%3A20351.json');
    assert.equal(metaResponse.status, 200);
    const { meta } = await metaResponse.json();
    assert.equal(meta.id, 'tmdb:20351', 'The public metadata identity remains TMDB');
    assert.equal(meta.videos[0]?.id, 'tmdb:20351:1:1', 'Episode IDs stay in the same TMDB identity space');

    const streamResponse = await request(`/stream/series/${encodeURIComponent(meta.videos[0].id)}.json`);
    assert.equal(streamResponse.status, 200);
    const { streams } = await streamResponse.json();
    assert.ok(calls.includes(`${sourceBase}/tvshow/${sourceSlug}`), 'TMDB 20351 must resolve through its Stardima catalog key');
    assert.ok(streams.some(stream => stream.url === 'https://cdn.stardima.com/tmdb-regression.mp4'));
  } finally { globalThis.fetch = originalFetch; }
});

test('Dima presentation fixes names without changing episode identity or playback eligibility', async () => {
  const { default: worker } = await import('../worker-addon.js');
  const dima = require('../src/dima.json');
  const { auditDima } = require('../src/lib/dima-audit.js');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('Artwork must not request source metadata'); };
  const get = async route => (await worker.fetch(new Request('https://addon.example' + route), {}, {})).json();
  try {
    const id = 'dimatoon-spongebob-part-8';
    const { meta } = await get(`/meta/series/${id}.json`);
    assert.equal(meta.name, 'سبونج بوب — مجموعة الجزء 8');
    assert.ok(meta.poster.startsWith('https://image.tmdb.org/'));
    const stored = dima.series.find(s => s.parts[0].f === 'spongebob-part-8');
    assert.equal(meta.videos[0].season, stored.parts[0].p, 'Presentation must not renumber stored seasons');
    const streams = await get(`/stream/series/${meta.videos[0].id}.json`);
    assert.ok(streams.streams[0].url.startsWith(stored.parts[0].b));
    const hits = await get('/catalog/series/dimatoon/search=' + encodeURIComponent('مجموعة الجزء 8') + '.json');
    assert.ok(hits.metas.some(x => x.id === id));
    const oldSearch = await get('/catalog/series/dimatoon/search=' + encodeURIComponent(stored.n) + '.json');
    assert.ok(oldSearch.metas.some(x => x.id === id), 'Old title search remains supported');
    const grendizer = await get('/meta/series/dimatoon-grendizer.json');
    assert.ok(!grendizer.meta.poster.includes('ar9zczxOP3WHUF0uiDAaexSd60i'), 'Do not borrow Grendizer U remake artwork');
    const audit = auditDima(dima, require('../src/catalog-index.min.json'));
    assert.equal(audit.playbackMap['695c02df309a5'], undefined, 'Artwork alias must not approve playback of a remake');
  } finally { globalThis.fetch = originalFetch; }
});

test('Primary client uses the canonical source and rejects blank HTTP-200 metadata', async () => {
  assert.equal(stardima.BASE, 'https://stardima-s7.stardima.com.im');
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response('<html><body>temporarily unavailable</body></html>');
  try {
    await assert.rejects(stardima.getSeriesMeta('test'), /invalid source metadata page/);
  } finally { globalThis.fetch = original; }
});

test('Current Inertia source pages resolve legacy series slugs and episode watch URLs safely', async () => {
  const originalFetch = globalThis.fetch;
  const requested = [];
  const inertiaHtml = (component, props, url, version = 'source-version') => {
    const page = JSON.stringify({ component, props, url, version })
      .replaceAll('&', '&amp;').replaceAll('"', '&quot;');
    return `<div data-page="${page}"></div>`;
  };
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    requested.push({ url, headers: new Headers(options.headers) });
    if (url.pathname === '/tvshow/6b3122883f31d') {
      return new Response('<meta property="og:title" content="جريندايزر"><a href="/tvshow/6b3122883f31d/play/107729">episode</a>');
    }
    if (url.pathname === '/tvshow/6b3122883f31d/play/107729') {
      return new Response('<div data-season-id="99" data-season-number="الموسم ١"></div>'
        + inertiaHtml('Player', { video: { id: 107729 } }, url.pathname));
    }
    if (url.pathname === '/series/season/99') {
      return new Response(JSON.stringify({
        component: 'Season', url: url.pathname, version: 'source-version',
        props: { episodes: [{ id: 107729, episode_number: 1, title: 'جريندايزر - الحلقة 1' }] },
      }), { headers: { 'content-type': 'application/json', 'x-inertia': 'true' } });
    }
    if (url.pathname === '/series/episode/107729') {
      return new Response(inertiaHtml('Episode', {
        episode: {
          id: 107729, title: 'جريندايزر - الحلقة 1',
          watch_url: 'https://v2.hyperwatching.com/watch/legacy-regression',
        },
        series: { title: 'جريندايزر' },
      }, '/tvshow/6b3122883f31d/play/107729'));
    }
    throw new Error('Unexpected source request ' + url.pathname);
  };
  try {
    const meta = await stardima.getSeriesMeta('6b1d761cd81c5', { strict: true });
    assert.equal(meta.id, 'series:6b1d761cd81c5', 'Keep the installed catalog ID stable');
    assert.equal(meta.slug, '6b3122883f31d', 'Use the current canonical source slug');
    assert.equal(meta.videos[0].episodeId, '107729');
    assert.equal(meta.videos[0].episode, 1);
    assert.ok(requested.some(row => row.url.pathname === '/series/season/99'
      && row.headers.get('x-inertia') === 'true'
      && row.headers.get('x-inertia-version') === 'source-version'));

    const link = await stardima.getEpisodeLink('107729');
    assert.equal(link.watch_url, 'https://v2.hyperwatching.com/watch/legacy-regression');
    assert.equal(link.title, 'جريندايزر - الحلقة 1');
    await assert.rejects(stardima.getJson('https://attacker.example/private'), /invalid source URL/);
  } finally { globalThis.fetch = originalFetch; }
});

test('HTML catalog fallback follows the redesigned page size and pagination', async () => {
  const originalFetch = globalThis.fetch;
  const pageHtml = page => {
    const start = (page - 1) * 24;
    const cards = Array.from({ length: 24 }, (_, i) => {
      const n = start + i;
      return `<a href="/tvshow/new-${n}"></a><h2>Series ${n}</h2>`;
    }).join('');
    return `<main>${cards}</main><nav>Page ${page} of 51 <a href="?page=51">Last</a></nav>`;
  };
  globalThis.fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname === '/mosalsalat') return new Response(pageHtml(Number(url.searchParams.get('page') || 1)));
    throw new Error('Unexpected source request ' + url.pathname);
  };
  try {
    const page = await stardima.getCatalog({ type: 'series', skip: 24, limit: 5 });
    assert.deepEqual(page.map(item => item.slug), ['new-24', 'new-25', 'new-26', 'new-27', 'new-28']);
  } finally { globalThis.fetch = originalFetch; }
});

test('Native Dima census uses taxonomy ownership and excludes ambiguous/blank media without guessing', () => {
  const { createLibrary, mediaUrl, episodeNumber } = require('../src/lib/dima-library.js');
  assert.equal(mediaUrl('<source src="https://cdn.example/blank.mp4">'), null);
  assert.equal(mediaUrl('<source src="https://cdn.example/video.mp4?a=1&amp;b=2">'), 'https://cdn.example/video.mp4?a=1&b=2');
  assert.equal(episodeNumber('المسلسل الحلقة ١٢'), 12);
  assert.equal(episodeNumber('مقدمة المسلسل'), null);
  const episode = (id, n, cartoon = [10], media = 'https://cdn.example/' + id + '.mp4') => ({ id, cartoon,
    title: { rendered: 'عنوان لا علاقة له بالمجموعة الحلقة ' + n }, content: { rendered: '<source src="' + media + '">' } });
  const { library, summary, exclusions } = createLibrary([{ id: 10, name: 'اسم المصدر', count: 4 }], [
    episode(1, 1), episode(2, 2), episode(3, 2), episode(4, 3, [10], 'https://cdn.example/blank.mp4'), episode(5, 1, [999]),
  ], 'test');
  assert.deepEqual(library.works[0].episodes.map(e => [e[0], e[1], e[2]]), [[1, 1, 1], [4, 3, 0]]);
  assert.deepEqual(library.works[0].episodes[0][3], 'https://cdn.example/1.mp4');
  assert.equal(summary.unmatchedEpisodes, 1);
  assert.equal(summary.groupsWithDuplicateNumbers, 1);
  assert.deepEqual(exclusions.duplicates[0].episodes, [2, 3]);
});

test('Unified catalog/search includes native Dima and keeps stable legacy routes while offline', async () => {
  const { default: worker } = await import('../worker-addon.js');
  const library = require('../src/dima-library.json');
  const legacy = require('../src/dima.json');
  const audit = require('../src/lib/dima-audit.js').auditDima(legacy, require('../src/catalog-index.min.json'));
  const original = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('offline'); };
  const get = async (route, ua = '') => {
    const r = await worker.fetch(new Request('https://addon.example' + route, { headers: { 'user-agent': ua } }), {}, { waitUntil() {} });
    assert.equal(r.status, 200, route);
    return r.json();
  };
  try {
    const metas = [];
    let catalogSkip = 0;
    while (true) {
      const route = catalogSkip === 0 ? '/catalog/series/stardima-all.json'
        : `/catalog/series/stardima-all/skip=${catalogSkip}.json`;
      const { metas: page } = await get(route, 'Nuvio');
      if (!page.length) break;
      metas.push(...page);
      catalogSkip += page.length;
      assert.ok(catalogSkip <= 10000, 'Unified catalog pagination must terminate');
    }
    assert.equal(new Set(metas.map(m => m.id)).size, metas.length);
    const w = library.works.find(w => !w.legacy && w.episodes.some(e => e[2] && e[3]));
    assert.ok(w, 'Census must include actual URLs for new groups');
    const id = 'dimanative-' + w.id;
    assert.ok(metas.some(m => m.id === id));
    const search = await get('/catalog/series/stardima-all/search=' + encodeURIComponent(w.name) + '.json');
    assert.ok(search.metas.some(m => m.id === id));
    const { meta } = await get('/meta/series/' + id + '.json');
    assert.equal(meta.videos.length, w.episodes.filter(e => e[2]).length);
    const streams = await get('/stream/series/' + meta.videos[0].id + '.json');
    assert.equal(streams.streams[0].url, w.episodes.find(e => e[1] === meta.videos[0].episode)[3]);
    assert.equal(streams.streams[0].behaviorHints.bingeGroup, id);
    assert.deepEqual((await get('/stream/series/' + id + ':2:1.json')).streams, []);
    assert.deepEqual((await get('/stream/series/' + id + ':1:99999.json')).streams, []);
    for (const i of new Set(Object.values(audit.playbackMap))) {
      const key = 'dimatoon-' + legacy.series[i].parts[0].f;
      assert.ok(!metas.some(m => m.id === key), 'Mapped Dima aliases stay deduplicated from the unified catalog card');
      assert.ok((await get('/meta/series/' + key + '.json')).meta.videos.length, 'Old ID stays available');
    }
    for (const w of library.works.filter(w => w.legacy)) {
      assert.ok(!metas.some(m => m.id === 'dimanative-' + w.id), 'URL-proven legacy group must not duplicate its existing card');
    }

    // Every Dima work without an eligible Stardima mapping stays discoverable as
    // its own card, with a direct Dima stream for an exact stored episode.
    const mappedLegacy = new Set(Object.values(audit.playbackMap));
    const unlinkedLegacy = legacy.series.filter((_, index) => !mappedLegacy.has(index));
    const standaloneNative = library.works.filter(w => !w.legacy && w.episodes.some(e => e[2] && e[3]));
    const independentIds = [
      ...unlinkedLegacy.map(work => 'dimatoon-' + work.parts[0].f),
      ...standaloneNative.map(work => 'dimanative-' + work.id),
    ];
    assert.equal(new Set(independentIds).size, independentIds.length, 'Standalone Dima cards must have stable unique IDs');
    for (const work of unlinkedLegacy) {
      const id = 'dimatoon-' + work.parts[0].f;
      assert.ok(metas.some(m => m.id === id), `Unlinked Dima legacy work remains in the unified catalog: ${work.n}`);
      const { meta } = await get('/meta/series/' + id + '.json');
      assert.ok(meta.videos.length, `Dima legacy metadata remains available: ${work.n}`);
      const video = meta.videos[0];
      const part = work.parts.find(p => p.p === video.season);
      assert.ok(part, `Stored Dima part exists for ${work.n}`);
      const file = (part.x && part.x[video.episode]) || `${part.f}-${video.episode}.mp4`;
      const result = await get('/stream/series/' + video.id + '.json');
      assert.equal(result.streams[0]?.name, 'ديما تون · مباشر', `Standalone route uses Dima directly: ${work.n}`);
      assert.equal(result.streams[0]?.url, part.b + file, `Standalone route resolves the exact Dima episode: ${work.n}`);
    }
    for (const work of standaloneNative) {
      const id = 'dimanative-' + work.id;
      assert.ok(metas.some(m => m.id === id), `Native Dima work remains in the unified catalog: ${work.name}`);
      const { meta } = await get('/meta/series/' + id + '.json');
      assert.ok(meta.videos.length, `Native Dima metadata remains available: ${work.name}`);
      const video = meta.videos[0];
      const episode = work.episodes.find(e => e[1] === video.episode && e[2] && e[3]);
      assert.ok(episode, `Stored Dima episode exists for ${work.name}`);
      const result = await get('/stream/series/' + video.id + '.json');
      assert.equal(result.streams[0]?.name, 'ديما تون · مباشر', `Native route uses Dima directly: ${work.name}`);
      assert.equal(result.streams[0]?.url, episode[3], `Native route resolves the exact Dima episode: ${work.name}`);
    }
  } finally { globalThis.fetch = original; }
});

test('Redesigned player episode list: no language-switcher title, no null episode', async () => {
  const originalFetch = globalThis.fetch;
  const anchors = [
    '<a href="/tvshow/695bf9d54aa0a/play/68274">Go to English</a>',
    '<a href="/tvshow/695bf9d54aa0a/play/68275">2 الحلقة 2 الحلقة 2</a>',
    '<a href="/tvshow/695bf9d54aa0a/play/68275">2 الحلقة 2 الحلقة 2</a>',
    '<a href="/tvshow/695bf9d54aa0a/play/68276">3 الحلقة 3 الحلقة 3</a>',
  ].join('');
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/tvshow/695bf9d54aa0a') {
      return new Response('<meta property="og:title" content="أبطال المروحيات">'
        + '<a href="/tvshow/695bf9d54aa0a/play/68274">play</a>');
    }
    if (url.pathname === '/tvshow/695bf9d54aa0a/play/68274') return new Response(anchors);
    throw new Error('Unexpected source request ' + url.pathname);
  };
  try {
    const meta = await stardima.getSeriesMeta('695bf9d54aa0a', { strict: true });
    assert.deepEqual(meta.videos.map(v => [v.episodeId, v.episode, v.title]), [
      ['68274', 1, 'الحلقة 1'],
      ['68275', 2, 'الحلقة 2'],
      ['68276', 3, 'الحلقة 3'],
    ]);
  } finally { globalThis.fetch = originalFetch; }
});

test('Redesigned search cards keep their real title and poster', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/search') {
      return new Response('<a href="/tvshow/695bf9d54aa0a">'
        + '<img src="https://www.stardima.com/storage/covers/abtal.png" alt="Poster for أبطال المروحيات">'
        + '<h3>أبطال المروحيات</h3></a>'
        + '<a href="/tvshow/695bf9d54aa0a"></a>');
    }
    throw new Error('Unexpected source request ' + url.pathname);
  };
  try {
    const hits = await stardima.searchCatalog('ابطال المروحيات');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].title, 'أبطال المروحيات');
    assert.ok(hits[0].poster.endsWith('/abtal.png'));
  } finally { globalThis.fetch = originalFetch; }
});
