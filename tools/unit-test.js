import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);
const pkg = require('../package.json');

const stardima = require('../src/lib/stardima.js');
const hosts = require('../src/lib/hosts.js');
const unpacker = require('../src/lib/unpacker.js');

test('Arabic Title Normalization (normTitle)', () => {
  assert.equal(stardima.normTitle('أَبْطَالُ الدِّيجِيتَالِ'), 'ابطال الديجيتال');
  assert.equal(stardima.normTitle('المُحَقِّقُ كُونَان'), 'المحقق كونان');
  assert.equal(stardima.normTitle('مُغَامَرَاتٌ شَيِّقَةٌ'), 'مغامرات شيقه');
  assert.equal(stardima.normTitle('إِلَى الأَبَدِ'), 'الي الابد');
  assert.equal(stardima.normTitle('  سبيستون  '), 'سبيستون');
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
  assert.match(manifest.logo, /logo\.svg/);
  assert.match(manifest.background, /background\.svg/);
  const catalogIds = manifest.catalogs.map(c => c.id);
  assert.ok(catalogIds.includes('stardima-new'));
  assert.ok(catalogIds.includes('stardima-spacetoon'));
  assert.ok(catalogIds.includes('stardima-classic'));
  assert.equal(manifest.catalogs[0].id, 'stardima-new');
  assert.match(manifest.catalogs[0].name, /أحدث المسلسلات/);

  // Test /logo.svg endpoint
  const logoReq = new Request('http://localhost:7000/logo.svg');
  const logoRes = await worker.fetch(logoReq, {}, { waitUntil: () => {} });
  assert.equal(logoRes.status, 200);
  assert.equal(logoRes.headers.get('content-type'), 'image/svg+xml');
  const logoText = await logoRes.text();
  assert.match(logoText, /<svg/);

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
    assert.ok(!digimon.poster.endsWith('/logo.svg'), 'Known series uses exact-title cached artwork rather than a mismatched edition');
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

test('Dima backup requires exact mapped season and episode', async () => {
  const fs = await import('node:fs');
  const vm = await import('node:vm');
  const source = fs.readFileSync(path.join(__dirname, '../src/worker-router.js'), 'utf8');
  const start = source.indexOf('function dimaEpisode(');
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
  ]) assert.equal(context.dimaEpisode(slug, season, episode), null);
  const stream = context.dimaStreams('mapped', 2, 1)[0];
  assert.equal(stream.name, 'ديما تون — احتياطي');
  assert.ok(!stream.name.includes('✓'));
  assert.ok(source.includes('const finalStreams = [...directFast, ...cloudFallback, ...jcFirst, ...direct];'),
    'Primary sources must precede Dima backup');
});

test('Media probe rejects error pages and verifies HLS media bytes', async () => {
  const { probeMedia } = require('../src/lib/media-probe.js');
  const original = globalThis.fetch;
  const mp4 = new Uint8Array(24); mp4.set([102, 116, 121, 112], 4);
  const run = async (responses) => {
    let calls = 0;
    globalThis.fetch = async (url, opts) => {
      assert.equal(opts.headers.Range, 'bytes=0-65535');
      const entry = responses[calls++];
      assert.ok(entry, 'Probe must have a bounded request count');
      if (entry.url) assert.equal(url, entry.url);
      return new Response(entry.body, { status: entry.status || 200 });
    };
    return probeMedia('https://video.example/start', { timeout: 100 });
  };
  try {
    assert.equal(await run([{ body: '<html>Access denied</html>' }]), false);
    assert.equal(await run([{ body: '' }]), false);
    assert.equal(await run([{ body: mp4, status: 403 }]), false);
    assert.equal(await run([{ body: mp4, status: 206 }]), true);
    assert.equal(await run([
      { body: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\nchild.m3u8' },
      { url: 'https://video.example/child.m3u8', body: '#EXTM3U\n#EXTINF:10,\nchunk.mp4' },
      { url: 'https://video.example/chunk.mp4', body: mp4 },
    ]), true);
    assert.equal(await run([
      { body: '#EXTM3U\n#EXTINF:10,\nchunk.ts' },
      { body: '<html>Expired token</html>' },
    ]), false);
    assert.equal(await run([{ body: '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key"\nchunk.ts' }]), false);
    globalThis.fetch = async () => { throw new Error('network failure'); };
    assert.equal(await probeMedia('https://video.example/start'), false);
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
      };
      if (name === './media-probe') return { probeMedia: async () => true };
      if (name === './async-tools') return require('../src/lib/async-tools.js');
      throw new Error(name);
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/lib/resolver.js'), 'utf8'), context);
  const resolver = context.module.exports;
  const first = { embedUrl: 'https://host.example/episode-one', name: 'test' };
  const second = { embedUrl: 'https://host.example/episode-two', name: 'test' };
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

test('Dima presentation fixes names without changing episode identity or backup eligibility', async () => {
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
    const { metas } = await get('/catalog/series/stardima-all.json', 'Nuvio');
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
      assert.ok(!metas.some(m => m.id === key), 'Existing mapped backup must not duplicate its primary card');
      assert.ok((await get('/meta/series/' + key + '.json')).meta.videos.length, 'Old ID stays available');
    }
    for (const w of library.works.filter(w => w.legacy)) {
      assert.ok(!metas.some(m => m.id === 'dimanative-' + w.id), 'URL-proven legacy group must not duplicate its existing card');
    }
  } finally { globalThis.fetch = original; }
});
