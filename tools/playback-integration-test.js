import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const asyncTools = require('../src/lib/async-tools.js');
const safeFetch = require('../src/lib/safe-fetch.js');
const relayHandler = require('../src/lib/relay-handler.js');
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
  const list = [{ name: 'slow', embedUrl: 'https://host.example.net/slow' }, { name: 'fast', embedUrl: 'https://host.example.net/fast' }];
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
  const list = [{ name: 'slow', embedUrl: 'https://host.example.net/budget' }];
  try {
    const result = await asyncTools.withTimeout(resolver.orderServers(list, {
      verifyBudget: 20, waitUntil: p => jobs.push(p),
    }), 300, null);
    assert.ok(result);
    assert.equal(resolver.serverHealth(result[0]), 'unknown');
  } finally { gate.resolve(); await Promise.all(jobs); }
});

test('Unmeasured post-Relay hosts have no stale static ranking; current episode probes move verified sources up', async () => {
  const resolver = resolverFixture({
    resolve: async url => ({ url: url.includes('working') ? 'https://cdn.example.net/working.mp4' : 'https://cdn.example.net/down.mp4', type: 'mp4' }),
    probe: async url => String(url).includes('/working.mp4'),
  });
  const servers = [
    { name: 'Streamhg', embedUrl: 'https://streamhg.com/e/1' },
    { name: 'Uqload', embedUrl: 'https://uqload.vc/embed-1.html' },
    { name: 'Lulustream', embedUrl: 'https://lulustream.com/e/1' },
    { name: 'Mixdrop', embedUrl: 'https://mixdrop.co/e/1' },
  ];
  assert.deepEqual(servers.map(server => resolver.hostRank(server)), [0, 0, 0, 0]);
  assert.deepEqual((await resolver.orderServers(servers, { probe: false })).map(server => server.name),
    ['Streamhg', 'Uqload', 'Lulustream', 'Mixdrop'], 'Unknown providers preserve source order until measured');
  const samples = [
    { name: 'Streamhg', embedUrl: 'https://streamhg.com/e/down' },
    { name: 'Mixdrop', embedUrl: 'https://mixdrop.co/e/working' },
  ];
  const jobs = [];
  const measured = await resolver.orderServers(samples, {
    maxProbe: 2, verifyBudget: 500, waitUntil: promise => jobs.push(promise),
  });
  await Promise.all(jobs);
  assert.equal(measured[0].name, 'Mixdrop', 'The current episode-level byte probe outranks the unverified source');
});

test('Ordering probe skips Uqload entirely; direct resolver owns its one embed fetch', async () => {
  let resolves = 0;
  const resolver = resolverFixture({
    resolve: async url => { resolves++; return { url: url + '/video.mp4', type: 'mp4' }; },
  });
  const uqload = { name: 'Uqload', embedUrl: 'https://uqload.vc/embed-episode.html' };
  const other = { name: 'Mixdrop', embedUrl: 'https://mixdrop.co/e/1' };
  const jobs = [];
  await resolver.orderServers([uqload, other], { waitUntil: p => jobs.push(p) });
  await Promise.all(jobs);
  assert.equal(resolves, 1, 'Only the non-Uqload host is probed; no duplicate Uqload embed fetch');
  assert.equal(resolver.serverHealth(uqload), 'unknown');
  assert.equal(resolver.serverResolved(uqload), null);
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
  seasonExplicit = true, omitEpisode = false, failMetaSlugs = [], searchResults = [], cinemetaName = null } = {}) {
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
    structuredClone, setTimeout, clearTimeout, TextEncoder, TextDecoder, btoa, atob, crypto: globalThis.crypto, console,
    fetch: async (url) => String(url).includes('cinemeta-live')
      ? new Response(JSON.stringify(cinemetaName ? { meta: { name: cinemetaName } } : {}), { headers: { 'content-type': 'application/json' } })
      : new Response('{}', { headers: { 'content-type': 'application/json' } }),
    require(name) {
      if (name === './lib/async-tools') return asyncTools;
      if (name === './lib/safe-fetch') return {
        ...safeFetch,
        fetchAllowed: (target, opts, ms) => safeFetch.fetchAllowed(target, opts, ms, context.fetch || globalThis.fetch),
      };
      if (name === './lib/stardima') return { ...stardima, BASE: 'https://source.example', getJson: async () => ({ videos: [] }),
        searchCatalog: async () => searchResults,
        getMovieMeta: async slug => { if (failMetaSlugs.includes(slug)) throw new Error('gone'); return { name: 'فيلم الاختبار', type: 'movie', slug }; },
        getSeriesMeta: async slug => {
        metaCalls++; await delay(5);
        if (failMetaSlugs.includes(slug)) throw new Error('gone');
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
            : /lulustream|luplaylu/i.test(serverName)
              ? 'https://lulustream.com/e/' + ep
              : 'https://host.example.net/' + ep;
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
        resolveHost: async url => /uqload/i.test(url)
          ? { url: uqloadResolvedUrl, type: 'hls', referer: 'https://uqload.vc/' } : null,
        mediaRequestHeaders: hosts.mediaRequestHeaders,
      };
      if (name === './lib/direct-resolve') return require('../src/lib/direct-resolve.js');
      throw new Error(name);
    },
  });
  const source = fs.readFileSync(new URL('../src/worker-router.js', import.meta.url), 'utf8')
    .replace('/*__INDEX__*/{}', JSON.stringify(index));
  vm.runInContext(source, context);
  const fetchResponse = async (path, env = {}) => context.module.exports.fetch(
    new Request('https://addon.example' + path), env, { waitUntil() {} },
  );
  const request = async (path, env = {}) => {
    const response = await fetchResponse(path, env);
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  return { request, fetchResponse, stats: () => ({ metaCalls, serverCalls, peak }) };
}

test('Health reports private Relay configuration as a boolean without exposing the secret', async () => {
  const { request, fetchResponse } = routerFixture();
  const secret = 'health-check-relay-secret-with-more-than-32-bytes';
  const configuredResponse = await fetchResponse('/health', {
    STARDIMA_PROXY_SECRET: secret,
    STARDIMA_RELAY_URL: 'https://relay.example.com',
  });
  assert.equal(configuredResponse.headers.get('cache-control'), 'no-store');
  const configured = await configuredResponse.json();
  assert.equal(configured.privateRelayConfigured, true);
  assert.ok(!JSON.stringify(configured).includes(secret));
  const disabled = await request('/health', { STARDIMA_RELAY_URL: 'https://relay.example.com' });
  assert.equal(disabled.privateRelayConfigured, false);
});

test('Full stream route puts direct Stardima links first, keeps cloud fallbacks, and appends eligible Dima backup', async () => {
  const { request, stats } = routerFixture();
  // A /meta visit populates raw metadata without letting its rewritten public IDs corrupt playback.
  const detail = await request('/meta/series/stardima:show.json');
  assert.equal(detail.meta.videos[0].seasonExplicit, undefined, 'Internal season provenance is not exposed in public metadata');
  const one = await request('/stream/series/stardima:show:101.json');
  const two = await request('/stream/series/stardima:show:102.json');
  assert.equal(stats().metaCalls, 1, 'Reuse raw metadata from the detail screen and next episode');
  assert.equal(stats().peak, 2, 'Both editions should fetch concurrently');
  assert.equal(one.streams.length, 7, 'Two Stardima direct/proxy/external triples and one eligible Dima backup');
  assert.equal(one.streams[0].url, 'https://host.example.net/101.mp4');
  assert.ok(one.streams[0].name.includes('مباشر'));
  assert.ok(one.streams[1].url.startsWith('https://host.example.net/201'), 'Second Stardima direct stream follows before either cloud fallback');
  assert.ok(one.streams[2].url.startsWith('https://addon.example/proxy/embed?'), 'Cloud fallback follows the successful direct links');
  const dima = one.streams.find(s => s.name === 'ديما تون · مباشر — خيار احتياطي');
  assert.ok(dima, 'Eligible Dima backup is present');
  assert.equal(dima.url, 'https://media.example/test-1.mp4');
  assert.ok(one.streams.slice(-2).every(s => s.externalUrl), 'External-open rows are last-resort');
  for (let i = 0; i < one.streams.length; i++) {
    if (one.streams[i].externalUrl) continue;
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
    assert.equal(result.streams.length, 6, JSON.stringify(options));
    assert.ok(result.streams[0].url.startsWith('https://host.example.net/101'),
      'Without an eligible mapping and both exact coordinates, the usual Stardima source stays first');
    assert.ok(!result.streams.some(stream => stream.name === 'ديما تون · مباشر — خيار احتياطي'), JSON.stringify(options));
  }
});

test('Stardima outages retain an eligible Dima backup; login/pending notices remain honest', async () => {
  for (const status of ['offline', 'empty', 'blocked', 'pending']) {
    const { request } = routerFixture({ status });
    const result = await request('/stream/series/stardima:show:101.json');
    assert.ok(result.streams.some(s => s.name === 'ديما تون · مباشر — خيار احتياطي'), status);
    assert.equal(result.streams[0].name, 'ديما تون · مباشر — خيار احتياطي', 'If Stardima offers nothing playable, Dima is the remaining backup');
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
  const lulu = result.streams.filter(s => /lulustream/i.test(s.name || '') && !s.externalUrl);
  assert.equal(lulu.length, 4, 'Both editions expose verified direct and cloud in-app choices');
  for (const stream of lulu) {
    assert.ok(stream.url, 'Nuvio needs a media URL, not an external web page');
    assert.equal(stream.externalUrl, undefined);
    assert.ok(!stream.title.includes('قد لا يعمل'));
  }
  assert.ok(lulu[0].name.includes('مباشر'), 'A successfully resolved direct HLS URL precedes the cloud fallback');
  const direct = lulu.find(stream => stream.name.includes('مباشر'));
  assert.equal(direct.url, 'https://ab12.tnmr.org/hls/master.m3u8');
  assert.equal(direct.behaviorHints.proxyHeaders.request.Referer, 'https://lulustream.com/');
  assert.equal(direct.behaviorHints.proxyHeaders.request.Origin, 'https://lulustream.com');
  const cloud = lulu.find(stream => stream.name.includes('سحابي'));
  assert.ok(cloud, 'An in-app cloud fallback remains available after the direct option');
  assert.match(cloud.url, /^https:\/\/addon\.example\/proxy\/embed\.m3u8\?/);
  assert.ok(lulu.indexOf(direct) < lulu.indexOf(cloud));
});

test('Configured Deno Relay adds a signed Lulustream fallback ahead of the Cloudflare proxy when probes fail', async () => {
  const { request } = routerFixture({ serverName: 'Lulustream', serverHealthValue: 'bad' });
  const secret = 'integration-test-shared-secret-with-more-than-32-bytes';
  const result = await request('/stream/series/stardima:show:101.json', {
    STARDIMA_PROXY_SECRET: secret,
    STARDIMA_RELAY_URL: 'https://relay.example.com',
  });
  const lulu = result.streams.filter(stream => /lulustream/i.test(stream.name || ''));
  const relay = lulu[0];
  assert.ok(relay && relay.name.includes('Relay'));
  const url = new URL(relay.url);
  assert.equal(url.origin, 'https://relay.example.com');
  assert.equal(url.pathname, '/relay/v1/embed');
  const ticket = url.searchParams.get('t');
  assert.ok(ticket);
  const claims = JSON.parse(Buffer.from(ticket.split('.')[0], 'base64url').toString('utf8'));
  assert.equal(claims.kind, 'relay-embed');
  assert.equal(claims.embed, 'https://lulustream.com/e/101');
  assert.ok(!ticket.includes(secret), 'The shared secret never appears in the ticket URL');
  assert.ok(lulu.some(stream => /^https:\/\/addon\.example\/proxy\/embed\.m3u8\?/.test(stream.url)),
    'Keep the existing Cloudflare path as a fallback after the Deno Relay option');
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

test('Unverified Uqload offers a header-bearing direct URL before its external fallback when resolution succeeds', async () => {
  for (const serverHealthValue of ['bad', 'unknown']) {
    const { request } = routerFixture({ serverName: 'Uqload', serverHealthValue });
    const result = await request('/stream/series/stardima:show:101.json');
    const uqload = result.streams.filter(s => /uqload/i.test(s.name || ''));
    const direct = uqload.filter(s => s.url && /مباشر/.test(s.name || ''));
    const cloud = uqload.filter(s => s.url && /سحابي/.test(s.name || ''));
    const external = uqload.filter(s => s.externalUrl);
    assert.equal(direct.length, 2, 'Try a fresh direct Uqload URL for both editions, even if the Worker probe is inconclusive');
    assert.equal(cloud.length, 2, 'Keep the scoped Worker proxy route as the next fallback');
    assert.equal(external.length, 2, 'Keep the official Uqload player as a final external fallback');
    for (const stream of direct) {
      assert.equal(stream.url, 'https://strm2.uqload.vc/hls2/episode/master.m3u8?token=fixture');
      assert.match(stream.name, /مباشر مع الترويسات/);
      assert.equal(stream.behaviorHints.proxyHeaders.request.Referer, 'https://uqload.vc/');
      assert.equal(stream.behaviorHints.proxyHeaders.request.Origin, 'https://uqload.vc');
      assert.ok(!stream.url.includes('/taunt/promo/'));
    }
    for (const stream of external) {
      assert.equal(stream.url, undefined);
      assert.match(stream.externalUrl, /^https:\/\/uqload\.vc\/embed-(101|201)\.html$/);
    }
    const dima = result.streams.findIndex(s => s.name === 'ديما تون · مباشر — خيار احتياطي');
    assert.ok(dima > result.streams.indexOf(direct[0]), 'Dima is a backup after successful Stardima direct links');
    assert.ok(direct.every(stream => result.streams.indexOf(stream) < dima));
    assert.ok(cloud.every(stream => /^https:\/\/addon\.example\/proxy\/embed\?/.test(stream.url)));
    assert.ok(cloud.every(stream => result.streams.indexOf(stream) < dima), 'Dima follows Stardima cloud fallbacks too');
  }
});

test('Configured Uqload Relay is exposed even when edge health is good, without the broken Cloudflare-only row', async () => {
  const { request } = routerFixture({ serverName: 'Uqload', serverHealthValue: 'ok' });
  const secret = 'healthy-edge-relay-secret-with-more-than-32-bytes';
  const result = await request('/stream/series/stardima:show:101.json', {
    STARDIMA_PROXY_SECRET: secret,
    STARDIMA_RELAY_URL: 'https://relay.example.net',
  });
  const uqload = result.streams.filter(stream => /uqload/i.test(stream.name || ''));
  const relayRows = uqload.filter(stream => stream.url && new URL(stream.url).pathname === '/relay/v1/embed');
  const cloudRows = uqload.filter(stream => {
    if (!stream.url) return false;
    const url = new URL(stream.url);
    return url.origin === 'https://addon.example' && url.pathname === '/proxy/embed'
      && url.searchParams.get('cf') === '1';
  });
  assert.equal(relayRows.length, 2, 'The signed Relay path is independent of the Worker probe result');
  assert.equal(cloudRows.length, 0, 'Cloudflare-edge Uqload 404s in production; Relay replaces that row');
  for (const stream of relayRows) {
    const claims = JSON.parse(Buffer.from(new URL(stream.url).searchParams.get('t').split('.')[0], 'base64url').toString());
    assert.equal(claims.kind, 'relay-embed');
    assert.match(claims.embed, /^https:\/\/uqload\.vc\/embed-(101|201)\.html$/);
    assert.ok(!stream.url.includes(secret));
  }
});

test('Uqload promo paths are never offered as direct streams', async () => {
  const { request } = routerFixture({
    serverName: 'Uqload', serverHealthValue: 'bad',
    uqloadResolvedUrl: 'https://strm1.uqload.vc/taunt/promo/master.m3u8',
  });
  const result = await request('/stream/series/stardima:show:101.json');
  const uqload = result.streams.filter(s => /uqload/i.test(s.name || ''));
  assert.equal(uqload.filter(s => s.url && /مباشر/.test(s.name || '')).length, 0, 'Reject the promotional HLS source');
  assert.equal(uqload.filter(s => s.url && /سحابي/.test(s.name || '')).length, 2, 'Retain the scoped Worker proxy fallback');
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


test('Lulustream HLS proxy preserves canonical headers and follows dynamic redirects across signed media hops', async () => {
  const { default: worker } = await import('../worker-addon.js');
  const originalFetch = globalThis.fetch;
  const embed = 'https://lulustream.com/e/qzo743fgg29c';
  const player = 'https://luplaylu.com/e/qzo743fgg29c';
  const master = 'https://ab12.tnmr.org/hls/master.m3u8?sig=fixture';
  const reportedMaster = 'https://master-edge.rotated.example.net/hls/master.m3u8?sig=runtime';
  const finalMaster = 'https://master-edge.rotated.example.net/hls/final.m3u8?sig=final';
  const segment = 'https://ab12.tnmr.org/hls/segment-00001.ts?sig=fixture';
  const redirectedSegment = 'https://segment-edge.rotated.example.org/hls/segment-00001.ts?sig=rotated';
  const env = { STARDIMA_PROXY_SECRET: 'lulustream-worker-scope-test-shared-secret-over-32-bytes' };
  const requests = [];
  globalThis.fetch = async (input, options = {}) => {
    const url = String(input);
    requests.push({ url, headers: options.headers, redirect: options.redirect });
    if (url === player) return new Response(`<script>file="${master}"</script>`);
    if (url === master) {
      const response = new Response(null, { status: 302, headers: { location: 'final.m3u8?sig=final' } });
      Object.defineProperty(response, 'url', { value: reportedMaster });
      return response;
    }
    if (url === finalMaster) return new Response(
      `#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\n${segment}\n#EXT-X-ENDLIST\n`,
      { headers: { 'content-type': 'application/vnd.apple.mpegurl' } },
    );
    if (url === segment) return new Response(null, { status: 302, headers: { location: redirectedSegment } });
    if (url === redirectedSegment) return new Response(new Uint8Array(376).fill(0x47), {
      headers: { 'content-type': 'video/mp2t' },
    });
    throw new Error('Unexpected fetch ' + url);
  };
  try {
    const token = Buffer.from(embed).toString('base64url');
    const response = await worker.fetch(new Request('https://addon.example/proxy/embed.m3u8?u=' + token), env, {});
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /mpegurl/i);
    const playlist = await response.text();
    const proxiedSegment = playlist.split(/\r?\n/).find(line => line.startsWith('https://addon.example/proxy?'));
    assert.ok(proxiedSegment, 'The HLS segment must be an in-app media URL');
    assert.ok(new URL(proxiedSegment).searchParams.get('s'), 'The segment URL is signed and target-scoped');
    const media = await worker.fetch(new Request(proxiedSegment), env, {});
    assert.equal(media.status, 200);
    assert.equal(media.headers.get('content-type'), 'video/mp2t');
    assert.equal((await media.arrayBuffer()).byteLength, 376);
    assert.ok(!requests.some(row => row.url === embed), 'Resolve through luplaylu.com instead of the unusable canonical upload host');
    assert.deepEqual(requests.map(row => row.url).filter(url => [player, master, finalMaster, segment, redirectedSegment].includes(url)),
      [player, master, finalMaster, segment, redirectedSegment], 'The reported and explicit dynamic CDN hops are all followed');
    for (const url of [player, master, finalMaster, segment, redirectedSegment]) {
      const request = requests.find(row => row.url === url);
      assert.ok(request, 'Expected upstream request to ' + new URL(url).hostname);
      assert.equal(headerValue(request.headers, 'referer'), 'https://lulustream.com/');
      assert.equal(headerValue(request.headers, 'origin'), 'https://lulustream.com');
      assert.equal(request.redirect, 'manual');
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

test('Dynamic CDN URLs extracted from an allowed embed are signed, scope-limited, and never an open proxy', async () => {
  const { default: worker } = await import('../worker-addon.js');
  const originalFetch = globalThis.fetch;
  const secret = 'worker-relay-test-shared-secret-longer-than-32-bytes';
  const embed = 'https://mixdrop.co/e/dynamic-cdn';
  const privateEmbed = 'https://mixdrop.co/e/private-segment';
  const master = 'https://media-edge.dynamic-cdn.example.net/hls/master.m3u8?sig=playlist';
  const segment = 'https://chunk-77.segment-cdn.example.org/hls/chunk.ts?sig=segment';
  const runtimeRedirect = 'https://rotated-88.edge-dynamic.example.com/hls/chunk.ts?sig=rotated-1';
  const secondRedirect = 'https://rotated-99.edge-dynamic.example.org/hls/chunk.ts?sig=rotated-2';
  const finalSegment = 'https://segment-31.new-cdn.example.io/hls/chunk.ts?sig=rotated-3';
  const requests = [];
  let privateManifest = false;
  globalThis.fetch = async (input, options = {}) => {
    const url = String(input);
    requests.push({ url, headers: options.headers, redirect: options.redirect });
    if (url === embed || url === privateEmbed) return new Response(`<script>file="${master}"</script>`);
    if (url === master) return new Response(privateManifest
      ? '#EXTM3U\n#EXTINF:6,\nhttps://127.0.0.1/private.ts\n'
      : `#EXTM3U\n#EXTINF:6,\n${segment}\n#EXT-X-ENDLIST\n`, {
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      });
    if (url === segment) {
      // Some edge runtimes report the rotated CDN in response.url even though the
      // request used manual redirects. Keep validating and following later hops.
      const response = new Response(null, { status: 302, headers: { location: secondRedirect } });
      Object.defineProperty(response, 'url', { value: runtimeRedirect });
      return response;
    }
    if (url === secondRedirect) return new Response(null, { status: 307, headers: { location: finalSegment } });
    if (url === finalSegment) return new Response(new Uint8Array([0x47, 1, 2, 3]), { headers: { 'content-type': 'video/mp2t' } });
    throw new Error('Unexpected CDN request to ' + new URL(url).hostname);
  };
  const env = { STARDIMA_PROXY_SECRET: secret };
  try {
    const embed64 = Buffer.from(embed).toString('base64url');
    const playlistResponse = await worker.fetch(new Request(
      `https://addon.example/proxy/embed.m3u8?u=${embed64}`,
    ), env, {});
    assert.equal(playlistResponse.status, 200);
    const playlist = await playlistResponse.text();
    const scopedUrl = playlist.split(/\r?\n/).find(line => line.startsWith('https://addon.example/proxy?'));
    assert.ok(scopedUrl, 'The extracted CDN segment is rewritten to the add-on proxy');
    const scoped = new URL(scopedUrl);
    assert.ok(scoped.searchParams.get('s'), 'The dynamic target has a short-lived HMAC ticket');
    assert.ok(!scopedUrl.includes(secret), 'Shared secret is never included in the media URL');

    const mediaResponse = await worker.fetch(new Request(scopedUrl), env, {});
    assert.equal(mediaResponse.status, 200);
    assert.equal(mediaResponse.headers.get('content-type'), 'video/mp2t');
    assert.deepEqual(Array.from(new Uint8Array(await mediaResponse.arrayBuffer())), [0x47, 1, 2, 3]);
    const mediaRequest = requests.find(call => call.url === segment);
    assert.ok(mediaRequest);
    assert.equal(mediaRequest.redirect, 'manual');
    const mediaHops = requests.filter(call => [segment, secondRedirect, finalSegment].includes(call.url));
    assert.deepEqual(mediaHops.map(call => call.url), [segment, secondRedirect, finalSegment],
      'Signed media follows each dynamically allowlisted CDN hop after the initial target');
    assert.ok(mediaHops.every(call => call.redirect === 'manual'));

    const beforeForgery = requests.length;
    const forged = new URL(scopedUrl);
    forged.searchParams.set('s', scoped.searchParams.get('s') + 'forged');
    const forgedResponse = await worker.fetch(new Request(forged), env, {});
    assert.equal(forgedResponse.status, 403);
    assert.equal(requests.length, beforeForgery, 'An invalid ticket never reaches an upstream host');

    const openTarget = Buffer.from(segment).toString('base64url');
    const openResponse = await worker.fetch(new Request(`https://addon.example/proxy?u=${openTarget}`), env, {});
    assert.equal(openResponse.status, 403, 'Dynamic CDN hosts require a signed target ticket');
    assert.equal(requests.length, beforeForgery);

    privateManifest = true;
    const private64 = Buffer.from(privateEmbed).toString('base64url');
    const privateResponse = await worker.fetch(new Request(
      `https://addon.example/proxy/embed.m3u8?u=${private64}`,
    ), env, {});
    assert.equal(privateResponse.status, 503, 'Private IP media URIs are rejected from HLS playlists');
    assert.ok(!requests.some(call => call.url.startsWith('https://127.0.0.1/')));
  } finally { globalThis.fetch = originalFetch; }
});

test('Cloudflare Worker and Deno Relay share tickets; Uqload resolve returns real HLS and media stays on Relay', async () => {
  const { default: worker } = await import('../worker-addon.js');
  const originalFetch = globalThis.fetch;
  const secret = 'cross-service-hmac-shared-secret-longer-than-32-bytes';
  const relayOrigin = 'https://relay.example.net';
  const embed = 'https://uqload.vc/embed-22hj3yn68pjn.html';
  const master = 'https://uqload-cdn.asset-example.net/hls/master.m3u8?signature=real';
  const segment = 'https://uqload-segments.asset-example.org/hls/chunk-0001.ts?signature=segment';
  const upstream = [];
  globalThis.fetch = async (input, options = {}) => {
    const url = String(input);
    if (url.startsWith(relayOrigin + '/relay/v1/')) {
      return relayHandler.handleRelayRequest(new Request(url, options), secret);
    }
    upstream.push({ url, headers: options.headers, redirect: options.redirect });
    if (url === embed) return new Response(`<script>file="${master}"</script>`);
    if (url === master) return new Response(`#EXTM3U\n#EXTINF:6,\n${segment}\n#EXT-X-ENDLIST\n`, {
      headers: { 'content-type': 'application/vnd.apple.mpegurl' },
    });
    if (url === segment) return new Response(new Uint8Array([0x47, 8, 9]), { headers: { 'content-type': 'video/mp2t' } });
    throw new Error('Unexpected Uqload upstream ' + new URL(url).hostname);
  };
  const env = { STARDIMA_PROXY_SECRET: secret, STARDIMA_RELAY_URL: relayOrigin };
  try {
    const resolvePath = `/resolve/${encodeURIComponent(embed)}`;
    const resolvedResponse = await worker.fetch(new Request('https://addon.example' + resolvePath), env, {});
    assert.equal(resolvedResponse.status, 200);
    const resolved = await resolvedResponse.json();
    assert.equal(resolved.type, 'hls');
    assert.equal(resolved.url, master);
    assert.ok(!resolved.url.includes('/taunt/promo/'));

    const embed64 = Buffer.from(embed).toString('base64url');
    const redirect = await worker.fetch(new Request(
      `https://addon.example/proxy/embed.m3u8?u=${embed64}`,
    ), env, {});
    assert.equal(redirect.status, 307);
    const location = redirect.headers.get('location');
    assert.ok(location && location.startsWith(relayOrigin + '/relay/v1/embed?t='));
    assert.ok(!location.includes(secret));

    const cloudOnly = await worker.fetch(new Request(
      `https://addon.example/proxy/embed.m3u8?u=${embed64}&cf=1`,
    ), env, {});
    assert.equal(cloudOnly.status, 200, 'cf=1 keeps the Cloudflare proxy available as an independent fallback');
    const cloudPlaylist = await cloudOnly.text();
    assert.match(cloudPlaylist, /https:\/\/addon\.example\/proxy\?u=/);
    assert.ok(!cloudPlaylist.includes(relayOrigin + '/relay/v1/media'));

    const playlistResponse = await relayHandler.handleRelayRequest(new Request(location), secret);
    assert.equal(playlistResponse.status, 200);
    const playlist = await playlistResponse.text();
    const relaySegmentUrl = playlist.split(/\r?\n/).find(line => line.startsWith(relayOrigin + '/relay/v1/media?t='));
    assert.ok(relaySegmentUrl, 'Relay rewrites HLS segment links to its own signed media endpoint');
    const mediaResponse = await relayHandler.handleRelayRequest(new Request(relaySegmentUrl), secret);
    assert.equal(mediaResponse.status, 200);
    assert.equal((await mediaResponse.arrayBuffer()).byteLength, 3);
    assert.ok(upstream.every(call => call.redirect === 'manual'));
    assert.equal(upstream.find(call => call.url === segment).headers.get('referer'), 'https://uqload.vc/');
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
        resolveHost: async embedUrl => ({ url: mode === 'hls' ? initial : mediaInitial, type: mode === 'hls' ? 'hls' : 'file', referer: embedUrl }),
        mediaRequestHeaders: hosts.mediaRequestHeaders,
      };
      if (name === './lib/async-tools') return asyncTools;
      if (name === './lib/direct-resolve') return require('../src/lib/direct-resolve.js');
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
  const direct = result.streams.find(s => s.url?.startsWith('https://host.example.net/101'));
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

test('Meta falls back to upstream search when the catalog slug died', async () => {
  const { request } = routerFixture({
    failMetaSlugs: ['show'],
    searchResults: [{ type: 'series', slug: 'copy', title: 'مسلسل الاختبار' }],
  });
  const result = await request('/meta/series/stardima:show.json');
  assert.equal(result.meta.name, 'مسلسل الاختبار');
  assert.ok(result.meta.videos.length >= 2, 'episodes come from the current slug');
});

test('Unknown IMDb id resolves by Cinemeta title to our slug', async () => {
  const { request } = routerFixture({
    cinemetaName: 'مسلسل الاختبار',
    searchResults: [],
  });
  const result = await request('/meta/series/tt9999999.json');
  assert.equal(result.meta.id, 'tt9999999');
  assert.ok(result.meta.videos.length >= 2);
  const streams = await request('/stream/series/tt9999999:1:1.json');
  assert.ok(streams.streams.length >= 1, 'stream route resolves the same unknown id');
});

const { createDirectResolver } = require('../src/lib/direct-resolve.js');

test('Direct resolver: front budget returns fast, background fills 10m cache', async () => {
  const gate = deferred();
  let relayCalls = 0;
  const stored = new Map();
  const direct = createDirectResolver({
    frontBudgetMs: 30,
    resolveViaRelay: async () => { relayCalls++; await gate.promise; return { url: 'https://strm1.uqload.vc/v/master.m3u8', type: 'hls', referer: 'https://uqload.vc/' }; },
    resolveHost: async () => { throw new Error('host egress must not run after relay success'); },
    store: {
      get: async key => stored.get(key) || null,
      put: async (key, value) => { stored.set(key, value); },
    },
  });
  const background = [];
  const ctx = { waitUntil: p => background.push(p) };
  const embed = 'https://uqload.vc/embed-front.html';
  const first = await direct.resolveFront(embed, {}, ctx);
  assert.equal(first, null, 'Front budget expires without blocking the stream response');
  assert.equal(background.length, 1, 'Resolution continues under ctx.waitUntil');
  // Concurrent request shares the same flight, no second embed fetch.
  const second = await direct.resolveFront(embed, {}, ctx);
  assert.equal(second, null);
  assert.equal(relayCalls, 1, 'Single-flight: one embed fetch for concurrent requests');
  gate.resolve();
  await Promise.all(background);
  assert.equal(stored.size, 1, 'Background success is written to the cache store');
  const third = await direct.resolveFront(embed, {}, ctx);
  assert.equal(third.url, 'https://strm1.uqload.vc/v/master.m3u8', 'Next request leads with cached direct');
  assert.equal(relayCalls, 1, 'Cache hit performs no new embed fetch');
});

test('Direct resolver: failures cool down 90s escalating to 120s, promo rejected', async () => {
  let clock = 1000000;
  let calls = 0;
  const direct = createDirectResolver({
    now: () => clock,
    resolveViaRelay: async () => { calls++; return { url: 'https://strm1.uqload.vc/taunt/promo/master.m3u8', type: 'hls' }; },
    resolveHost: async () => { calls++; return null; },
  });
  const embed = 'https://uqload.vc/embed-cool.html';
  assert.equal(await direct.resolveBackground(embed, {}), null);
  assert.equal(calls, 2, 'Relay then host egress, sequentially');
  clock += 60 * 1000;
  assert.equal(await direct.resolveBackground(embed, {}), null);
  assert.equal(calls, 2, 'Inside 90s cooldown no embed fetch happens');
  clock += 31 * 1000; // 91s after failure
  assert.equal(await direct.resolveBackground(embed, {}), null);
  assert.equal(calls, 4, 'After cooldown one retry is allowed');
  clock += 100 * 1000; // second cooldown is 105s
  assert.equal(await direct.resolveBackground(embed, {}), null);
  assert.equal(calls, 4, 'Escalated cooldown still blocks at 100s');
  clock += 21 * 1000; // 121s after second failure, past the 120s cap
  assert.equal(await direct.resolveBackground(embed, {}), null);
  assert.equal(calls, 6, 'Retry allowed after escalated cooldown');
});
