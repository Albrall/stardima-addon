import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const asyncTools = require('../src/lib/async-tools.js');
const stardima = require('../src/lib/stardima.js');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

function resolverFixture({ probe = async () => true, resolve = async url => ({ url: url + '/video.mp4' }), fetch } = {}) {
  const context = vm.createContext({
    module: { exports: {} }, Date, URL, AbortController, AbortSignal, setTimeout, clearTimeout, fetch,
    require(name) {
      if (name === './stardima') return { BASE: 'https://source.example' };
      if (name === './hosts') return { UA: 'test', unwrapEmbed: u => u, resolveHost: resolve };
      if (name === './media-probe') return { probeMedia: probe };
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

test('Hyperwatching discovery is concurrent, stable and skips pending uploads', async () => {
  const gate = deferred(); let started = 0;
  const servers = Array.from({ length: 5 }, (_, id) => ({ id, name: 'server-' + id, status: id === 4 ? 'processing' : 'completed' }));
  const props = JSON.stringify({ props: { video: { hashid: 'test', servers } } }).replace(/"/g, '&quot;');
  const resolver = resolverFixture({ fetch: async url => {
    if (url.endsWith('/watch/test')) return new Response(`<div data-page="${props}"></div>`);
    started++;
    await gate.promise;
    return new Response(JSON.stringify({ watch_url: 'https://host.example/' + /server\/(\d+)/.exec(url)[1] }));
  } });
  const request = resolver.getHyperwatchingServers('https://embed.example/watch/test');
  await delay(10);
  assert.equal(started, 4, 'Four ready servers should start before any completes');
  gate.resolve();
  const result = await request;
  assert.equal(result.pending, 1);
  assert.deepEqual(Array.from(result.servers, s => s.name), ['server-0', 'server-1', 'server-2', 'server-3']);
});

function routerFixture({ status = 'ok', emptyFirst = false, noFamily = false } = {}) {
  let metaCalls = 0, serverCalls = 0, active = 0, peak = 0;
  const family = { sec: 'series', members: [{ slug: 'show', label: 'مدبلج' }, { slug: 'copy', label: 'نسخة أخرى' }] };
  const index = {
    series: { items: [['show', 'مسلسل الاختبار', '', '2000'], ['copy', 'مسلسل الاختبار', '', '2000']] },
    movies: { items: [] },
    families: { families: { show: family }, memberOf: { show: 'show', copy: 'show' }, epMap: { show: {
      '1:1': [['show', '101'], ['copy', '201']], '1:2': [['show', '102'], ['copy', '202']],
    } } },
    dima: { series: [{ n: 'مسلسل الاختبار', parts: [{ p: 1, f: 'test', b: 'https://media.example/', e: [1, 2] }] }], map: { show: 0 }, playbackMap: { show: 0 } },
  };
  if (noFamily) index.families = {};
  const context = vm.createContext({
    module: { exports: {} }, Date, URL, Request, Response, Headers, AbortSignal, AbortController,
    structuredClone, setTimeout, clearTimeout, TextEncoder, TextDecoder, btoa, atob, console,
    require(name) {
      if (name === './lib/async-tools') return asyncTools;
      if (name === './lib/stardima') return { ...stardima, BASE: 'https://source.example', getSeriesMeta: async slug => {
        metaCalls++; await delay(5);
        if (emptyFirst && metaCalls === 1) return { name: 'مسلسل الاختبار', videos: [] };
        return { name: 'مسلسل الاختبار', type: 'series', videos: [1, 2].map(n => ({
          id: 'series:' + slug + ':' + (100 + n), episodeId: String(100 + n), season: 1, episode: n,
        })) };
      } };
      if (name === './lib/resolver') return {
        getServers: async ep => {
          serverCalls++; active++; peak = Math.max(peak, active); await delay(10); active--;
          if (status === 'offline') throw new Error('network error');
          if (status === 'empty') return { servers: [] };
          if (status === 'blocked') return { blocked: true, reason: 'login_required' };
          if (status === 'pending') return { servers: [], pending: 1 };
          return { servers: [{ name: 'test', embedUrl: 'https://host.example/' + ep }] };
        },
        orderServers: async list => list, serverHealth: () => 'ok',
        serverResolved: srv => ({ url: srv.embedUrl + '.mp4' }),
      };
      if (name === './lib/hosts') return { UA: 'test', unwrapEmbed: url => url };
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

test('Full stream route parallelizes editions, preserves source priority and next-episode hints', async () => {
  const { request, stats } = routerFixture();
  // A /meta visit populates raw metadata without letting its rewritten public IDs corrupt playback.
  await request('/meta/series/stardima:show.json');
  const one = await request('/stream/series/stardima:show:101.json');
  const two = await request('/stream/series/stardima:show:102.json');
  assert.equal(stats().metaCalls, 1, 'Reuse raw metadata from the detail screen and next episode');
  assert.equal(stats().peak, 2, 'Both editions should fetch concurrently');
  assert.equal(one.streams.length, 5, 'Two primary direct/proxy pairs and one Dima backup');
  assert.equal(one.streams.at(-1).name, 'ديما تون — احتياطي');
  assert.ok(one.streams[0].url.startsWith('https://host.example/101'));
  for (let i = 0; i < one.streams.length; i++) {
    assert.equal(one.streams[i].behaviorHints.bingeGroup, two.streams[i].behaviorHints.bingeGroup);
    assert.ok(one.streams[i].behaviorHints.filename.endsWith('S01E01.mp4'));
    assert.ok(two.streams[i].behaviorHints.filename.endsWith('S01E02.mp4'));
  }
});

test('Source outage/empty responses keep a valid backup; login/pending notices remain honest', async () => {
  for (const status of ['offline', 'empty', 'blocked', 'pending']) {
    const { request } = routerFixture({ status });
    const result = await request('/stream/series/stardima:show:101.json');
    assert.ok(result.streams.some(s => s.name === 'ديما تون — احتياطي'), status);
    if (status === 'blocked' || status === 'pending') {
      const info = result.streams.find(s => s.externalUrl);
      assert.ok(info);
      assert.equal(info.url, undefined);
    }
  }
});

test('Range proxy forwards seeking headers and preserves partial-content response', async () => {
  const { default: worker } = await import('../worker-addon.js');
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    assert.equal(url, 'https://video.tmdb.org/test.mp4');
    assert.equal(options.headers.Range, 'bytes=1024-2047');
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
