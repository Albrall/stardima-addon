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
    assert.ok(digimon.poster.startsWith('https://image.tmdb.org/'), 'Known series uses its actual cached artwork');
    const digimonMeta = await request(`/meta/series/${digimon.id}.json`);
    assert.equal(digimonMeta.meta.poster, digimon.poster, 'Detail and catalog artwork agree');
    const second = await request('/catalog/series/dimatoon/skip=100.json');
    assert.equal(second.metas.length, dima.series.length - 100);
    assert.equal(new Set([...first.metas, ...second.metas].map(x => x.id)).size, dima.series.length);
    const source = dima.series.find(s => s.parts.some(p => p.p > 1));
    const id = 'dimatoon-' + source.parts[0].f;
    const { meta } = await request(`/meta/series/${id}.json`);
    assert.equal(meta.name, source.n);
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
