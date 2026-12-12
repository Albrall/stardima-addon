import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const asyncTools = require('../src/lib/async-tools.js');
const safeFetch = require('../src/lib/safe-fetch.js');
const hosts = require('../src/lib/hosts.js');
const stardima = require('../src/lib/stardima.js');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const headerValue = (headers, name) => headers?.get?.(name) ?? headers?.[name] ?? headers?.[name.toLowerCase()];

function resolverFixture({ probe = async () => true, resolve = async url => ({ url: url + '/video.mp4' }), fetch } = {}) {
  const context = vm.createContext({
    module: { exports: {} }, Date, URL, AbortController, AbortSignal, setTimeout, clearTimeout, fetch,
    require(name) {
      if (name === './stardima') return { BASE: 'https://source.example' };
      if (name === './hosts') return {
        UA: 'test', unwrapEmbed: u => u, resolveHost: resolve,
        mediaRequestHeaders: hosts.mediaRequestHeaders,
      };
      if (name === './media-probe') return { probeMedia: probe };
      if (name === './safe-fetch') return {
        ...safeFetch,
        fetchAllowed: (target, opts, ms) => safeFetch.fetchAllowed(target, opts, ms, fetch || globalThis.fetch),
      };
      if (name === './async-tools') return asyncTools;
      throw new Error(name);
    },
  });
  vm.runInContext(fs.readFileSync(new URL('../src/lib/resolver.js', import.meta.url), 'utf8'), context);
  return context.module.exports;
}

test('Probe budget returns a fast verified host while slow work continues exactly once', async () => {
  const slow = deferred(); let calls = 0;
  const resolver = resolverFixture({ resolve: async url => {
    calls++;
    if (url.includes('slow')) await slow.promise;
    return { url: url + '/video.mp4' };
  } });
  const jobs = [];
  const list = [{ name: 'slow', embedUrl: 'https://host.example/slow' }, { name: 'fast', embedUrl: 'https://host.example/fast' }];
  const run = () => resolver.orderServers(list, { verifyBudget: 1000, waitUntil: p => jobs.push(p) });
  try {
    const result = await asyncTools.withTimeout(Promise.all([run(), run()]), 300, null);
    assert.ok(result, 'Fast host must not wait for the unresolved slow host');
    assert.equal(result[0][0].name, 'fast');
    assert.equal(calls, 2, 'Concurrent requests share per-episode probe work');
    assert.equal(resolver.serverHealth(list[0]), 'unknown');
    const cached = await asyncTools.withTimeout(run(), 100, null);
    assert.ok(cached, 'A verified cache hit must return without the probe budget');
  } finally { slow.resolve(); await Promise.all(jobs); }
});

test('All-slow hosts return at the configured budget, without claiming success', async () => {
  const gate = deferred(); const jobs = [];
  const resolver = resolverFixture({ resolve: async url => { await gate.promise; return { url }; } });
  const list = [{ name: 'slow', embedUrl: 'https://host.example/budget' }];
  try {
    const result = await asyncTools.withTimeout(resolver.orderServers(list, {
      verifyBudget: 20, waitUntil: p => jobs.push(p),
    }), 300, null);
    assert.ok(result);
    assert.equal(resolver.serverHealth(result[0]), 'unknown');
  } finally { gate.resolve(); await Promise.all(jobs); }
});

test('Uqload promo HLS is rejected even when its bytes are technically valid', async () => {
  let mediaProbes = 0;
  const resolver = resolverFixture({
    resolve: async () => ({ url: 'https://strm1.uqload.vc/taunt/promo/master.m3u8', type: 'hls' }),
    probe: async () => { mediaProbes++; return true; },
  });
  const server = { name: 'Uqload', embedUrl: 'https://uqload.vc/embed-episode.html' };
  const jobs = [];
  await resolver.orderServers([server], { waitUntil: p => jobs.push(p) });
  await Promise.all(jobs);
  assert.equal(mediaProbes, 0, 'A promo playlist must be rejected before media verification');
  assert.equal(resolver.serverHealth(server), 'bad');
  assert.equal(resolver.serverResolved(server), null);
});

test('Lulustream media verification sends canonical Referer and Origin to the CDN', async () => {
  let probed = null;
  const resolver = resolverFixture({
    resolve: async () => ({
      url: 'https://ab12.tnmr.org/hls/master.m3u8', type: 'hls', referer: 'https://luplaylu.com/',
    }),
    probe: async (_url, options) => { probed = options.headers; return true; },
  });
  const server = { name: 'Lulustream', embedUrl: 'https://lulustream.com/e/qzo743fgg29c' };
  const jobs = [];
  await resolver.orderServers([server], { waitUntil: promise => jobs.push(promise) });
  await Promise.all(jobs);
  assert.equal(resolver.serverHealth(server), 'ok');
  assert.equal(probed.Referer, 'https://lulustream.com/');
  assert.equal(probed.Origin, 'https://lulustream.com');
});

test('Hyperwatching discovery is concurrent, stable and skips pending uploads', async () => {
  const gate = deferred(); let started = 0;
  const servers = Array.from({ length: 5 }, (_, id) => ({ id, name: 'server-' + id, status: id === 4 ? 'processing' : 'completed' }));
  const props = JSON.stringify({ props: { video: { hashid: 'test', servers } } }).replace(/"/g, '&quot;');
  const resolver = resolverFixture({ fetch: async url => {
    if (url.endsWith('/watch/test')) return new Response(`<div data-page="${props}"></div>`);
    started++;
    await gate.promise;
    return new Response(JSON.stringify({ watch_url: 'https://mixdrop.co/e/' + /server\/(\d+)/.exec(url)[1] }));
  } });
  const request = resolver.getHyperwatchingServers('https://v2.hyperwatching.com/watch/test');
  await delay(10);
  assert.equal(started, 4, 'Four ready servers should start before any completes');
  gate.resolve();
  const result = await request;
  assert.equal(result.pending, 1);
  assert.deepEqual(Array.from(result.servers, s => s.name), ['server-0', 'server-1', 'server-2', 'server-3']);
});

function routerFixture({ status = 'ok', emptyFirst = false, noFamily = false, serverName = 'test', serverHealthValue = 'ok',
  uqloadResolvedUrl = 'https://strm2.uqload.vc/hls2/episode/master.m3u8?token=fixture',
  dimaEligible = true, dimaEpisodes = [1, 2], omitSeason = false, seasonValue = 1,
  seasonExplicit = true, omitEpisode = false } = {}) {
  let metaCalls = 0, serverCalls = 0, active = 0, peak = 0;
  const family = { sec: 'series', members: [{ slug: 'show', label: 'مدبلج' }, { slug: 'copy', label: 'نسخة أخرى' }] };
  const index = {
    series: { items: [['show', 'مسلسل الاختبار', '', '2000'], ['copy', 'مسلسل الاختبار', '', '2000']] },
    movies: { items: [] },
    families: { families: { show: family }, memberOf: { show: 'show', copy: 'show' }, epMap: { show: {
      '1:1': [['show', '101'], ['copy', '201']], '1:2': [['show', '102'], ['copy', '202']],
    } } },
    dima: { series: [{ n: 'مسلسل الاختبار', parts: [{ p: 1, f: 'test', b: 'https://media.example/', e: dimaEpisodes }] }],
      map: { show: 0 }, playbackMap: dimaEligible ? { show: 0 } : {} },
  };
  if (noFamily) index.families = {};
  const context = vm.createContext({
    module: { exports: {} }, Date, URL, Request, Response, Headers, AbortSignal, AbortController,
    structuredClone, setTimeout, clearTimeout, TextEncoder, TextDecoder, btoa, atob, console,
    require(name) {
      if (name === './lib/async-tools') return asyncTools;
      if (name === './lib/safe-fetch') return {
        ...safeFetch,
        fetchAllowed: (target, opts, ms) => safeFetch.fetchAllowed(target, opts, ms, context.fetch || globalThis.fetch),
      };
      if (name === './lib/stardima') return { ...stardima, BASE: 'https://source.example', getSeriesMeta: async slug => {
        metaCalls++; await delay(5);
        if (emptyFirst && metaCalls === 1) return { name: 'مسلسل الاختبار', videos: [] };
        return { name: 'مسلسل الاختبار', type: 'series', videos: [1, 2].map(n => ({
          id: 'series:' + slug + ':' + (100 + n), episodeId: String(100 + n),
          ...(!omitSeason ? { season: seasonValue } : {}),
          seasonExplicit,
          ...(!omitEpisode ? { episode: n } : {}),
        })) };
      } };
      if (name === './lib/resolver') return {
        getServers: async ep => {
          serverCalls++; active++; peak = Math.max(peak, active); await delay(10); active--;
          if (status === 'offline') throw new Error('network error');
          if (status === 'empty') return { servers: [] };
          if (status === 'blocked') return { blocked: true, reason: 'login_required' };
          if (status === 'pending') return { servers: [], pending: 1 };
          const embedUrl = /uqload/i.test(serverName)
            ? 'https://uqload.vc/embed-' + ep + '.html'
            : 'https://host.example/' + ep;
          return { servers: [{ name: serverName, embedUrl }] };
        },
        orderServers: async list => list, serverHealth: () => serverHealthValue,
        serverResolved: srv => serverHealthValue === 'ok' ? ({
          url: /uqload/i.test(srv.name || '') ? uqloadResolvedUrl
            : /lulustream/i.test(srv.name || '')
              ? 'https://ab12.tnmr.org/hls/master.m3u8' : srv.embedUrl + '.mp4',
          ...( /uqload/i.test(srv.name || '') ? { type: 'hls', referer: 'https://uqload.vc/' }
            : /lulustream/i.test(srv.name || '') ? { type: 'hls', referer: 'https://luplaylu.com/' } : {}),
        }) : null,
      };
      if (name === './lib/hosts') return {
        UA: 'test', unwrapEmbed: url => url,
        userAgentFor: url => /uqload/i.test(url) ? 'uqload-test-agent' : 'test',
        resolveHost: async url => /uqload/i.test(url)
          ? { url: uqloadResolvedUrl, type: 'hls', referer: 'https://uqload.vc/' } : null,
        mediaRequestHeaders: hosts.mediaRequestHeaders,
      };
      throw new Error(name);
    },
  });
  const source = fs.readFileSync(new URL('../src/worker-router.js', import.meta.url), 'utf8')
    .replace('/*__INDEX__*/{}', JSON.stringify(index));
  vm.runInContext(source, context);
  const request = async path => {
    const response = await context.module.exports.fetch(new Request('https://addon.example' + path), {}, { waitUntil() {} });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  return { request, stats: () => ({ metaCalls, serverCalls, peak }) };
}

test('Full stream route prefers eligible Dima then preserves Stardima alternatives and next-episode hints', async () => {
  const { request, stats } = routerFixture();
  // A /meta visit populates raw metadata without letting its rewritten public IDs corrupt playback.
  const detail = await request('/meta/series/stardima:show.json');
  assert.equal(detail.meta.videos[0].seasonExplicit, undefined, 'Internal season provenance is not exposed in public metadata');
  const one = await request('/stream/series/stardima:show:101.json');
  const two = await request('/stream/series/stardima:show:102.json');
  assert.equal(stats().metaCalls, 1, 'Reuse raw metadata from the detail screen and next episode');
  assert.equal(stats().peak, 2, 'Both editions should fetch concurrently');
  assert.equal(one.streams.length, 5, 'Two Stardima direct/proxy pairs and one eligible Dima stream');
  assert.equal(one.streams[0].name, 'ديما تون · مباشر — أساسي مؤقتًا');
  assert.equal(one.streams[0].url, 'https://media.example/test-1.mp4');
  assert.ok(one.streams[1].url.startsWith('https://host.example/101'), 'Stardima remains as the next playable alternative');
  for (let i = 0; i < one.streams.length; i++) {
    assert.equal(one.streams[i].behaviorHints.bingeGroup, two.streams[i].behaviorHints.bingeGroup);
    assert.ok(one.streams[i].behaviorHints.filename.endsWith('S01E01.mp4'));
    assert.ok(two.streams[i].behaviorHints.filename.endsWith('S01E02.mp4'));
  }
});

test('Dima is not promoted for excluded mappings or missing/mismatched exact part and episode coordinates', async () => {
  for (const options of [
    { dimaEligible: false },
    { dimaEpisodes: [2] },
    { omitSeason: true },
    { seasonExplicit: false },
    { seasonValue: 0 },
    { seasonValue: '1e0' },
    { seasonValue: 2 },
    { omitEpisode: true },
  ]) {
    const { request } = routerFixture(options);
    const result = await request('/stream/series/stardima:show:101.json');
    assert.equal(result.streams.length, 4, JSON.stringify(options));
    assert.ok(result.streams[0].url.startsWith('https://host.example/101'),
      'Without an eligible mapping and both exact coordinates, the usual Stardima source stays first');
    assert.ok(!result.streams.some(stream => stream.name === 'ديما تون · مباشر — أساسي مؤقتًا'), JSON.stringify(options));
  }
});

test('Source outage/empty responses keep a valid Dima-first stream; login/pending notices remain honest', async () => {
  for (const status of ['offline', 'empty', 'blocked', 'pending']) {
    const { request } = routerFixture({ status });
    const result = await request('/stream/series/stardima:show:101.json');
    assert.ok(result.streams.some(s => s.name === 'ديما تون · مباشر — أساسي مؤقتًا'), status);
    assert.equal(result.streams[0].name, 'ديما تون · مباشر — أساسي مؤقتًا', 'Eligible Dima stays first during Stardima outages');
    if (status === 'blocked' || status === 'pending') {
      const info = result.streams.find(s => s.externalUrl);
      assert.ok(info);
      assert.equal(info.url, undefined);
    }
  }
});

test('Verified Lulustream media is emitted as an in-app URL, not flagged as dead or external', async () => {
  const { request } = routerFixture({ serverName: 'Lulustream', serverHealthValue: 'ok' });
  const result = await request('/stream/series/stardima:show:101.json');
  const lulu = result.streams.filter(s => /lulustream/i.test(s.name || ''));
  assert.equal(lulu.length, 4, 'Both editions expose verified direct and cloud in-app choices');
  for (const stream of lulu) {
    assert.ok(stream.url, 'Nuvio needs a media URL, not an external web page');
    assert.equal(stream.externalUrl, undefined);
    assert.ok(!stream.title.includes('قد لا يعمل'));
  }
  assert.ok(lulu[0].name.includes('سحابي'), 'IP-bound HLS should default to the in-app proxy URL');
  assert.match(lulu[0].url, /^https:\/\/addon\.example\/proxy\/embed\.m3u8\?/);
  const direct = lulu.find(stream => stream.name.includes('مباشر'));
  assert.equal(direct.url, 'https://ab12.tnmr.org/hls/master.m3u8');
  assert.equal(direct.behaviorHints.proxyHeaders.request.Referer, 'https://lulustream.com/');
  assert.equal(direct.behaviorHints.proxyHeaders.request.Origin, 'https://lulustream.com');
});

test('Lulustream stays an in-app HLS URL when probing cannot verify encrypted media bytes', async () => {
  const { request } = routerFixture({ serverName: 'Lulustream', serverHealthValue: 'bad' });
  const result = await request('/stream/series/stardima:show:101.json');
  const lulu = result.streams.filter(stream => /lulustream/i.test(stream.name || ''));
  assert.ok(lulu.length > 0);
  assert.ok(lulu[0].name.includes('سحابي'));
  assert.match(lulu[0].url, /^https:\/\/addon\.example\/proxy\/embed\.m3u8\?/);
  assert.equal(lulu[0].externalUrl, undefined);
  assert.ok(!lulu[0].title.includes('dead') && !lulu[0].title.includes('قد لا يعمل'));
});

test('Unverified Uqload offers direct, Worker-proxy, and official-player choices', async () => {
  for (const serverHealthValue of ['bad', 'unknown']) {
    const { request } = routerFixture({ serverName: 'Uqload', serverHealthValue });
    const result = await request('/stream/series/stardima:show:101.json');
    const uqload = result.streams.filter(s => /uqload/i.test(s.name || ''));
    const direct = uqload.filter(s => s.url && /^https:\/\/strm\d+\.uqload\./i.test(s.url));
    const proxy = uqload.filter(s => s.url && /^https:\/\/addon\.example\/proxy\/embed\?/i.test(s.url));
    const external = uqload.filter(s => s.externalUrl);
    assert.equal(direct.length, 2, 'Try a fresh direct Uqload URL for both editions, even if the Worker probe is inconclusive');
    assert.equal(proxy.length, 2, 'Offer the Worker-side retry/proxy for both editions');
    assert.equal(external.length, 2, 'Keep the official Uqload player as a fallback');
    for (const stream of direct) {
      assert.equal(stream.url, 'https://strm2.uqload.vc/hls2/episode/master.m3u8?token=fixture');
      assert.match(stream.name, /مباشر تجريبي/);
      assert.equal(stream.behaviorHints.proxyHeaders.request.Referer, 'https://uqload.vc/');
      assert.equal(stream.behaviorHints.proxyHeaders.request.Origin, 'https://uqload.vc');
      assert.ok(!stream.url.includes('/taunt/promo/'));
    }
    for (const stream of proxy) {
      const target = new URL(stream.url);
      assert.equal(target.pathname, '/proxy/embed');
      assert.match(Buffer.from(target.searchParams.get('u'), 'base64url').toString(),
        /^https:\/\/uqload\.vc\/embed-(101|201)\.html$/);
      assert.match(stream.name, /بروكسي تجريبي/);
      assert.equal(stream.behaviorHints.proxyHeaders, undefined, 'Worker proxy supplies provider headers upstream');
    }
    for (const stream of external) {
      assert.equal(stream.url, undefined);
      assert.match(stream.externalUrl, /^https:\/\/uqload\.vc\/embed-(101|201)\.html$/);
    }
    const dima = result.streams.findIndex(s => s.name === 'ديما تون · مباشر — أساسي مؤقتًا');
    assert.equal(dima, 0, 'Eligible Dima is listed first');
    assert.ok(dima < result.streams.indexOf(direct[0]), 'Existing playable alternatives stay ahead of the Uqload direct test row');
    assert.ok(dima < result.streams.indexOf(proxy[0]), 'Existing playable alternatives stay ahead of the Uqload proxy test row');
  }
});

test('Uqload promo paths are never offered as direct streams', async () => {
  const { request } = routerFixture({
    serverName: 'Uqload', serverHealthValue: 'bad',
    uqloadResolvedUrl: 'https://strm1.uqload.vc/taunt/promo/master.m3u8',
  });
  const result = await request('/stream/series/stardima:show:101.json');
  const uqload = result.streams.filter(s => /uqload/i.test(s.name || ''));
  const direct = uqload.filter(s => s.url && /^https:\/\/strm\d+\.uqload\./i.test(s.url));
  const proxy = uqload.filter(s => s.url && /^https:\/\/addon\.example\/proxy\/embed\?/i.test(s.url));
  assert.equal(direct.length, 0, 'Reject the promotional HLS source');
  assert.equal(proxy.length, 2, 'Keep only the guarded Worker retry, not the promo target');
  assert.ok(proxy.every(s => !s.url.includes('/taunt/promo/')));
  assert.equal(uqload.filter(s => s.externalUrl).length, 2, 'Retain the official embed fallback');
});
test('Range proxy forwards seeking headers and preserves partial-content response', async () => {
  const { default: worker } = await import('../worker-addon.js');
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    assert.equal(url, 'https://video.tmdb.org/test.mp4');
    assert.equal(headerValue(options.headers, 'range'), 'bytes=1024-2047');
    return new Response(new Uint8Array(1024), { status: 206, headers: {
      'content-type': 'video/mp4', 'content-range': 'bytes 1024-2047/10000',
      'content-length': '1024', 'accept-ranges': 'bytes',
    } });
  };
  try {
    const target = Buffer.from('https://video.tmdb.org/test.mp4').toString('base64url');
    const response = await worker.fetch(new Request('https://addon.example/proxy?u=' + target, {
      headers: { Range: 'bytes=1024-2047' },
    }), {}, {});
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), 'bytes 1024-2047/10000');
    assert.equal((await response.arrayBuffer()).byteLength, 1024);
  } finally { globalThis.fetch = original; }
});


test('Lulustream HLS proxy preserves the canonical Referer and Origin for playlist and segments', async () => {
  const { default: worker } = await import('../worker-addon.js');
  const originalFetch = globalThis.fetch;
  const embed = 'https://lulustream.com/e/qzo743fgg29c';
  const player = 'https://luplaylu.com/e/qzo743fgg29c';
  const master = 'https://ab12.tnmr.org/hls/master.m3u8?sig=fixture';
  const segment = 'https://ab12.tnmr.org/hls/segment-00001.ts?sig=fixture';
  const requests = [];
  globalThis.fetch = async (input, options = {}) => {
    const url = String(input);
    requests.push({ url, headers: options.headers });
    if (url === player) return new Response(`<script>file="${master}"</script>`);
    if (url === master) return new Response(
      `#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\n${segment}\n#EXT-X-ENDLIST\n`,
      { headers: { 'content-type': 'application/vnd.apple.mpegurl' } },
    );
    if (url === segment) return new Response(new Uint8Array(376).fill(0x47), {
      headers: { 'content-type': 'video/mp2t' },
    });
    throw new Error('Unexpected fetch ' + url);
  };
  try {
    const token = Buffer.from(embed).toString('base64url');
    const response = await worker.fetch(new Request('https://addon.example/proxy/embed.m3u8?u=' + token), {}, {});
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /mpegurl/i);
    const playlist = await response.text();
    const proxiedSegment = playlist.split(/\r?\n/).find(line => line.startsWith('https://addon.example/proxy?'));
    assert.ok(proxiedSegment, 'The HLS segment must be an in-app media URL');
    const media = await worker.fetch(new Request(proxiedSegment), {}, {});
    assert.equal(media.status, 200);
    assert.equal(media.headers.get('content-type'), 'video/mp2t');
    assert.equal((await media.arrayBuffer()).byteLength, 376);
    assert.ok(!requests.some(row => row.url === embed), 'Resolve through luplaylu.com instead of the unusable canonical upload host');
    for (const url of [player, master, segment]) {
      const request = requests.find(row => row.url === url);
      assert.ok(request, 'Expected upstream request to ' + new URL(url).hostname);
      assert.equal(headerValue(request.headers, 'referer'), 'https://lulustream.com/');
      assert.equal(headerValue(request.headers, 'origin'), 'https://lulustream.com');
    }
  } finally { globalThis.fetch = originalFetch; }
});

test('Uqload Worker proxy resolves the embed, applies provider headers and rewrites HLS segments', async () => {
  const { default: worker } = await import('../worker-addon.js');
  const originalFetch = globalThis.fetch;
  const embed = 'https://uqload.vc/embed-22hj3yn68pjn.html';
  const master = 'https://strm2.uqload.vc/hls2/file/master.m3u8?token=fixture';
  const segment = 'https://strm2.uqload.vc/hls2/file/segment-00001.ts?token=fixture';
  const requests = [];
  globalThis.fetch = async (input, options = {}) => {
    const url = String(input);
    requests.push({ url, headers: options.headers });
    if (url === embed) return new Response(`<script>sources=[{file:"${master}"}]</script>`);
    if (url === master) return new Response(
      `#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nsegment-00001.ts?token=fixture\n#EXT-X-ENDLIST\n`,
      { headers: { 'content-type': 'application/vnd.apple.mpegurl' } },
    );
    if (url === segment) return new Response(new Uint8Array(376).fill(0x47), {
      headers: { 'content-type': 'video/mp2t' },
    });
    throw new Error('Unexpected fetch ' + url);
  };
  try {
    const token = Buffer.from(embed).toString('base64url');
    const response = await worker.fetch(new Request('https://addon.example/proxy/embed?u=' + token), {}, {});
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /mpegurl/i);
    const playlist = await response.text();
    const proxiedSegment = playlist.split(/\r?\n/).find(line => line.startsWith('https://addon.example/proxy?'));
    assert.ok(proxiedSegment, 'The HLS segment must be served through the add-on proxy');
    const media = await worker.fetch(new Request(proxiedSegment), {}, {});
    assert.equal(media.status, 200);
    assert.equal(media.headers.get('content-type'), 'video/mp2t');
    assert.equal((await media.arrayBuffer()).byteLength, 376);
    for (const url of [embed, master, segment]) {
      const request = requests.find(row => row.url === url);
      assert.ok(request, 'Expected upstream request to ' + new URL(url).hostname);
      assert.equal(headerValue(request.headers, 'referer'), 'https://uqload.vc/');
      assert.equal(headerValue(request.headers, 'origin'), 'https://uqload.vc');
      assert.match(headerValue(request.headers, 'user-agent'), /Chrome\/157\.0\.0\.0/);
    }
  } finally { globalThis.fetch = originalFetch; }
});

test('Proxy manually follows allowed redirects and blocks off-allowlist redirect destinations', async () => {
  const { default: worker } = await import('../worker-addon.js');
  const originalFetch = globalThis.fetch;
  const target = 'https://video.tmdb.org/test.mp4';
  const middle = 'https://cdn.stardima.com/edge.mp4';
  const final = 'https://stardima-s7.stardima.com.im/final.mp4';
  const calls = [];
  globalThis.fetch = async (input, options = {}) => {
    const url = String(input);
    calls.push({ url, redirect: options.redirect, range: headerValue(options.headers, 'range') });
    if (url === target) return new Response(null, { status: 302, headers: { location: middle } });
    if (url === middle) return new Response(null, { status: 307, headers: { location: final } });
    if (url === final) return new Response(new Uint8Array([0, 1, 2, 3]), { status: 206, headers: {
      'content-type': 'video/mp4', 'content-range': 'bytes 0-3/100', 'accept-ranges': 'bytes',
    } });
    throw new Error('unexpected fetch ' + url);
  };
  try {
    const token = Buffer.from(target).toString('base64url');
    const response = await worker.fetch(new Request('https://addon.example/proxy?u=' + token, {
      headers: { Range: 'bytes=0-3' },
    }), {}, {});
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), 'bytes 0-3/100');
    assert.deepEqual(calls.map(call => call.url), [target, middle, final]);
    assert.ok(calls.every(call => call.redirect === 'manual'));
    assert.ok(calls.every(call => call.range === 'bytes=0-3'));

    calls.length = 0;
    globalThis.fetch = async (input, options = {}) => {
      calls.push({ url: String(input), redirect: options.redirect });
      return new Response(null, { status: 302, headers: { location: 'https://attacker.example/collect.mp4' } });
    };
    const blocked = await worker.fetch(new Request('https://addon.example/proxy?u=' + token), {}, {});
    assert.equal(blocked.status, 403);
    assert.equal(calls.length, 1, 'An off-allowlist redirect destination must never be fetched');
    assert.equal(calls[0].redirect, 'manual');
  } finally { globalThis.fetch = originalFetch; }
});

test('Embed proxy validates HLS redirects and rewrites URIs from the final allowed URL', async () => {
  const source = fs.readFileSync(new URL('../src/worker-router.js', import.meta.url), 'utf8')
    .replace('/*__INDEX__*/{}', '{}');
  const initial = 'https://cdn.stardima.com/master.m3u8';
  const final = 'https://stardima-s7.stardima.com.im/redirected/master.m3u8';
  const mediaInitial = 'https://cdn.stardima.com/file.mp4';
  const mediaFinal = 'https://stardima-s7.stardima.com.im/redirected/file.mp4';
  const calls = [];
  let mode = 'hls';
  const context = vm.createContext({
    module: { exports: {} }, Date, URL, Request, Response, Headers, AbortSignal, AbortController,
    structuredClone, setTimeout, clearTimeout, TextEncoder, TextDecoder, btoa, atob, console,
    fetch: async (input, options = {}) => {
      const url = String(input);
      calls.push({ url, redirect: options.redirect, range: headerValue(options.headers, 'range') });
      if (mode === 'hls' && url === initial) return new Response(null, { status: 302, headers: { location: final } });
      if (mode === 'hls' && url === final) return new Response([
        '#EXTM3U',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Arabic",URI="audio/track.m3u8"',
        '#EXT-X-KEY:METHOD=AES-128,URI="../keys/session.key"',
        '#EXT-X-MAP:URI="init.mp4"',
        '#EXTINF:10,',
        'segment.ts',
      ].join('\n'), {
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      });
      if (mode === 'file' && url === mediaInitial) return new Response(null, { status: 302, headers: { location: mediaFinal } });
      if (mode === 'file' && url === mediaFinal) return new Response(new Uint8Array([0, 1, 2, 3]), { status: 206, headers: {
        'content-type': 'video/mp4', 'content-range': 'bytes 0-3/50', 'accept-ranges': 'bytes',
      } });
      throw new Error('unexpected fetch ' + url);
    },
    require(name) {
      if (name === './lib/stardima') return stardima;
      if (name === './lib/resolver') return {
        getServers: async () => ({ servers: [] }), getMovieServers: async () => ({ servers: [] }),
        orderServers: async values => values, serverHealth: () => 'unknown', serverResolved: () => null,
      };
      if (name === './lib/hosts') return {
        UA: 'test-agent', unwrapEmbed: value => value,
        userAgentFor: () => 'test-agent',
        resolveHost: async embedUrl => ({ url: mode === 'hls' ? initial : mediaInitial, type: mode === 'hls' ? 'hls' : 'file', referer: embedUrl }),
        mediaRequestHeaders: hosts.mediaRequestHeaders,
      };
      if (name === './lib/async-tools') return asyncTools;
      if (name === './lib/safe-fetch') return {
        ...safeFetch,
        fetchAllowed: (target, opts, ms) => safeFetch.fetchAllowed(target, opts, ms, context.fetch),
      };
      throw new Error('unexpected module ' + name);
    },
  });
  vm.runInContext(source, context);
  const embed = Buffer.from('https://mixdrop.co/e/sample').toString('base64url');
  const response = await context.module.exports.fetch(new Request('https://addon.example/proxy/embed?u=' + embed), {}, {});
  assert.equal(response.status, 200);
  assert.deepEqual(calls.map(call => call.url), [initial, final]);
  assert.ok(calls.every(call => call.redirect === 'manual'));
  const playlistText = await response.text();
  const lines = playlistText.split('\n').filter(line => line && !line.startsWith('#'));
  assert.equal(lines.length, 1);
  const proxied = new URL(lines[0]);
  assert.equal(Buffer.from(proxied.searchParams.get('u'), 'base64url').toString(),
    'https://stardima-s7.stardima.com.im/redirected/segment.ts');
  const rewrittenAttributeUris = [...playlistText.matchAll(/URI="([^"]+)"/g)].map(([, uri]) => {
    const rewritten = new URL(uri);
    return Buffer.from(rewritten.searchParams.get('u'), 'base64url').toString();
  });
  assert.deepEqual(rewrittenAttributeUris, [
    'https://stardima-s7.stardima.com.im/redirected/audio/track.m3u8',
    'https://stardima-s7.stardima.com.im/keys/session.key',
    'https://stardima-s7.stardima.com.im/redirected/init.mp4',
  ], 'HLS audio, AES key, and initialization-map URIs must be rewritten relative to the final playlist URL');

  calls.length = 0;
  mode = 'file';
  const ranged = await context.module.exports.fetch(new Request('https://addon.example/proxy/embed?u=' + embed, {
    headers: { Range: 'bytes=0-3' },
  }), {}, {});
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get('content-range'), 'bytes 0-3/50');
  assert.deepEqual(calls.map(call => call.url), [mediaInitial, mediaFinal]);
  assert.ok(calls.every(call => call.redirect === 'manual'));
  assert.ok(calls.every(call => call.range === 'bytes=0-3'));
});

test('Proxy failures never log or return signed playback URLs', async () => {
  const { default: worker } = await import('../worker-addon.js?proxy-log-redaction-test');
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  const logs = [];
  const secret = 'token=private-signed-value';
  const target = `https://stardima-s7.stardima.com.im/media/episode.mp4?${secret}`;
  globalThis.fetch = async () => { throw new Error('upstream failed for ' + target); };
  console.error = (...args) => logs.push(args);
  try {
    const encoded = Buffer.from(target).toString('base64url');
    const response = await worker.fetch(new Request('https://addon.example/proxy?u=' + encoded), {}, {});
    const body = await response.text();
    assert.equal(response.status, 502);
    assert.ok(!body.includes(secret) && !body.includes(target), 'The client error must not expose signed URLs');
    const logText = JSON.stringify(logs);
    assert.ok(!logText.includes(secret) && !logText.includes(target), 'Logs must not contain signed URLs or their encoded query');
    assert.match(logText, /stardima-s7\.stardima\.com\.im/, 'Safe host-only context is retained for diagnosis');
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalError;
  }
});

test('Empty transient metadata is retried instead of being cached on the detail route', async () => {
  const { request, stats } = routerFixture({ emptyFirst: true, noFamily: true });
  const first = await request('/meta/series/stardima:show.json');
  assert.equal(first.meta.videos.length, 0);
  const retry = await request('/meta/series/stardima:show.json');
  assert.equal(retry.meta.videos.length, 2);
  assert.equal(stats().metaCalls, 2);
});


test('Simultaneous stream requests share metadata and server discovery', async () => {
  const { request, stats } = routerFixture();
  const replies = await Promise.all([
    request('/stream/series/stardima:show:101.json'),
    request('/stream/series/stardima:show:101.json'),
  ]);
  assert.equal(stats().metaCalls, 1);
  assert.equal(stats().serverCalls, 2, 'Discover each of the two editions once, not once per viewer');
  assert.deepEqual(replies[0], replies[1]);
});

test('Direct and cloud transport retain the same source group for cold next episodes', async () => {
  const { request } = routerFixture();
  const result = await request('/stream/series/stardima:show:101.json');
  const direct = result.streams.find(s => s.url?.startsWith('https://host.example/101'));
  const cloud = result.streams.find(s => s.url?.includes('/proxy/embed?'));
  assert.equal(direct.behaviorHints.bingeGroup, cloud.behaviorHints.bingeGroup);
});

test('Permitted wrappers cannot resolve arbitrary inner domains', async () => {
  const { default: worker } = await import('../worker-addon.js');
  const wrapper = 'https://iimag.top/embed2/?id=' + encodeURIComponent('http://127.0.0.1/private');
  const token = Buffer.from(wrapper).toString('base64url');
  const response = await worker.fetch(new Request('https://addon.example/proxy/embed?u=' + token), {}, {});
  assert.equal(response.status, 403);
  const resolveResponse = await worker.fetch(new Request('https://addon.example/resolve/' + encodeURIComponent(wrapper)), {}, {});
  assert.equal(resolveResponse.status, 403);
});

test('Lulustream iimag wrapper normalizes to the player alias and rewrites HLS', async () => {
  const { default: worker } = await import('../worker-addon.js');
  const originalFetch = globalThis.fetch;
  const calls = [];
  const player = 'https://lulustream.com/e/qzo743fgg29c';
  const alias = 'https://luplaylu.com/e/qzo743fgg29c';
  const media = 'https://ab12.tnmr.org/hls/master.m3u8';
  globalThis.fetch = async (url, options) => {
    url = String(url);
    calls.push({ url, headers: options.headers });
    if (url === alias) return new Response(`<script>file="${media}"</script>`);
    if (url === media) return new Response(`#EXTM3U
#EXTINF:10,
chunk.ts
#EXT-X-ENDLIST`, {
      headers: { 'content-type': 'application/vnd.apple.mpegurl' },
    });
    throw new Error('Unexpected upstream fetch ' + url);
  };
  try {
    const wrapper = 'https://iimag.top/embed2/?id=' + encodeURIComponent(player);
    const token = Buffer.from(wrapper).toString('base64url');
    const response = await worker.fetch(new Request('https://addon.example/proxy/embed.m3u8?u=' + token), {}, {});
    assert.equal(response.status, 200, await response.clone().text());
    assert.match(response.headers.get('content-type'), /mpegurl/i);
    const playlist = await response.text();
    assert.match(playlist, /#EXTM3U/);
    assert.ok(playlist.includes('https://addon.example/proxy?u='));
    assert.deepEqual(calls.map(call => call.url), [alias, media]);
    for (const call of calls) {
      assert.equal(headerValue(call.headers, 'referer'), 'https://lulustream.com/');
      assert.equal(headerValue(call.headers, 'origin'), 'https://lulustream.com');
    }
  } finally { globalThis.fetch = originalFetch; }
});
