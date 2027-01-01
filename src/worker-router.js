/* Stardima Add-on — Cloudflare Worker bundle (self-contained, no deps)
 * Catalogs are served from an embedded, alphabetically-sorted index (built by
 * build-index.js) merged with a live fetch of the newest listing pages, so new
 * releases appear in their correct alphabetical position within ~15 minutes. */
const {
  BASE, getJson, videoToItem, getSeriesMeta, getMovieMeta, getEpisodeLink,
  searchCatalog, compactPoster, decodePoster, byTitleAr, normTitle,
} = require('./lib/stardima');
const { getServers, getMovieServers, orderServers, serverHealth, serverResolved } = require('./lib/resolver');
const { resolveHost, unwrapEmbed, UA, mediaRequestHeaders } = require('./lib/hosts');
const {
  isPermittedHost, isAllowedProxyUrl, isSafePublicHttpsUrl, fetchAllowed, readResponseText, readResponseJson,
} = require('./lib/safe-fetch');
const { withTimeout, mapLimit, LruCache } = require('./lib/async-tools');
const { createDirectResolver } = require('./lib/direct-resolve');

const NAME = 'كرتون زمان';
// Historical probes after the move off Cloudflare (2026-10-12), on Deno Deploy:
//   Mixdrop  ✓ MP4 on one sample; Uqload ✓ HLS after unwrapping its wrapper
//   Streamhg/Savefiles failed on the tested samples (not a host-wide verdict)
// The latest live Lulustream sample returned CDN HTTP 403 across canonical,
// alias and no-Origin/Referer requests. Keep host ranking neutral; provide a signed
// Deno Relay fallback and promote only sources that pass a fresh episode byte probe.
const DEAD_FROM_EDGE = null;
const VERSION = '3.11.0';
const ID = 'community.stardima';
const CHUNK_SIZE = 450; // items per chunked catalog
const CATALOG_PAGE_SIZE = 100;
// 'single'  = two long catalogs (all series, all movies) — one list, nothing to navigate
// 'chunked' = 450-item shelves (stardima-s1..s6, stardima-m1..m4)
// A specific install can pin a mode: {url}/manifest.json?mode=chunked
const CATALOG_MODE_DEFAULT = 'single';
// Keep external search within Nuvio's documented 3-second target; the embedded
// index remains available when the upstream stalls or blocks the Worker.
const SEARCH_UPSTREAM_BUDGET_MS = 1200;
function catalogMode(url) {
  const v = (url && url.searchParams && url.searchParams.get('mode')) || '';
  if (v === 'chunked' || v === 'single') return v;
  return CATALOG_MODE_DEFAULT;
}

// Replaced at build time by build-worker.js with catalog-index.min.json
const INDEX = /*__INDEX__*/{};

// Works we could tie to an IMDb id (src/build-ids.js). A linked work is published
// under its IMDb id, because that is the id Stremio clients use to put the streams of
// every addon that knows the title on one page. Everything else keeps our own ids.
const IDS = {};
// The external table is a compact "slug=base36IMDbNumber" string; unpack it once.
for (const row of String(/*__IDS__*/'').split(',')) {
  const at = row.lastIndexOf('=');
  if (at > 0) {
    const packed = row.slice(at + 1);
    const width = Number(packed[0]) || 7; // preserves leading zeroes in old IMDb ids
    IDS[row.slice(0, at)] = 'tt' + String(parseInt(packed.slice(1), 36)).padStart(width, '0');
  }
}
// Store only forward tables in the bundle; reverse them once at startup.
const IDS_REV = {};
for (const k in IDS) IDS_REV[IDS[k]] = k;
// TMDB table entries are packed as localKey=t|m + base36 id.
const TMDB = {}, TMDB_REV = {};
for (const row of String(/*__TMDB__*/'').split(',')) {
  const at = row.lastIndexOf('=');
  if (at <= 0) continue;
  const key = row.slice(0, at), packed = row.slice(at + 1);
  const media = packed[0] === 'm' ? 'movie' : 'tv';
  const id = String(parseInt(packed.slice(1), 36));
  TMDB[key] = { media, id };
  TMDB_REV[media + '/' + id] = key;
}
function tmdbPublicId(key) { const x = TMDB[key]; return x ? 'tmdb:' + x.id : null; }
function publicId(slug) { return IDS[slug] || tmdbPublicId(slug) || 'stardima:' + slug; }
function publicKey(key) { return IDS[key] || tmdbPublicId(key) || key; }       // jcartoon keys
// IMDb/TMDB id (with optional :season:episode tail) -> our key, or null.
function externalKeyArg(idArg, type) {
  const imdb = /^(tt\d+)(?::(\d+):(\d+))?$/.exec(idArg || '');
  if (imdb) {
    const k = IDS_REV[imdb[1]];
    return k ? k + (imdb[2] ? ':' + imdb[2] + ':' + imdb[3] : '') : null;
  }
  const tmdb = /^tmdb:(\d+)(?::(\d+):(\d+))?$/.exec(idArg || '');
  if (tmdb) {
    const media = type === 'movie' ? 'movie' : 'tv';
    const k = TMDB_REV[media + '/' + tmdb[1]];
    return k ? k + (tmdb[2] ? ':' + tmdb[2] + ':' + tmdb[3] : '') : null;
  }
  return idArg;
}
// Unknown external ids (alternate IMDb ids from other catalogs, stale mappings
// after the upstream redesign) resolve by title: Cinemeta names the work, then
// the embedded index / live upstream search finds our slug for it.
async function resolveUnknownExternal(idArg, type) {
  const imdb = /^(tt\d+)(?::(\d+):(\d+))?$/.exec(idArg || '');
  if (!imdb) return null;
  const ck = 'extTitle:' + type + ':' + imdb[1];
  const hit = _cache.get(ck);
  if (hit && Date.now() - hit.t < 30 * 60 * 1000) {
    return hit.v ? hit.v + (imdb[2] ? ':' + imdb[2] + ':' + imdb[3] : '') : null;
  }
  let slug = null;
  // Cinemeta sometimes files a work under the other type (or with no name
  // under the requested type); try both before giving up.
  for (const t of [type, type === 'movie' ? 'series' : 'movie']) {
    if (slug) break;
    try {
      const r = await fetchT('https://cinemeta-live.strem.io/meta/' + t + '/' + imdb[1] + '.json',
        { headers: { Accept: 'application/json' } }, 3500);
      const j = r.ok ? await r.json().catch(() => null) : null;
      const name = j && j.meta && (j.meta.name || j.meta.title);
      if (name) slug = await slugByTitle(name, type) || await slugByTitle(name, t);
    } catch (e) { /* unknown id stays unknown */ }
  }
  _cache.set(ck, { t: Date.now(), v: slug });
  return slug ? slug + (imdb[2] ? ':' + imdb[2] + ':' + imdb[3] : '') : null;
}
// Title variants for matching across catalogs: punctuation/space collapse,
// season/part suffixes (Arabic + English), parentheticals, year suffixes.
function titleVariants(title) {
  const base = normTitle(title).replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  const out = new Set([base]);
  const strip = (x) => x
    .replace(/\b(season|part|series)\s*\d+\b/g, ' ')
    .replace(/(الموسم|الجزء|الحلقه|حلقه)\s*\d+/g, ' ')
    .replace(/\b(19|20)\d{2}\b/g, ' ')
    .replace(/\s+/g, ' ').trim();
  out.add(strip(base));
  out.add(strip(base.replace(/\([^)]*\)/g, ' ')));
  return [...out].filter(Boolean);
}
async function slugByTitle(title, type, excludeSlug = null) {
  const wants = titleVariants(title);
  const want = wants[0] || '';
  if (!want) return null;
  const rows = indexRows().filter(r => r.type === type && r.slug !== excludeSlug)
    .map(r => ({ ...r, vs: titleVariants(r.title) }));
  const exact = rows.find(r => r.vs.some(v => wants.includes(v)));
  if (exact) return exact.slug;
  try {
    const found = await withTimeout(searchCatalog(title), 3500, []);
    const cands = (found || []).filter(x => x.type === type && x.slug && x.slug !== excludeSlug);
    const scored = cands.map(x => ({ x, vs: titleVariants(x.title) }))
      .filter(({ vs }) => vs.some(v => wants.some(w => v === w || v.includes(w) || w.includes(v))));
    if (scored.length) return scored[0].x.slug;
  } catch (e) { /* fall through */ }
  const contains = rows.filter(r => r.vs.some(v => wants.some(w => v.includes(w) || w.includes(v))));
  return contains.length === 1 ? contains[0].slug : null;
}
// A catalog slug whose upstream page died/renamed: search upstream by the
// catalog title and retry with the current slug for the same work.
async function metaWithSlugFallback(slug, type) {
  const load = async (sl) => {
    try {
      const m = type === 'series' ? await streamSeriesMeta(sl) : await getMovieMeta(sl);
      return m || null;
    } catch (e) { return null; }
  };
  const first = await load(slug);
  // A live slug with transiently empty episodes is returned as-is (and not
  // cached by the caller) so the next visit retries; only a slug that fails
  // to load at all is treated as dead and searched for under its title.
  if (first) return first;
  const row = indexRows().find(r => r.slug === slug && r.type === type)
    || indexRows().find(r => r.slug === slug);
  if (!row) return null;
  const alt = await slugByTitle(row.title, type, slug);
  if (!alt || alt === slug) return null;
  return load(alt);
}
// season/episode -> the upload that actually holds that episode, the same way the
// episode list is built, so tapping episode 5 of 12 always lands on episode 5.
async function resolveEpisodeId(slug, season, episode) {
  const fm = familyOf(slug);
  const spine = fm ? fm.primary : slug;
  const epMap = fm ? ((INDEX.families.epMap || {})[fm.primary] || {}) : {};
  let meta = null;
  try { meta = await streamSeriesMeta(spine); } catch (e) { return null; }
  const key = season + ':' + episode;
  const own = new Map();
  for (const v of (meta && meta.videos) || []) own.set((v.season || 1) + ':' + (v.episode || 1), v);
  const v = own.get(key);
  if (v) return { slug: spine, epId: v.episodeId || String(v.id || '').split(':').pop() };
  const list = epMap[key] || [];
  const pick = list.find((x) => x[0] !== spine) || list[0];
  return pick ? { slug: pick[0], epId: pick[1] } : null;
}
async function firstEpisodeId(slug) {
  let meta = null;
  try { meta = await streamSeriesMeta(slug); } catch (e) { return null; }
  const v = ((meta && meta.videos) || [])[0];
  return v ? { slug, epId: v.episodeId || String(v.id || '').split(':').pop() } : null;
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

// ---- helpers --------------------------------------------------------------
function json(obj, status = 200, cacheControl = 'public, max-age=300') {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': cacheControl, ...CORS_HEADERS },
  });
}
function safeTargetHost(value) {
  try { return new URL(String(value || '')).hostname.toLowerCase() || 'unknown'; }
  catch (e) { return 'invalid-target'; }
}
function safeErrorName(error) {
  const name = error && typeof error.name === 'string' ? error.name : 'Error';
  return /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(name) ? name : 'Error';
}
function safeRouteLabel(value) {
  try {
    const first = new URL(String(value || '')).pathname.split('/').filter(Boolean)[0] || 'root';
    return /^[A-Za-z0-9_-]{1,32}$/.test(first) ? '/' + first : '/other';
  } catch (e) { return '/invalid'; }
}
function catalogOffset(extras) {
  const parsed = Number.parseInt(extras && extras.skip, 10);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
}
function notFound() { return json({ metas: [], meta: null, streams: [] }, 404); }
function slugFromUrl(url) {
  if (!url) return '';
  const p = String(url).split('/').filter(Boolean);
  return p[p.length - 1] || '';
}
function keyOf(id) { return /^stardima-m/.test(id || '') ? 'movies' : 'series'; }
function epOfKey(key) { return key === 'movies' ? 'aflam' : 'mosalsalat'; }
function chunkOf(id) { const m = /(\d+)$/.exec(id || ''); return m ? parseInt(m[1], 10) : 1; }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function arabicNum(n) { return String(n).replace(/\d/g, (d) => '٠١٢٣٤٥٦٧٨٩'[d]); }

// Worker-safe base64url (no Buffer in Workers)
function b64url(str) {
  const bytes = new TextEncoder().encode(str || '');
  let bin = ''; for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64url(str) {
  const b = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b + '='.repeat((4 - (b.length % 4)) % 4));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}
function b64urlBytes(bytes) {
  let bin = ''; for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function routeTokenSignature(payload, secret) {
  if (!secret || !globalThis.crypto?.subtle) throw new Error('proxy signing secret unavailable');
  const key = await globalThis.crypto.subtle.importKey(
    'raw', new TextEncoder().encode(String(secret)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  return b64urlBytes(new Uint8Array(await globalThis.crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload))));
}
async function signRouteToken(claims, secret, ttlSeconds = 3600) {
  const payload = b64url(JSON.stringify({ v: 1, ...claims, exp: Math.floor(Date.now() / 1000) + ttlSeconds }));
  return payload + '.' + await routeTokenSignature(payload, secret);
}
function equalConstantTime(left, right) {
  const a = String(left || ''), b = String(right || '');
  let diff = a.length ^ b.length;
  const limit = Math.max(a.length, b.length);
  for (let i = 0; i < limit; i++) diff |= (a.charCodeAt(i % (a.length || 1)) || 0) ^ (b.charCodeAt(i % (b.length || 1)) || 0);
  return diff === 0;
}
async function verifyRouteToken(token, secret, kind) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
    const expected = await routeTokenSignature(parts[0], secret);
    if (!equalConstantTime(expected, parts[1])) return null;
    const claims = JSON.parse(unb64url(parts[0]));
    const now = Math.floor(Date.now() / 1000);
    if (!claims || claims.v !== 1 || claims.kind !== kind || !Number.isSafeInteger(claims.exp)
        || claims.exp <= now || claims.exp > now + 2 * 60 * 60) return null;
    return claims;
  } catch (e) { return null; }
}
function normalizedMediaUrl(value) {
  try {
    const parsed = new URL(String(value || ''));
    parsed.hash = '';
    return parsed.href;
  } catch (e) { return null; }
}
async function proxiedRawScoped(origin, targetUrl, referer, secret) {
  const target = normalizedMediaUrl(targetUrl);
  if (!target || !isSafePublicHttpsUrl(target)) throw new Error('unsafe media host');
  if (!secret) {
    if (!isAllowedProxyUrl(target)) throw new Error('dynamic media proxy signing is not configured');
    return proxiedRaw(origin, target, referer);
  }
  const token = await signRouteToken({ kind: 'proxy-media', target, referer: String(referer || '') }, secret);
  return `${origin}/proxy?u=${b64url(target)}&r=${b64url(referer || '')}&s=${encodeURIComponent(token)}`;
}
async function rewriteM3u8Scoped(playlistText, playlistUrl, referer, origin, secret) {
  const lines = String(playlistText).split(/\r?\n/);
  const out = [];
  for (let line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') && !/URI="[^"]+"/.test(line)) { out.push(line); continue; }
    if (trimmed.startsWith('#')) {
      const matches = [...line.matchAll(/URI="([^"]+)"/g)];
      let cursor = 0, rewritten = '';
      for (const match of matches) {
        rewritten += line.slice(cursor, match.index);
        const target = new URL(match[1], playlistUrl).href;
        rewritten += `URI="${await proxiedRawScoped(origin, target, referer, secret)}"`;
        cursor = match.index + match[0].length;
      }
      out.push(rewritten + line.slice(cursor));
    } else out.push(await proxiedRawScoped(origin, new URL(trimmed, playlistUrl).href, referer, secret));
  }
  return out.join('\n');
}
async function fetchT(target, opts, ms) {
  try { return await fetch(target, { ...opts, signal: AbortSignal.timeout(ms || 15000) }); }
  catch (e) { throw e; }
}
function proxiedRaw(origin, targetUrl, referer) {
  return `${origin}/proxy?u=${b64url(targetUrl)}&r=${b64url(referer || '')}`;
}
// Rewrite an m3u8 playlist so every URI routes back through this Worker.
// Keep all renditions by default so the player can adapt to the user's network;
// clients that explicitly want the highest rendition can request `?q=best`.
function forceBestVariant(playlistText) {
  const lines = String(playlistText).split(/\r?\n/);
  const blocks = [];
  let pending = null;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t.startsWith('#EXT-X-STREAM-INF')) { pending = { start: i, attrs: t }; continue; }
    if (pending && t && !t.startsWith('#')) {
      const res = /RESOLUTION=(\d+)x(\d+)/.exec(pending.attrs);
      const bw = /BANDWIDTH=(\d+)/.exec(pending.attrs);
      blocks.push({ start: pending.start, end: i, h: res ? Number(res[2]) : 0, kbps: bw ? Number(bw[1]) : 0 });
      pending = null;
    }
  }
  if (blocks.length < 2) return null; // single rendition (or a media playlist): nothing to pick
  // Only pick between real video renditions — a master of audio-only tracks has nothing to choose.
  if (!blocks.some((b) => b.h > 0)) return null;
  let best = blocks[0];
  for (const b of blocks) if (b.h > best.h || (b.h === best.h && b.kbps > best.kbps)) best = b;
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t.startsWith('#EXT-X-STREAM-INF') || (t && !t.startsWith('#'))) {
      if (i >= best.start && i <= best.end) out.push(lines[i]);
      continue;
    }
    out.push(lines[i]);
  }
  return out.join('\n');
}
function rewriteM3u8(playlistText, playlistUrl, referer, origin) {
  const lines = String(playlistText).split(/\r?\n/);
  const out = [];
  for (let line of lines) {
    const trimmed = line.trim();
    if (!trimmed) { out.push(line); continue; }
    if (trimmed.startsWith('#')) {
      out.push(line.replace(/URI="([^"]+)"/g, (m, uri) => `URI="${proxiedRaw(origin, new URL(uri, playlistUrl).href, referer)}"`));
      continue;
    }
    out.push(proxiedRaw(origin, new URL(trimmed, playlistUrl).href, referer));
  }
  return out.join('\n');
}
function playlistResponse(text) {
  return new Response(text, { headers: { 'Content-Type': 'application/vnd.apple.mpegurl', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store', ...CORS_HEADERS } });
}
function textResponse(t, status) {
  return new Response(t, { status: status || 200, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...CORS_HEADERS } });
}
function passthrough(up, req) {
  const h = new Headers();
  ['content-type', 'content-length', 'accept-ranges', 'content-range'].forEach((k) => { const v = up.headers.get(k); if (v) h.set(k, v); });
  h.set('Access-Control-Allow-Origin', '*');
  h.set('Cache-Control', 'no-store');
  return new Response(up.body, { status: up.status, headers: h });
}
// episodeId from a Stremio id: 'series:<slug>:<epId>' | '<slug>:<epId>' | '<slug>'
async function episodeIdFor(type, id) {
  const parts = String(id || '').split(':');
  if (parts.length >= 2 && /^\d+$/.test(parts[parts.length - 1])) return parts[parts.length - 1];
  const slug = parts[parts.length - 1];
  if (!slug) return null;
  try {
    if (type === 'movie') {
      const m = await getMovieMeta(slug);
      return (m && m.movieEpisodeId) || null;
    }
    const m = await getSeriesMeta(slug);
    const v = (m && m.videos) || [];
    if (!v.length) return null;
    return v[0].episodeId || String(v[0].id).split(':').pop();
  } catch (e) { return null; }
}


// ---- genres: the site's categories + OUR derived tags --------------------
// Our tags come from build-ours.js (Arabic title + synopsis + year + the site's
// hand-curated collections). Options are merged by normalised label: where our
// tag and a site category share a name (e.g. 'أكشن'), one option matches BOTH.
// Only these of the site's own categories are surfaced as filters (owner's pick):
// جييم, سبيستون (+ إصدارات سبيستون), سبيس باور, mbc3. The rest stay in the data
// (they still boost our derived tags) but are not offered as separate options.
const SITE_KEEP = ['mbc3', 'sbyston', 'asdarat-sbyston', 'sbys-baor', 'aflam-gyym-jeem', 'krton-ntork'];
function siteGenreLabels() {
  const all = (((INDEX.genres || {}).labels) || []);
  return all.filter(([slug]) => SITE_KEEP.indexOf(slug) >= 0);
}
function ourGenreLabels() { return (((INDEX.ourGenres || {}).labels) || []); }

let _gmap = null;
function genreMap() {
  if (_gmap) return _gmap;
  const ours = ourGenreLabels();
  const allSite = (((INDEX.genres || {}).labels) || []);
  const site = allSite
    .map(([slug, label], i) => [slug, label, i])
    .filter(([slug]) => SITE_KEEP.indexOf(slug) >= 0);
  const options = [], sources = {}, usedSite = new Set();
  for (let i = 0; i < ours.length; i++) {
    const label = ours[i], n = normTitle(label);
    const list = [{ kind: 'our', i }];
    for (const [slug, slabel, sIdx] of site) {
      if (normTitle(slabel) === n) { list.push({ kind: 'site', i: sIdx }); usedSite.add(sIdx); }
    }
    options.push(label); sources[label] = list;
  }
  for (const [slug, slabel, sIdx] of site) {
    if (usedSite.has(sIdx)) continue;
    if (options.indexOf(slabel) >= 0) continue;
    options.push(slabel); sources[slabel] = [{ kind: 'site', i: sIdx }];
  }
  _gmap = { options, sources };
  return _gmap;
}
function genreOptions() { return genreMap().options; }

function genreBreakdown(slug) {
  const out = [];
  const seen = new Set();
  const add = (l) => { const n = normTitle(l); if (l && !seen.has(n)) { seen.add(n); out.push(l); } };
  const ourIdx = (((INDEX.ourGenres || {}).items) || {})[slug];
  if (ourIdx) for (const n of String(ourIdx).split(',')) add(ourGenreLabels()[+n]);
  const siteIdx = (((INDEX.genres || {}).items) || {})[slug];
  if (siteIdx) for (const n of String(siteIdx).split(',')) add((siteGenreLabels()[+n] || [])[1]);
  return out;
}

// Daily semantic recommendations. The tags behind these themes were inferred from
// titles, synopses, dates and curated collections by our trained genre classifier;
// ratings and resolution are deliberately not the deciding signal. A Riyadh-date
// seed makes the shelf change once a day without a database or a paid AI request.
const DAILY_THEMES = [
  { name: 'مغامرات وعوالم خيالية', tags: ['مغامرة', 'فانتازيا'] },
  { name: 'ألغاز وتحقيقات', tags: ['غموض وتحقيق', 'دراما'] },
  { name: 'فضاء وتقنية وروبوتات', tags: ['فضاء', 'خيال علمي', 'روبوتات'] },
  { name: 'ضحك ومغامرات خفيفة', tags: ['كوميدي', 'مغامرة'] },
  { name: 'رياضة وتحديات', tags: ['رياضة', 'دراما'] },
  { name: 'مدرسة وصداقة', tags: ['مدرسي', 'كوميدي'] },
  { name: 'حيوانات وقصص عائلية', tags: ['حيوانات', 'مغامرة'] },
  { name: 'أبطال ومعارك', tags: ['أكشن', 'مغامرة'] },
  { name: 'سيارات وسباقات', tags: ['سيارات', 'أكشن'] },
  { name: 'قراصنة ورحلات بحرية', tags: ['قراصنة', 'مغامرة'] },
  { name: 'نينجا وساموراي', tags: ['نينجا وساموراي', 'أكشن'] },
  { name: 'حكايات تاريخية', tags: ['تاريخي', 'دراما'] },
  { name: 'سحر وفانتازيا', tags: ['بنات السحر', 'فانتازيا'] },
  { name: 'كلاسيكيات تستحق العودة', tags: ['كلاسيكي (قبل 2000)', 'مغامرة'] },
];
function riyadhDay() {
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); }
  catch (e) { return new Date().toISOString().slice(0, 10); }
}
function stableHash(s) {
  let h = 2166136261;
  for (let i = 0; i < String(s).length; i++) { h ^= String(s).charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function dailyTheme() {
  const day = riyadhDay();
  return { day, theme: DAILY_THEMES[stableHash(day) % DAILY_THEMES.length] };
}
function dailyRecommendationItems(key, limit = 20) {
  const { day, theme } = dailyTheme();
  const rows = [];
  for (const it of (((INDEX[key] || {}).items) || [])) {
    if (isAlias(it[0])) continue;
    const ps = primarySlug(it[0]);
    const tags = genreBreakdown(ps);
    const semantic = theme.tags.reduce((n, t) => n + (tags.indexOf(t) >= 0 ? 1 : 0), 0);
    if (!semantic) continue;
    const primary = tags.indexOf(theme.tags[0]) >= 0 ? 1 : 0;
    // Semantic fit wins. The hash only varies equally fitting works from day to day.
    rows.push({ it, semantic, primary, shuffle: stableHash(day + '|' + key + '|' + ps) });
  }
  rows.sort((a, b) => b.semantic - a.semantic || b.primary - a.primary || a.shuffle - b.shuffle);
  const out = [], seenTitles = new Set();
  for (const row of rows) {
    const title = normTitle(row.it[1]);
    if (!title || seenTitles.has(title)) continue;
    seenTitles.add(title); out.push(row.it);
    if (out.length >= limit) break;
  }
  return out;
}
function genreMatches(slug, wanted) {
  const w = String(wanted || '').trim();
  if (!w) return true;
  const gm = genreMap();
  const nw = normTitle(w);
  let label = gm.options.indexOf(w) >= 0 ? w
    : gm.options.find((o) => normTitle(o) === nw)
    || gm.options.find((o) => normTitle(o).indexOf(nw) >= 0);
  if (!label) return false;
  for (const src of (gm.sources[label] || [])) {
    const table = src.kind === 'our' ? (INDEX.ourGenres || {}) : (INDEX.genres || {});
    const raw = (table.items || {})[slug];
    if (!raw) continue;
    if ((',' + String(raw) + ',').indexOf(',' + src.i + ',') >= 0) return true;
  }
  return false;
}

// ---- versions: duplicate uploads merged into one entry -------------------
function familyOf(slug) {
  const F = INDEX.families || {};
  if (F.families && F.families[slug]) return { primary: slug, fam: F.families[slug] };
  const p = F.memberOf && F.memberOf[slug];
  if (p && F.families && F.families[p]) return { primary: p, fam: F.families[p] };
  return null;
}
function langLabel(slug, title) {
  const t = String(title || '');
  if (/بالمصرية|اللهجة المصرية|دبلجة مصرية/i.test(t)) return '🇪🇬 مدبلج مصري';
  if (/سبيستون|مركز الزهرة/i.test(t)) return '🎙️ دبلجة فصحى (الزهرة)';
  const l = ((INDEX.families || {}).lang || {})[slug];
  return l === 'dub' ? '🎙️ مدبلج للعربية' : l === 'sub' ? '📝 مترجم للعربية' : '';
}
function primarySlug(slug) {
  const p = ((INDEX.families || {}).memberOf || {})[slug];
  return p || slug;
}
function isAlias(slug) {
  // memberOf maps every member (primary included, to itself) so lookups stay simple;
  // an alias is a member that is NOT the primary of its family.
  const m = (INDEX.families || {}).memberOf || {};
  return !!m[slug] && m[slug] !== slug;
}
// For a family member, find the episode id of the *same* episode (season:episode)
function memberEpisode(primary, memberSlug, season, episode) {
  const map = ((INDEX.families || {}).epMap || {})[primary];
  if (!map) return null;
  const list = map[season + ':' + episode] || [];
  const hit = list.find((x) => x[0] === memberSlug);
  return hit ? hit[1] : null;
}
function keyOfEpisode(primary, slug, epId) {
  const map = ((INDEX.families || {}).epMap || {})[primary];
  if (!map) return null;
  for (const k of Object.keys(map)) {
    for (const [s, id] of map[k]) if (s === slug && String(id) === String(epId)) return k;
  }
  return null;
}

// Raw metadata is shared safely across requests, but callers receive clones because
// /meta rewrites IDs and enriches the object. Never cache a failed/partial timeout.
const _streamMetaFlights = new Map();
const _streamServerFlights = new Map();
async function streamSeriesMeta(slug) {
  const key = 'rawSeries:' + slug;
  const hit = _cache.get(key);
  if (hit && Date.now() - hit.t < 5 * 60 * 1000) return structuredClone(hit.v);
  let flight = _streamMetaFlights.get(slug);
  if (!flight) {
    if (_streamMetaFlights.size >= 100) throw new Error('metadata busy');
    flight = (async () => {
      const meta = await withTimeout(getSeriesMeta(slug, { signal: AbortSignal.timeout(4500) }), 4600, null);
      if (!meta) throw new Error('metadata deadline');
      if (meta.videos && meta.videos.length) _cache.set(key, { t: Date.now(), v: meta });
      return meta;
    })().finally(() => _streamMetaFlights.delete(slug));
    _streamMetaFlights.set(slug, flight);
  }
  return structuredClone(await flight);
}

// ---- alphabetical catalog (embedded index + live newest pages) ------------
const MAX_CACHE_ENTRIES = 500;
const _cache = new LruCache(MAX_CACHE_ENTRIES);
const FRESH_TTL = 15 * 60 * 1000; // 15 min

async function fetchNewest(ep) {
  const hit = _cache.get('fresh:' + ep);
  if (hit && Date.now() - hit.t < FRESH_TTL) return hit.v;
  const out = [];
  for (const p of [1, 2, 3]) {
    try {
      const j = await getJson(`${BASE}/${ep}?page=${p}`);
      (j.videos || []).forEach(v => {
        const slug = slugFromUrl(v.url);
        if (slug) out.push([slug, (v.title || '').trim(), compactPoster(v.poster_url || v.poster), String(v.year || '')]);
      });
    } catch (e) { /* keep whatever we got */ }
    await sleep(80);
  }
  if (out.length) _cache.set('fresh:' + ep, { t: Date.now(), v: out });
  return out.length ? out : (hit ? hit.v : []);
}

// ---- search: live site results + instant match on the embedded index -----
let _rows = null;
function indexRows() {
  if (_rows) return _rows;
  _rows = [];
  for (const key of ['series', 'movies']) {
    const type = key === 'movies' ? 'movie' : 'series';
    for (const it of ((INDEX[key] || {}).items) || []) {
      _rows.push({ type, slug: it[0], title: it[1], poster: it[2], year: it[3], n: normTitle(it[1]) });
    }
  }
  return _rows;
}
// one edit is enough to fix the usual Arabic typos (كونا ↔ كونان, سندباد ↔ سند باد)
function withinOne(a, b) {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (a.length < b.length) j++;
    else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}
function searchIndex(q) {
  const nq = normTitle(q);
  if (nq.length < 2) return [];
  const out = [];
  const loose = [];
  const words = nq.split(' ').filter(Boolean);
  for (const r of indexRows()) {
    const i = r.n.indexOf(nq);
    if (i >= 0) {
      out.push({ id: r.type + ':' + r.slug, type: r.type, slug: r.slug, title: r.title,
        poster: decodePoster(r.poster) || undefined, year: r.year || undefined, contains: true });
      continue;
    }
    // typo tolerance: a word of the title within one edit of what was typed
    if (nq.length < 4 || loose.length >= 40) continue;
    const rw = r.n.split(' ').filter(Boolean);
    const near = words.length === 1
      ? rw.some((w) => withinOne(w, nq))
      : words.every((w) => rw.some((t) => withinOne(t, w)));
    if (near) loose.push({ id: r.type + ':' + r.slug, type: r.type, slug: r.slug, title: r.title,
      poster: decodePoster(r.poster) || undefined, year: r.year || undefined, fuzzy: true });
  }
  return out.concat(loose); // exact hits first, near-misses after
}
// Site results win when both know a title; the index adds everything the site
// search misses (odd spellings, long-tail titles, or the site being down).
function mergeSearch(site, q) {
  const out = new Map();
  for (const x of site || []) {
    const type = x.type || 'series';
    out.set(type + ':' + (x.slug || x.id), { ...x, type });
  }
  // the site's row for a work wins, but the local index knows whether the title really
  // contains what was typed — carry that flag over so ranking stays honest
  for (const x of searchIndex(q)) {
    const cur = out.get(x.id);
    if (!cur) { out.set(x.id, x); continue; }
    if (x.contains) cur.contains = true;
    else if (x.fuzzy && !cur.contains) cur.fuzzy = true;
    // Redesigned-site search cards can come back titled by their hash slug
    // with no poster; the embedded index knows the real name/artwork.
    if (!cur.title || cur.title === cur.slug || cur.title === x.slug) cur.title = x.title;
    if (!cur.poster && x.poster) cur.poster = x.poster;
    if (!cur.year && x.year) cur.year = x.year;
  }
  const nq = normTitle(q);
  const arr = [...out.values()];
  // rank: title starts with what was typed → contains it → plain site hit → near-miss
  for (const x of arr) x.q = x.fuzzy ? 3 : normTitle(x.title).startsWith(nq) ? 0 : x.contains ? 1 : 2;
  arr.sort((a, b) => a.q - b.q || byTitleAr(a.title, b.title));
  return arr.slice(0, 150);
}

async function newestShelf(key) {
  const items = await fetchNewest(epOfKey(key));
  const seen = new Set(); const out = [];
  for (const it of items) { if (seen.has(it[0])) continue; seen.add(it[0]); out.push(it); }
  return out;
}

async function sortedItems(key) {
  const ck = 'sorted:' + key;
  const hit = _cache.get(ck);
  if (hit && Date.now() - hit.t < FRESH_TTL) return hit.v;
  const base = ((INDEX[key] || {}).items) || [];
  const map = new Map();
  for (const it of base) map.set(it[0], it);
  for (const it of await fetchNewest(epOfKey(key))) map.set(it[0], it); // newest wins
  const arr = [...map.values()].sort((a, b) => byTitleAr(a[1], b[1]));
  _cache.set(ck, { t: Date.now(), v: arr });
  return arr;
}

function chunkCount(key) {
  const n = (((INDEX[key] || {}).items) || []).length;
  return Math.max(1, Math.ceil(n / CHUNK_SIZE));
}

// ---- jcartoon.top: a second source, all 1080p --------------------------------
// Their API signs a fresh HLS link per request, so nothing is cached here: the
// addon asks jcartoon for a link the moment you press play, exactly like the
// site does. Entries are single videos (films / specials), served as movie type.
// rating + overview come from the TMDB link-up (src/build-ratings.js). Inert until the
// file exists, so the add-on behaves exactly as before when there is nothing to show.
function rOf(id) {
  const it = INDEX.ratings && INDEX.ratings.items && INDEX.ratings.items[id];
  return it || null;
}
function ratingTag(v) { return v && v.vote ? '★' + v.vote : ''; }
const TMDB_IMG = 'https://image.tmdb.org/t/p/';
function artOf(r, size) { return r && r.poster ? TMDB_IMG + (size || 'w500') + r.poster : undefined; }
function backOf(r) { return r && r.backdrop ? TMDB_IMG + 'w1280' + r.backdrop : undefined; }

function qOf(slug) {
  const q = INDEX.quality && INDEX.quality.items && INDEX.quality.items[slug];
  return q && q.h ? q.h : 0;
}
function relInfo(year, h, r) {
  const bits = [];
  if (year) bits.push(String(year));
  if (h) bits.push(h + 'p');
  const tag = ratingTag(r);
  if (tag) bits.push(tag);
  return bits.length ? bits.join(' · ') : undefined;
}

// same idea as the build-time matcher: drop what the sites bolt onto a title
// ("المسلسل", "مترجم", punctuation), then compare — so "100 % ذئب" == "100% ذئب"
function keyTitle(t) {
  return normTitle(String(t || ''))
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\b(المسلسل|مسلسل|الفيلم|فيلم|movie|film|series|special|سبيشل|مترجم|مدبلج|كامل|كاملة)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Their "series" list hides films: anything holding exactly one video is a film, not a
// show, and it belongs in the movies catalogue (it stays playable through the same id).
function jcFilmLike(x) { return !!x && ((x.episodes || []).length <= 1); }

// Every jcartoon work that we do NOT already carry, as one card. Works we do carry get
// their 1080p copy interleaved into our own entry (jcFirst), so nothing appears twice.
function jcStandalone(kind) {
  const items = (((INDEX[kind === 'series' ? 'series' : 'movies'] || {}).items) || []);
  const titles = new Set(items.map((it) => keyTitle(it[1])));
  const jc = (INDEX.jcartoon) || {};
  const mapped = new Set();
  for (const m of [jc.smap || {}, jc.map || {}]) for (const k of Object.keys(m)) if (m[k] && m[k].id) mapped.add(m[k].id);
  const out = [], seen = new Set();
  const push = (x) => {
    if (!x || !x.id || mapped.has(x.id)) return;
    const k = keyTitle(x.title);
    if (!k || titles.has(k) || seen.has(k)) return; // duplicate of ours, or of itself
    seen.add(k); out.push(x);
  };
  if (kind === 'series') {
    for (const x of jcSeries()) if (!jcFilmLike(x)) push(x);
  } else {
    for (const x of jcMovies()) push(x);
    for (const x of jcSeries()) if (jcFilmLike(x)) push(x); // films listed as series
  }
  return out;
}
function jcCard(x, type) {
  const key = (type === 'series' ? 'jcseries-' : 'jcartoon-') + x.id;
  const r = rOf(key);
  return {
    id: publicKey(key),
    type, name: x.title, poster: x.poster || artOf(r),
    releaseInfo: (r && r.vote ? '1080p · ★' + r.vote : '1080p'),
    description: x.desc || undefined,
  };
}

// The series CDN (vod.spacetoongo.com) currently returns HTTP 403 for every
// tested rendition, both directly and through the Worker. Keep those entries
// out of catalog/search and do not inject them into Stardima titles until the
// upstream starts serving bytes again. JCartoon movies use a different CDN and
// remain enabled because playlist + segment probes still pass.
const JC_SERIES_ENABLED = false;
function jcSeries() { return JC_SERIES_ENABLED ? ((INDEX.jcartoon && INDEX.jcartoon.series) || []) : []; }
function jcMovies() { return (INDEX.jcartoon && INDEX.jcartoon.movies) || []; }
function jcSeriesOf(id) { return jcSeries().find((x) => x.id === id) || null; }
function jcMovieOf(id) { return jcMovies().find((x) => x.id === id) || null; }
// Stremio/Nuvio expect a series episode id to end with ":<season>:<episode>" — the app
// parses those two numbers to build its menus, and asks /meta with the same id when it
// resumes. Our first cut ended the id with the episode UUID, so Nuvio could not read it
// and answered "no addon provides meta for this". Every id shape is accepted now:
//   jcseries-<uuid>[:<season>:<episode>]   (current)
//   jcseries-<uuid>:<episodeUUID>          (episode picked by id)
//   jcartoon-s:<uuid>[...] / jcartoon:<uuid> / jcartoon-<uuid>   (older builds)
function jcResolve(raw) {
  const s = String(raw || '');
  if (s.startsWith('jcseries-')) {
    const parts = s.slice('jcseries-'.length).split(':');
    return { kind: 'series', id: parts[0], tail: parts.slice(1) };
  }
  if (s.startsWith('jcartoon-s:')) {
    const parts = s.slice('jcartoon-s:'.length).split(':');
    return { kind: 'series', id: parts[0], tail: parts.slice(1) };
  }
  if (s.startsWith('jcartoon-')) return { kind: 'movie', id: s.slice('jcartoon-'.length), tail: [] };
  if (s.startsWith('jcartoon:')) return { kind: 'movie', id: s.slice('jcartoon:'.length), tail: [] };
  return null;
}
// pick the episode a resolved id points at: by season+episode numbers, else by episode id
function jcPickEpisode(series, tail) {
  const eps = (series && series.episodes) || [];
  if (!eps.length) return null;
  if (tail.length >= 2) {
    const season = Number(tail[tail.length - 2]);
    const ep = Number(tail[tail.length - 1]);
    if (isFinite(season) && isFinite(ep)) {
      let hit = eps.find((e) => Number(e[1]) === ep && Number(e[2] || 1) === season);
      if (!hit) hit = eps.find((e) => Number(e[1]) === ep);   // their seasons are unreliable
      if (hit) return hit;
    }
  }
  const last = tail[tail.length - 1];
  if (last) return eps.find((e) => e[0] === last) || null;
  return eps[0];
}
function jcMapMovie(slug) { const m = INDEX.jcartoon && INDEX.jcartoon.map; return m ? m[slug] : null; }
function jcMapSeries(slug) {
  if (!JC_SERIES_ENABLED) return null;
  const m = INDEX.jcartoon && INDEX.jcartoon.smap;
  return m ? m[slug] : null;
}
function jcHdr() { return { 'User-Agent': UA, Accept: 'application/json', Referer: 'https://jcartoon.top/' }; }
function jcToken(tok) {
  if (!tok) return null;
  try {
    const bin = atob(tok.replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch (e) { return null; }
}
// Every episode carries several renditions (1080p / 720p / 480p / 360p) but not every
// work has the top one — asking for a rendition that does not exist is what used to
// show an episode as "١٠٨٠p" when it was really ٧٢٠p. Take the best one that answers.
async function jcUrlForEpisode(epId) {
  let r;
  try { r = await fetchT('https://jcartoon.top/api/episode/' + epId + '/download-manifest', { headers: jcHdr() }, 12000); }
  catch (e) { return null; }
  if (!r.ok) return null;
  let j; try { j = await readResponseJson(r, { maxBytes: 512 * 1024, timeoutMs: 12000 }); } catch (e) { return null; }
  const cands = ((j && j.qualities) || [])
    .map((q) => ({
      h: Number((/(\d+)\s*x\s*(\d+)/i.exec(q.resolution || '') || [])[2] || 0),
      url: jcToken(q.playlistToken),
    }))
    .filter((x) => x.url)
    .sort((a, b) => b.h - a.h);
  if (!cands.length) return null;
  // the top rendition is the one you want; if that file is gone, step down to the next
  for (const c of cands.slice(0, 3)) {
    try {
      const probe = await fetchT(c.url, { headers: { 'User-Agent': UA, Accept: '*/*', Range: 'bytes=0-256', Referer: 'https://jcartoon.top/' } }, 8000);
      if (probe.ok || probe.status === 206) return c;
    } catch (e) { /* try the next rendition */ }
  }
  return cands[0];
}
async function jcUrlForMovie(id) {
  let r;
  try { r = await fetchT('https://jcartoon.top/api/movie/' + id + '/stream', { headers: jcHdr() }, 12000); }
  catch (e) { return null; }
  if (!r.ok) return null;
  let j; try { j = await readResponseJson(r, { maxBytes: 512 * 1024, timeoutMs: 12000 }); } catch (e) { return null; }
  return (j && j.playUrl) || null;
}
function jcStreams(fresh, origin, label, group) {
  const u = (fresh && fresh.url) || fresh;              // movies hand back a plain URL
  const h = (fresh && fresh.h) || 0;
  const q = h ? arabicNum(h) + 'p' : '١٠٨٠p Full HD';
  return [
    { name: '💎 ' + q, title: label + ' — تشغيل مباشر فائق الجودة', url: u, behaviorHints: { notWebReady: true, bingeGroup: group } },
    { name: '💎 ' + q + ' · سحابي', title: label + ' — عبر السحابة (بديل)', url: `${origin}/proxy?u=${b64url(u)}`, behaviorHints: { notWebReady: true, bingeGroup: group + '-p' } },
  ];
}

// ---- qualified Dima direct source ----------------------------------------
// The embedded audit admits exact normalized-title mappings only. At runtime we
// also require the same part and episode coordinate to exist in Dima's index.
// This priority does not certify matching dubs/edits or live media availability.
function dimaCoordinate(value) {
  const numeric = typeof value === 'number'
    ? value
    : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
}
function dimaEpisode(slug, season, episode) {
  const D = INDEX.dima;
  if (!D || !D.series || !D.playbackMap) return null;
  const i = D.playbackMap[slug];
  if (i == null) return null;
  const s = D.series[i];
  if (!s || !s.parts) return null;
  const sea = dimaCoordinate(season);
  const want = dimaCoordinate(episode);
  // Both source coordinates must be explicit; never default a missing season to part 1.
  if (sea == null || want == null) return null;
  const part = s.parts.find((p) => p.p === sea && Array.isArray(p.e) && p.e.includes(want));
  if (!part) return null;
  const file = (part.x && part.x[want]) || `${part.f}-${want}.mp4`;
  return `${part.b}${file}`;
}
function dimaStreams(slug, season, episode) {
  const sea = dimaCoordinate(season);
  const ep = dimaCoordinate(episode);
  const u = sea != null && ep != null ? dimaEpisode(slug, sea, ep) : null;
  if (!u) return [];
  return [{
    name: 'ديما تون · مباشر — خيار احتياطي',
    title: `الجزء ${sea} الحلقة ${ep} — خيار إضافي من ديما تون بعد مصادر ستارديما`,
    url: u,
    behaviorHints: { notWebReady: true, bingeGroup: 'dimatoon-primary|' + slug, filename: `dimatoon-${slug}-S${String(sea).padStart(2, '0')}E${String(ep).padStart(2, '0')}.mp4` },
  }];
}

// Independent Dima shelf: no Stardima metadata, episode IDs or network calls.
// Use the stored source directory as identity, not the array index (rebuilds reorder it).
function dimaKey(s) { return 'dimatoon-' + s.parts[0].f; }
function dimaEntries() {
  return ((INDEX.dima && INDEX.dima.series) || []).filter((s) =>
    s.n && s.parts && s.parts.length && s.parts[0].f);
}
function dimaPresentation(s) { return ((INDEX.dima || {}).presentation || {})[s.parts[0].f] || {}; }
function dimaName(s) { return dimaPresentation(s).name || s.n; }
function dimaFind(id) { return dimaEntries().find((s) => dimaKey(s) === id); }
function dimaVideos(s) {
  const videos = [];
  for (const p of s.parts) for (const n of p.e || []) {
    if (!Number.isInteger(p.p) || p.p < 1 || !Number.isInteger(n) || n < 1) continue;
    videos.push({ id: `${dimaKey(s)}:${p.p}:${n}`, title: 'الحلقة ' + n,
      season: p.p, episode: n });
  }
  return videos.sort((a, b) => a.season - b.season || a.episode - b.episode);
}
// Resolve artwork only from embedded data; never request Stardima for a poster.
let _dimaArtwork;
function dimaArtwork(s) {
  if (!_dimaArtwork) {
    _dimaArtwork = new Map();
    const D = INDEX.dima || {};
    const items = ((INDEX.series || {}).items) || [];
    const safePoster = (p) => {
      const u = decodePoster(p);
      // Source-relative images would fail along with Stardima during an outage.
      return /^https:\/\//.test(u) && !u.startsWith(BASE + '/') ? u : undefined;
    };
    for (const entry of dimaEntries()) {
      const i = (D.series || []).indexOf(entry);
      const slugs = Object.keys(D.playbackMap || {}).filter((k) => D.playbackMap[k] === i);
      const titles = [entry.n, dimaName(entry), dimaPresentation(entry).artworkTitle].filter(Boolean).map(normTitle);
      let poster;
      for (const slug of slugs) {
        const item = items.find((x) => x[0] === slug);
        poster = artOf(rOf('stardima:' + slug)) || (item && safePoster(item[2]));
        if (poster) break;
      }
      if (!poster) {
        const matches = items.filter((x) => titles.includes(normTitle(x[1])));
        for (const item of matches) {
          poster = artOf(rOf('stardima:' + item[0])) || safePoster(item[2]);
          if (poster) break;
        }
      }
      if (!poster) {
        const jc = ((INDEX.jcartoon || {}).series || []).find((x) => titles.includes(normTitle(x.title)));
        if (jc && /^https:\/\//.test(jc.poster || '')) poster = jc.poster;
      }
      _dimaArtwork.set(dimaKey(entry), poster);
    }
  }
  return _dimaArtwork.get(dimaKey(s));
}
function dimaCard(s, origin) {
  return { id: dimaKey(s), type: 'series', name: dimaName(s),
    poster: dimaArtwork(s) || `${origin}/logo.png`, posterShape: 'poster',
    description: 'ديما تون — روابط مباشرة من فهرس محفوظ، توفر الفيديو غير مضمون.' + (dimaName(s).includes('مجموعة الجزء') ? ' تسمية المجموعة من مجلد المصدر؛ ترقيم الحلقات الداخلي محفوظ كما هو.' : '') };
}
function dimaIndependentStreams(s, season, episode) {
  // Exact part+episode only. Never silently substitute a different season.
  const p = s.parts.find((p) => p.p === season && (p.e || []).includes(episode));
  if (!p) return [];
  const file = (p.x && p.x[episode]) || `${p.f}-${episode}.mp4`;
  let u;
  try {
    u = new URL(p.b + file);
    if (u.protocol !== 'https:') return [];
  } catch (e) { return []; }
  return [{ name: 'ديما تون · مباشر', title: `${dimaName(s)} — الجزء ${season} الحلقة ${episode}`,
    url: u.href, behaviorHints: { notWebReady: true, bingeGroup: dimaKey(s), filename: `${dimaKey(s)}-S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}.mp4` } }];
}

// Native groups preserve the site's own season/part boundary. No title matching.
function dimaNativeEntries() { return ((INDEX.dimaLibrary || {}).works || []).filter(w => w.episodes.some(e => e[2])); }
function dimaNativeKey(w) { return 'dimanative-' + w.id; }
function dimaNativeCard(w, origin) {
  return { id: dimaNativeKey(w), type: 'series', name: w.name, poster: w.poster || origin + '/logo.png',
    description: 'ديما تون — مجموعة المصدر الأصلية؛ الحلقات ذات الرقم المتعارض أو الرابط المفقود مستبعدة. توفر الرابط لا يضمن تشغيل الفيديو.' };
}
function dimaNativeVideos(w) {
  return w.episodes.filter(e => e[2]).map(e => ({ id: dimaNativeKey(w) + ':1:' + e[1],
    season: 1, episode: e[1], title: 'الحلقة ' + e[1] }));
}
function dimaUnifiedCards(origin) {
  const legacy = dimaEntries();
  const represented = new Set(Object.values((INDEX.dima || {}).playbackMap || {}).map(i => legacy[i]).filter(Boolean).map(dimaKey));
  // Only suppress source-native groups when every episode URL+number was found
  // in the same legacy work during the census, not merely a similar title.
  const legacyKeys = new Set(legacy.map(s => s.parts[0].f));
  return [
    ...legacy.filter(s => !represented.has(dimaKey(s))).map(s => dimaCard(s, origin)),
    ...dimaNativeEntries().filter(w => !w.legacy || !legacyKeys.has(w.legacy)).map(w => dimaNativeCard(w, origin)),
  ];
}
function addDimaCards(metas, origin, query) {
  const q = normTitle(query || '');
  const ids = new Set(metas.map(m => m.id));
  if (q) {
    // A mapped source alias must find its primary card even when that title is
    // different; do not reintroduce a duplicate just to make search work.
    for (const [slug, index] of Object.entries((INDEX.dima || {}).playbackMap || {})) {
      const s = ((INDEX.dima || {}).series || [])[index];
      if (!s || ![s.n, dimaName(s)].some(n => normTitle(n).includes(q))) continue;
      const ps = primarySlug(slug), id = publicId(ps);
      if (ids.has(id)) continue;
      const it = ((INDEX.series || {}).items || []).find(it => it[0] === ps);
      if (!it) continue;
      ids.add(id);
      metas.push({ id, type: 'series', name: it[1], poster: decodePoster(it[2]) || undefined });
    }
  }
  for (const card of dimaUnifiedCards(origin)) {
    if (ids.has(card.id) || (q && !normTitle(card.name).includes(q))) continue;
    ids.add(card.id); metas.push(card);
  }
}

// ---- manifest -------------------------------------------------------------
// Filtering/sorting shared by the plain catalogues: 'جودة' (quality floor) and
// 'ترتيب' (newest / best quality / highest rating) as Nuvio extras.
function applyQualitySort(list, extras, kind) {
  let out = list;
  const qw = String(extras['جودة'] || '').trim();
  if (qw) {
    const floor = qw.indexOf('1080') >= 0 ? 1000 : qw.indexOf('720') >= 0 ? 720 : qw.indexOf('480') >= 0 ? 480 : 0;
    if (floor) {
      out = out.filter((x) => {
        if (x.id.startsWith('jcseries-') || x.id.startsWith('jcartoon-')) return 1080 >= floor;
        const ps = String(x.id).replace(/^stardima:/, '');
        const h = qOf(ps);
        return h && h >= floor;
      });
    }
  }
  const sw = String(extras['ترتيب'] || '').trim();
  if (sw) {
    const rv = (x) => {
      const r = x.id.startsWith('jc') ? rOf(x.id) : rOf(String(x.id).replace(/^stardima:/, '').indexOf(':') >= 0 ? x.id : x.id);
      const rr = x.id.startsWith('jc') ? rOf(x.id) : rOf(x.id);
      const q = rr && rr.vote ? rr.vote : 0;
      return q;
    };
    if (sw === 'الأحدث') {
      const y = (x) => { const m = /(19|20)\d{2}/.exec(x.releaseInfo || ''); return m ? Number(m[0]) : 0; };
      out = out.slice().sort((a, b) => y(b) - y(a) || byTitleAr(a.name, b.name));
    } else if (sw === 'الأعلى جودة') {
      const h = (x) => { const m = /(\d{3,4})p/.exec(x.releaseInfo || ''); return m ? Number(m[1]) : 0; };
      out = out.slice().sort((a, b) => h(b) - h(a) || byTitleAr(a.name, b.name));
    } else if (sw === 'الأعلى تقييمًا') {
      const bayes = (x) => {
        const r = rOf(x.id) || {};
        const v = r.vote || 0, n = r.votes || 0;
        if (!v) return -1;
        return (v * n + 7.5 * 100) / (n + 100);   // a 10.0 with 3 votes lands near 7.6
      };
      out = out.slice().sort((a, b) => bayes(b) - bayes(a) || byTitleAr(a.name, b.name));
    }
  }
  return out;
}
function qualitySortExtra() {
  return [
    { name: 'جودة', options: ['1080p فأعلى', '720p فأعلى', '480p فأعلى'], isRequired: false },
    { name: 'ترتيب', options: ['الأحدث', 'الأعلى جودة', 'الأعلى تقييمًا'], isRequired: false },
  ];
}

async function buildManifest(url) {
  const mode = catalogMode(url);
  const arabicNum = (n) => String(n).replace(/\d/g, d => '٠١٢٣٤٥٦٧٨٩'[d]);
  const searchExtra = [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }];
  const qitems = (INDEX.quality && INDEX.quality.items) || {};
  const topRatedCount = () => {
    const count = (kind) => {
      let n = 0;
      const items = (((INDEX[kind] || {}).items) || []);
      const seen = new Set();
      for (const it of items) {
        const ps = primarySlug(it[0]);
        if (seen.has(ps)) continue;
        seen.add(ps);
        const r = rOf('stardima:' + ps) || rOf('stardima:' + it[0]);
        if (r && r.vote && (r.votes || 0) >= 50) n++;
      }
      for (const x of jcStandalone(kind)) {
        const r = rOf((kind === 'series' ? 'jcseries-' : 'jcartoon-') + x.id);
        if (r && r.vote && (r.votes || 0) >= 50) n++;
      }
      return Math.min(n, 500);
    };
    return { s: count('series'), m: count('movies') };
  };
  const jcHdCount = (kind) => {
    const key = kind === 'series' ? 'series' : 'movies';
    const ours = (((INDEX[key] || {}).items) || []).filter((it) => qitems[it[0]] && qitems[it[0]].h >= 720).length;
    return ours + jcStandalone(key).length;
  };
  const series = [], movies = [];
  if (mode === 'single') {
    const genreExtra = genreOptions().length
      ? [{ name: 'genre', options: genreOptions(), isRequired: false }] : [];
    const today = dailyTheme().theme.name;
    const topN = topRatedCount();
    const hdS = jcHdCount('series');
    const hdM = jcHdCount('movies');

    // مسلسلات: ترتيب واجهة أنيق وعصري
    series.push({ id: 'stardima-new', type: 'series', name: '🔥 أحدث المسلسلات', extra: searchExtra });
    if (topN.s) series.push({ id: 'stardima-top', type: 'series', name: `⭐ الأعلى تقييمًا (${arabicNum(topN.s)})`, extra: searchExtra });
    series.push({ id: 'stardima-spacetoon', type: 'series', name: '📺 كواكب سبيستون والزهرة', extra: searchExtra });
    series.push({ id: 'stardima-cn', type: 'series', name: '🎨 مسلسلات كرتون نتورك', extra: searchExtra });
    series.push({ id: 'stardima-classic', type: 'series', name: '⏳ كرتون الطيبين (كلاسيك)', extra: searchExtra });
    series.push({ id: 'stardima-daily', type: 'series', name: `🎲 اقتراحات اليوم — ${today}`, extra: searchExtra });
    series.push({ id: 'stardima', type: 'series', name: '📚 كل المسلسلات (أ-ي)', extra: [...genreExtra, ...qualitySortExtra(), ...searchExtra] });
    if (hdS) series.push({ id: 'stardima-hd', type: 'series', name: `💎 جودة ٧٢٠p فأعلى (${arabicNum(hdS)})`, extra: searchExtra });

    // أفلام: ترتيب منظم ومرن
    movies.push({ id: 'stardima-new-movies', type: 'movie', name: '🔥 أحدث الأفلام', extra: searchExtra });
    if (topN.m) movies.push({ id: 'stardima-top-movies', type: 'movie', name: `⭐ أفلام الأعلى تقييمًا (${arabicNum(topN.m)})`, extra: searchExtra });
    movies.push({ id: 'stardima-cn-movies', type: 'movie', name: '🎨 أفلام كرتون نتورك', extra: searchExtra });
    movies.push({ id: 'stardima-classic-movies', type: 'movie', name: '⏳ أفلام كلاسيكية (الزمن الجميل)', extra: searchExtra });
    movies.push({ id: 'stardima-daily-movies', type: 'movie', name: `🎲 أفلام مقترحة اليوم — ${today}`, extra: searchExtra });
    movies.push({ id: 'stardima-movies', type: 'movie', name: '📚 كل الأفلام (أ-ي)', extra: [...genreExtra, ...qualitySortExtra(), ...searchExtra] });
    if (hdM) movies.push({ id: 'stardima-hd-movies', type: 'movie', name: `💎 أفلام ٧٢٠p فأعلى (${arabicNum(hdM)})`, extra: searchExtra });
  } else {
    const sChunks = chunkCount('series'), mChunks = chunkCount('movies');
    for (let c = 1; c <= sChunks; c++) series.push({
      id: 'stardima-s' + c, type: 'series',
      name: c === 1 ? `${NAME}: مسلسلات` : `${NAME}: مسلسلات (${arabicNum(c)})`,
      extra: searchExtra,
    });
    for (let c = 1; c <= mChunks; c++) movies.push({
      id: 'stardima-m' + c, type: 'movie',
      name: c === 1 ? `${NAME}: أفلام` : `${NAME}: أفلام (${arabicNum(c)})`,
      extra: searchExtra,
    });
  }
  // Manifest metadata must be served from embedded snapshots: waiting for three
  // upstream listing pages here can make addon installation hang for tens of seconds.
  // Live releases are merged into catalog requests, while these counts describe the
  // saved snapshot and independently published Dima shelves.
  const sList = (((INDEX.series || {}).items) || []).filter(it => !isAlias(it[0]));
  const mList = (((INDEX.movies || {}).items) || []).filter(it => !isAlias(it[0]));
  const sN = sList.length + jcStandalone('series').length + dimaUnifiedCards(url.origin).length;
  const mN = mList.length + jcStandalone('movies').length;
  const catalogs = [
    ...series,
    ...movies,
    { id: 'dimatoon', type: 'series', name: '📺 ديما تون — المسلسلات (مصدر إضافي)', extra: searchExtra },
  ].map((catalog) => ({
      ...catalog,
      // Nuvio advances skip by the previous response length. Keep this in sync
      // with the endpoint's page size; Stremio safely ignores this extension.
      pageSize: mode === 'chunked' && /^stardima-[sm]\d+$/.test(catalog.id) ? CHUNK_SIZE : CATALOG_PAGE_SIZE,
    }));
  return {
    id: ID, version: VERSION, name: NAME,
    description: 'كتالوج ستارديما أساسي، وديما تون مصدر إضافي — فهرس محفوظ: ' + sN + ' مسلسل و' + mN + ' فيلم.',
    logo: `${url.origin}/logo.png`,
    background: `${url.origin}/background.svg`,
    resources: ['catalog', 'meta', 'stream'], types: ['series', 'movie'],
    idPrefixes: ['dimanative-', 'dimatoon-', 'tt', 'tmdb:', 'stardima:', 'jcseries-', 'jcartoon-', 'jcartoon:'], catalogs,
    behaviorHints: { configurableFor: false, configurationRequired: false },
  };
}

// ---- self-check + alerting (cron) ----------------------------------------
// Workers cron triggers run this on a schedule. On failure we push a message to
// ntfy.sh (free, no account) so the owner gets told *before* users complain.
const ALERT_TOPIC = 'stardima-alerts-7k2p9q4x'; // ntfy fallback (blocked from CF, kept for non-CF callers)
const GH_REPO = 'Albrall/stardima-addon';
// Alerts go to a GitHub issue (which emails the repo owner). Workers cron, the
// opportunistic timer below, or /alert-test all use this path.
async function alertIssue(title, body, env) {
  const token = (env && env.ALERT_GH_TOKEN) || (_env && _env.ALERT_GH_TOKEN);
  if (!token) return { ok: false, error: 'no ALERT_GH_TOKEN secret' };
  const H = {
    Authorization: 'Bearer ' + token,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2026-03-10',
    'Content-Type': 'application/json',
    'User-Agent': 'stardima-addon',
  };
  const issuesUrl = `https://api.github.com/repos/${GH_REPO}/issues`;
  const requestOptions = () => ({ redirect: 'manual', signal: AbortSignal.timeout(10000) });
  try {
    const q = await fetch(`${issuesUrl}?state=open&labels=alert&per_page=1`, { ...requestOptions(), headers: H });
    if (!q.ok) {
      await q.body?.cancel().catch(() => {});
      return { ok: false, status: q.status, error: 'github_api_error' };
    }
    const open = await readResponseJson(q, { maxBytes: 256 * 1024, timeoutMs: 10000 });
    if (!Array.isArray(open)) return { ok: false, error: 'invalid_github_response' };
    if (open.length) {
      const issueNumber = Number(open[0] && open[0].number);
      if (!Number.isSafeInteger(issueNumber) || issueNumber < 1) return { ok: false, error: 'invalid_issue_number' };
      // Build the endpoint from the fixed API origin/repository and validated issue
      // number; never trust a response-provided comments_url for a token-bearing POST.
      const r = await fetch(`${issuesUrl}/${issueNumber}/comments`, {
        ...requestOptions(), method: 'POST', headers: H, body: JSON.stringify({ body }),
      });
      await r.body?.cancel().catch(() => {});
      return { ok: r.ok, status: r.status, updated: issueNumber };
    }
    const r = await fetch(issuesUrl, {
      ...requestOptions(), method: 'POST', headers: H,
      body: JSON.stringify({ title, body, labels: ['alert'] }),
    });
    if (!r.ok) {
      await r.body?.cancel().catch(() => {});
      return { ok: false, status: r.status, error: 'github_api_error' };
    }
    const j = await readResponseJson(r, { maxBytes: 64 * 1024, timeoutMs: 10000 });
    return { ok: true, status: r.status, issue: j.number, url: j.html_url };
  } catch (e) { return { ok: false, error: safeErrorName(e) }; }
}
async function alertPush(title, message, ok, env) {
  const viaIssue = await alertIssue(title, message, env);
  if (viaIssue && viaIssue.ok) return viaIssue;
  try {
    const r = await fetch('https://ntfy.sh/' + ALERT_TOPIC, {
      method: 'POST',
      headers: { Title: encodeURIComponent(title), Priority: ok ? '3' : '5', Tags: ok ? 'white_check_mark' : 'warning' },
      body: message,
    });
    return { status: r.status, ok: r.ok };
  } catch (e) { return { status: 0, ok: false, error: String((e && e.message) || e) }; }
}

async function selfCheck() {
  const out = { at: new Date().toISOString(), checks: {} };
  let ok = true;
  // 1) upstream site
  try {
    const j = await getJson(BASE + '/mosalsalat?page=1');
    out.checks.site = { ok: ((j.videos) || []).length > 0, rows: ((j.videos) || []).length };
  } catch (e) { out.checks.site = { ok: false, error: String((e && e.message) || e).slice(0, 100) }; }
  // 1b) the second source (jcartoon) — cheap ping, cached five minutes
  try {
    const hk = 'health:jcartoon';
    let c = _cache.get(hk);
    if (!c || Date.now() - c.t > 5 * 60 * 1000) {
      let v;
      try {
        const r = await fetchT('https://jcartoon.top/api/series?limit=1', { headers: { 'User-Agent': UA, Accept: 'application/json', Referer: 'https://jcartoon.top/' } }, 8000);
        const j = r.ok ? await readResponseJson(r, { maxBytes: 512 * 1024, timeoutMs: 8000 }) : null;
        v = { ok: !!(j && j.series), items: ((j && j.series) || []).length };
      } catch (e) { v = { ok: false, error: String((e && e.message) || e).slice(0, 80) }; }
      c = { t: Date.now(), v }; _cache.set(hk, c);
    }
    out.checks.jcartoon = c.v;
    // jcartoon is a secondary auxiliary source; a transient hiccup there is reported as a warning
    // but does NOT declare the entire primary Stardima addon broken.
  } catch (e) { out.checks.jcartoon = { ok: false, error: 'check_failed' }; }

  // 2) catalog from the embedded index
  try {
    const arr = await sortedItems('series');
    out.checks.catalog = { ok: arr.length > 1000, items: arr.length };
  } catch (e) { out.checks.catalog = { ok: false, error: String(e.message).slice(0, 100) }; }
  // 3) full playback chain on a known episode (resolve -> playlist -> segment)
  try {
    let checkEpId = '1445';
    try {
      const topSlug = (INDEX.series && INDEX.series.items && INDEX.series.items[0] && INDEX.series.items[0][0]);
      if (topSlug) {
        const smm = await getSeriesMeta(topSlug);
        if (smm && smm.videos && smm.videos.length) {
          checkEpId = smm.videos[0].episodeId || String(smm.videos[0].id).split(':').pop();
        }
      }
    } catch (e) { /* retain default checkEpId */ }
    const servers = await getServers(checkEpId);
    const list = await orderServers((servers && servers.servers) || [], { probe: false });
    let play = { ok: false };
    for (const srv of list.slice(0, 3)) {
      const r = await resolveHost(srv.embedUrl);
      if (!r || !r.url) continue;
      const hdr = { 'User-Agent': UA, Referer: r.referer, Accept: '*/*' };
      const nonTag = (t) => String(t).split(/\r?\n/).find((l) => l && !l.startsWith('#'));
      const first = await fetchAllowed(r.url, { headers: hdr }, 15000);
      if (first.forbidden || first.tooManyRedirects || !first.response.ok) continue;
      if (r.type !== 'hls') { play = { ok: true, host: srv.name, type: r.type }; break; }
      const vurl = new URL(nonTag(await readResponseText(first.response, { maxBytes: 1024 * 1024, deadline: first.deadline })), first.url).href;
      const variant = await fetchAllowed(vurl, { headers: hdr }, 15000);
      if (variant.forbidden || variant.tooManyRedirects || !variant.response.ok) continue;
      const surl = new URL(nonTag(await readResponseText(variant.response, { maxBytes: 1024 * 1024, deadline: variant.deadline })), variant.url).href;
      const segment = await fetchAllowed(surl, { headers: { ...hdr, Range: 'bytes=0-1000' } }, 20000);
      const segmentStatus = segment.response ? segment.response.status : segment.forbidden ? 403 : 508;
      play = { ok: !!(segment.response && segment.response.ok), host: srv.name, type: r.type, segment: segmentStatus };
      if (play.ok) break;
    }
    out.checks.playback = play;
  } catch (e) { out.checks.playback = { ok: false, error: String(e.message).slice(0, 100) }; }
  for (const v of Object.values(out.checks)) if (!v.ok) ok = false;
  out.ok = ok;
  return out;
}

// ---- routes ---------------------------------------------------------------
let _ctx = null; // execution context, so probes can outlive the response
let _env = null; // worker env (holds alert/diagnostic secrets when configured)
function diagnosticsAuthorized(req) {
  const expected = _env && _env.DIAGNOSTICS_TOKEN;
  if (typeof expected !== 'string' || !expected) return false;
  const match = /^Bearer\s+([^\s]+)\s*$/i.exec(req.headers.get('authorization') || '');
  return !!match && match[1] === expected;
}
let _lastCheck = 0;
const CHECK_EVERY = 6 * 60 * 60 * 1000;
function maybeSelfCheck(ctx) {
  if (Date.now() - _lastCheck < CHECK_EVERY) return;
  _lastCheck = Date.now();
  const p = (async () => {
    const r = await selfCheck();
    if (!r.ok) {
      const lines = Object.entries(r.checks).map(([k, v]) => (v.ok ? 'OK ' : 'FAIL ') + k + ': ' + JSON.stringify(v)).join('\n');
      await alertPush('تنبيه: عطل في أدئون ' + NAME, lines, false, _env);
    }
  })().catch(() => {});
  try { ctx && ctx.waitUntil(p); } catch (e) { /* no ctx */ }
}
const LOGO_PNG_BASE64 = /*__LOGO_PNG__*/'';
const LOGO_PNG_BYTES = LOGO_PNG_BASE64
  ? Uint8Array.from(atob(LOGO_PNG_BASE64), (char) => char.charCodeAt(0))
  : new Uint8Array();
const LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#0f172a"/>
      <stop offset="50%" stop-color="#1e1b4b"/>
      <stop offset="100%" stop-color="#0284c7"/>
    </linearGradient>
    <linearGradient id="tv" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#38bdf8"/>
      <stop offset="100%" stop-color="#0284c7"/>
    </linearGradient>
    <linearGradient id="screen" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#090d16"/>
      <stop offset="100%" stop-color="#111827"/>
    </linearGradient>
    <linearGradient id="gold" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#fde047"/>
      <stop offset="100%" stop-color="#eab308"/>
    </linearGradient>
    <filter id="glow" x="-20%" y="-20%" width="140%" height="140%">
      <feGaussianBlur stdDeviation="6" result="blur"/>
      <feComposite in="SourceGraphic" in2="blur" operator="over"/>
    </filter>
  </defs>
  <rect width="512" height="512" rx="112" fill="url(#bg)"/>
  <rect x="8" y="8" width="496" height="496" rx="104" fill="none" stroke="#38bdf8" stroke-width="4" stroke-opacity="0.3"/>
  <line x1="210" y1="120" x2="150" y2="45" stroke="#94a3b8" stroke-width="10" stroke-linecap="round"/>
  <circle cx="150" cy="45" r="14" fill="url(#gold)"/>
  <line x1="302" y1="120" x2="362" y2="45" stroke="#94a3b8" stroke-width="10" stroke-linecap="round"/>
  <circle cx="362" cy="45" r="14" fill="url(#gold)"/>
  <rect x="76" y="115" width="360" height="270" rx="36" fill="#1e293b" stroke="url(#tv)" stroke-width="8" filter="url(#glow)"/>
  <rect x="106" y="145" width="235" height="210" rx="20" fill="url(#screen)" stroke="#334155" stroke-width="4"/>
  <circle cx="385" cy="190" r="18" fill="#334155" stroke="#64748b" stroke-width="3"/>
  <circle cx="385" cy="245" r="18" fill="#334155" stroke="#64748b" stroke-width="3"/>
  <line x1="365" y1="295" x2="405" y2="295" stroke="#475569" stroke-width="4" stroke-linecap="round"/>
  <line x1="365" y1="315" x2="405" y2="315" stroke="#475569" stroke-width="4" stroke-linecap="round"/>
  <line x1="365" y1="335" x2="405" y2="335" stroke="#475569" stroke-width="4" stroke-linecap="round"/>
  <path d="M 223 180 L 234 212 L 268 212 L 241 232 L 251 264 L 223 244 L 195 264 L 205 232 L 178 212 L 212 212 Z" fill="url(#gold)" filter="url(#glow)"/>
  <circle cx="155" cy="190" r="4" fill="#38bdf8"/>
  <circle cx="285" cy="270" r="5" fill="#38bdf8"/>
  <text x="256" y="445" font-family="system-ui, -apple-system, sans-serif" font-size="44" font-weight="900" fill="#ffffff" text-anchor="middle" letter-spacing="1">كرتون زمان</text>
  <text x="256" y="480" font-family="system-ui, -apple-system, sans-serif" font-size="18" font-weight="600" fill="#38bdf8" text-anchor="middle" letter-spacing="3">KRTOON ZAMAN</text>
</svg>`;

const BACKGROUND_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1920 1080" width="1920" height="1080">
  <defs>
    <radialGradient id="grad" cx="50%" cy="40%" r="60%">
      <stop offset="0%" stop-color="#1e1b4b"/>
      <stop offset="60%" stop-color="#0b1020"/>
      <stop offset="100%" stop-color="#020617"/>
    </radialGradient>
  </defs>
  <rect width="1920" height="1080" fill="url(#grad)"/>
  <circle cx="300" cy="250" r="3" fill="#38bdf8" opacity="0.6"/>
  <circle cx="1600" cy="350" r="2.5" fill="#fde047" opacity="0.5"/>
  <circle cx="950" cy="150" r="2" fill="#ffffff" opacity="0.4"/>
  <circle cx="1300" cy="800" r="3.5" fill="#38bdf8" opacity="0.4"/>
  <circle cx="450" cy="750" r="2" fill="#fde047" opacity="0.3"/>
</svg>`;

// Informational Stremio/Nuvio row, never a fake playable URL.
const PLAYBACK_MESSAGES = {
  metadata_unavailable: 'تعذّر تحديد الحلقة من بيانات المصدر — جرّب لاحقًا أو افتح قائمة ديما تون المستقلة.',
  source_unavailable: 'تعذّر جلب روابط التشغيل من المصدر — جرّب لاحقًا. لا يوجد رابط ديما تون مطابق لهذه الحلقة في الطلب الحالي.',
  no_sources: 'لا توجد روابط تشغيل متاحة، ولا رابط ديما تون مطابق لهذا الجزء والحلقة.',
  secondary_unavailable: 'لم يوفّر المصدر البديل رابط تشغيل حاليًا — جرّب لاحقًا أو اختر مصدرًا آخر.',
};
function streamJson(body) {
  return new Response(JSON.stringify(body), { headers: {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS_HEADERS,
  } });
}
function playbackUnavailable(reason, origin) {
  const code = Object.hasOwn(PLAYBACK_MESSAGES, reason) ? reason : 'no_sources';
  return new Response(JSON.stringify({ streams: [{ name: 'ℹ️ حالة التشغيل',
    title: PLAYBACK_MESSAGES[code], externalUrl: `${origin}/playback-help?reason=${code}` }],
    diagnostics: { reason: code } }), { headers: {
      'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS_HEADERS,
    } });
}
function relaySettings(env) {
  const secret = String((env && env.STARDIMA_PROXY_SECRET) || '');
  if (secret.length < 32) return null;
  try {
    const parsed = new URL(String((env && env.STARDIMA_RELAY_URL) || ''));
    if (!isSafePublicHttpsUrl(parsed.origin) || parsed.pathname !== '/' || parsed.search || parsed.hash) return null;
    return { base: parsed.origin, secret };
  } catch (e) { return null; }
}
function isUqloadEmbedUrl(embedUrl) {
  try {
    const inner = unwrapEmbed(embedUrl);
    if (new URL(embedUrl).protocol !== 'https:' || new URL(inner).protocol !== 'https:') return false;
    const host = new URL(inner).hostname.toLowerCase();
    const uqloadHost = /^(?:[a-z0-9-]+\.)*uqload\.(?:to|co|io|ws|vc|is|com)$/.test(host);
    const wrapperHost = /^(?:[a-z0-9-]+\.)*strema\.top$/.test(host);
    return (uqloadHost || wrapperHost) && isPermittedHost(embedUrl) && isPermittedHost(inner);
  } catch (e) { return false; }
}
function isLulustreamEmbedUrl(embedUrl) {
  try {
    const inner = unwrapEmbed(embedUrl);
    if (new URL(embedUrl).protocol !== 'https:' || new URL(inner).protocol !== 'https:') return false;
    const host = new URL(inner).hostname.toLowerCase();
    return /^(?:[a-z0-9-]+\.)*(?:lulustream\.com|luplaylu\.com)$/.test(host)
      && isPermittedHost(embedUrl) && isPermittedHost(inner);
  } catch (e) { return false; }
}
function isRelayEmbedUrl(embedUrl) {
  return isUqloadEmbedUrl(embedUrl) || isLulustreamEmbedUrl(embedUrl);
}
function isSafeResolvedMedia(value) {
  return isSafePublicHttpsUrl(value);
}
async function resolveViaRelay(embedUrl, env) {
  const settings = relaySettings(env);
  if (!settings || !isUqloadEmbedUrl(embedUrl)) return null;
  try {
    const response = await fetch(`${settings.base}/relay/v1/resolve?u=${encodeURIComponent(b64url(embedUrl))}`, {
      headers: { Authorization: 'Bearer ' + settings.secret, Accept: 'application/json' },
      signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) return null;
    const data = await response.json();
    if (!data || !['hls', 'mp4'].includes(data.type) || !isSafeResolvedMedia(data.url)
        || /\/taunt\/promo\//i.test(data.url)) return null;
    let referer = 'https://uqload.vc/';
    try {
      const refUrl = new URL(String(data.referer || referer));
      if (refUrl.protocol === 'https:' && isPermittedHost(refUrl.href)) referer = refUrl.origin + '/';
    } catch (e) { /* use the fixed Uqload referer */ }
    return { url: normalizedMediaUrl(data.url), type: data.type, referer };
  } catch (e) { return null; }
}
// Direct Uqload row: 1.2s front budget, background resolve under
// ctx.waitUntil, success cached 10m in memory + Cache API (per-datacenter),
// failures cool down 90-120s escalating, single-flight per embed. The
// ordering probe no longer fetches Uqload embeds (see resolver.js), so this
// is the only embed fetch per episode.
const directCacheStore = {
  async request(embedUrl) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(embedUrl)));
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    return new Request('https://krtoon-direct-cache.invalid/' + hex);
  },
  async get(embedUrl) {
    if (typeof caches === 'undefined' || !caches.default) return null;
    const hit = await caches.default.match(await this.request(embedUrl));
    if (!hit) return null;
    const data = await hit.json();
    if (!data || Date.now() - data.t >= 10 * 60 * 1000) return null;
    return { url: data.url, type: data.type, referer: data.referer };
  },
  async put(embedUrl, direct, ttlMs) {
    if (typeof caches === 'undefined' || !caches.default) return;
    const body = JSON.stringify({ url: direct.url, type: direct.type, referer: direct.referer, t: Date.now() });
    await caches.default.put(await this.request(embedUrl), new Response(body, {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=' + Math.floor(ttlMs / 1000) },
    }));
  },
};
const directResolver = createDirectResolver({
  resolveViaRelay, resolveHost, store: directCacheStore,
});
async function relayEmbedUrl(embedUrl, env) {
  const settings = relaySettings(env);
  if (!settings || !isRelayEmbedUrl(embedUrl)) return null;
  try {
    const token = await signRouteToken({ kind: 'relay-embed', embed: String(embedUrl) }, settings.secret);
    return `${settings.base}/relay/v1/embed?t=${encodeURIComponent(token)}`;
  } catch (e) { return null; }
}

async function handleRequest(url, req, ctx, env) {
  _ctx = ctx || _ctx;
  env = env || _env;
  let path = url.pathname;
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  if (path.endsWith('.json')) path = path.slice(0, -5);

  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (path === '/playback-help') {
    const reason = url.searchParams.get('reason');
    const message = Object.hasOwn(PLAYBACK_MESSAGES, reason) ? PLAYBACK_MESSAGES[reason] : PLAYBACK_MESSAGES.no_sources;
    return new Response(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>حالة التشغيل</title></head><body><h1>حالة التشغيل</h1><p>${message}</p><p>هذه رسالة توضيحية وليست رابط فيديو. جرّب مصدرًا آخر من قائمة الحلقة أو قائمة ديما تون المستقلة. التبديل بين المصادر يدوي، وتوفر الفيديو ليس مضمونًا.</p></body></html>`, { headers: {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'", ...CORS_HEADERS,
    } });
  }
  if (path === '/logo.png') {
    return new Response(LOGO_PNG_BYTES, { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400', ...CORS_HEADERS } });
  }
  if (path === '/logo.svg') {
    return new Response(LOGO_SVG, { headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400', ...CORS_HEADERS } });
  }
  if (path === '/background.svg' || path === '/background.png') {
    return new Response(BACKGROUND_SVG, { headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400', ...CORS_HEADERS } });
  }
  if (path === '/manifest.json' || path === '/manifest') { maybeSelfCheck(_ctx); return json(await buildManifest(url)); }
  if (path === '/' || path === '/configure') {
    return new Response(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${NAME}</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;background:#0b1020;color:#e8ecf5;margin:0;padding:22px;line-height:1.7}
.card{max-width:640px;margin:0 auto;background:#141b33;border:1px solid #24305a;border-radius:16px;padding:22px}
input{width:100%;padding:12px;border-radius:10px;border:1px solid #2c3a6b;background:#0d1428;color:#e8ecf5;box-sizing:border-box;direction:ltr;font-size:13px}
button,.btn{display:inline-block;margin:12px 6px 0 0;padding:12px 18px;background:#3b82f6;color:#fff;border:0;border-radius:10px;text-decoration:none;font-size:15px;cursor:pointer}
.btn.s2{background:#1f2a4d;border:1px solid #34406e}
.ok{color:#4ade80;margin-inline-start:10px;font-size:14px}
ol,ul{padding-inline-start:20px;opacity:.92}
hr{border:0;border-top:1px solid #24305a;margin:20px 0}
small{opacity:.6}</style></head><body><div class="card">
<img src="${url.origin}/logo.png" alt="${NAME}" width="84" height="84" style="display:block;margin:0 auto 14px;border-radius:20px;box-shadow:0 8px 24px rgba(56,189,248,0.2)">
<h1 style="margin:0 0 6px;font-size:21px;text-align:center">🎬 ${NAME}</h1>
<p style="opacity:.8;margin:0 0 16px">${(((INDEX.series || {}).items) || []).filter((it) => !isAlias(it[0])).length + jcStandalone('series').length} مسلسل · ${(((INDEX.movies || {}).items) || []).filter((it) => !isAlias(it[0])).length + jcStandalone('movies').length} فيلم · حلقات · بحث · بث مباشر</p>
<p style="margin:0 0 6px">رابط الأدئون (الصقه في Nuvio أو Stremio):</p>
<input id="u" readonly value="${url.origin}/manifest.json" onclick="this.select()">
<div><button onclick="cp()">📋 نسخ الرابط</button><span id="m" class="ok"></span>
<a class="btn s2" href="stremio://${url.host}/manifest.json">▶ Stremio</a></div>
<hr>
<p style="margin:0;font-weight:600">Nuvio (آيباد/جوال):</p>
<ol><li>الإعدادات ← الأدئونات / Add-ons</li><li>«إضافة أدئون» ثم لصق الرابط</li><li>ارجع للمكتبة ← مسلسلات / أفلام</li></ol>
<p style="margin:0;font-weight:600">Stremio:</p>
<ol><li>Addons ← Install from URL ← الصق الرابط</li></ol>
<hr><small>يعمل مباشرة بدون حساب. الحلقات تُحل عند الضغط على «تشغيل».</small>
<script>function cp(){var i=document.getElementById('u');i.select();i.setSelectionRange(0,999);
try{navigator.clipboard.writeText(i.value);}catch(e){document.execCommand('copy');}
document.getElementById('m').textContent='تم النسخ ✓';setTimeout(function(){document.getElementById('m').textContent='';},2000);}</script>
</div></body></html>`, { headers: { 'Content-Type': 'text/html; charset=utf-8', ...CORS_HEADERS } });
  }

  if (path === '/alert-test') {
    if (!diagnosticsAuthorized(req)) return textResponse('not found', 404);
    const res = await alertIssue('اختبار: تنبيه أدئون ' + NAME, 'هذه رسالة اختبار — وصلتك لأن التنبيهات تعمل. ستصلك رسالة مشابهة تلقائيًا إذا وقع عطل في الأدئون.', _env);
    return json({ sent: !!res.ok, via: 'github-issue', result: res }, 200, 'no-store');
  }
  if (path === '/health' && url.searchParams.get('deep')) {
    if (!diagnosticsAuthorized(req)) return textResponse('not found', 404);
    return json(await selfCheck(), 200, 'no-store');
  }
  if (path === '/health') {
    const hk = 'health:site';
    let site = _cache.get(hk);
    if (!site || Date.now() - site.t > 5 * 60 * 1000) {
      let v;
      try { const j = await getJson(BASE + '/mosalsalat?page=1'); v = { ok: true, rows: ((j.videos) || []).length }; }
      catch (e) { v = { ok: false, error: String((e && e.message) || e).slice(0, 120) }; }
      site = { t: Date.now(), v }; _cache.set(hk, site);
    }
    const keys = [..._cache.keys()];
    return json({
      ok: !!site.v.ok, version: VERSION, mode: catalogMode(url), site: site.v,
      privateRelayConfigured: !!relaySettings(env),
      index: { built: INDEX.built || null, series: (((INDEX.series || {}).items) || []).length, movies: (((INDEX.movies || {}).items) || []).length },
      caches: {
        total: keys.length,
        meta: keys.filter(k => k.startsWith('meta:')).length,
        servers: keys.filter(k => k.startsWith('servers:') || k.startsWith('movieServers:')).length,
        search: keys.filter(k => k.startsWith('search:')).length,
      },
      now: new Date().toISOString(),
    }, 200, 'no-store');
  }

  // /catalog/{type}/{id}[/extras].json — Stremio puts extras in the path segment
  if (path.startsWith('/catalog/')) {
    const m = /^\/catalog\/([^/]+)\/([^/]+)(?:\/([^/]+))?$/.exec(path);
    if (!m) return notFound();
    const type = m[1], id = m[2];
    const extras = {};
    for (const src of [m[3], url.search.slice(1)]) {
      if (!src) continue;
      for (const kv of src.split('&')) {
        if (!kv) continue;
        // decode the whole pair first: a percent-encoded '=' (%3D) would otherwise be
        // mistaken for the separator and the option name would come out empty
        let dec = kv;
        try { dec = decodeURIComponent(kv); } catch (e) { /* keep as-is */ }
        const i = dec.indexOf('=');
        if (i < 0) continue;
        const k = dec.slice(0, i).trim();
        if (k) extras[k] = dec.slice(i + 1).replace(/\+/g, ' ');
      }
    }
    if (type !== 'series' && type !== 'movie') return notFound();

    if (id === 'dimatoon') {
      if (type !== 'series') return notFound();
      const q = normTitle(extras.search || '');
      const skip = catalogOffset(extras);
      const cards = [...dimaEntries().filter(s => !q || normTitle(s.n).includes(q) || normTitle(dimaName(s)).includes(q)).map(s => dimaCard(s, url.origin)),
        ...dimaNativeEntries().filter(w => !w.legacy && (!q || normTitle(w.name).includes(q))).map(w => dimaNativeCard(w, url.origin))]
        .sort((a, b) => byTitleAr(a.name, b.name));
      return json({ metas: cards.slice(skip, skip + CATALOG_PAGE_SIZE) });
    }

    if (extras.search) {
      const q = extras.search.trim();
      const sc = 'search:' + q;
      let hitS = _cache.get(sc);
      if (!hitS || Date.now() - hitS.t > (hitS.ttl || 10 * 60 * 1000)) {
        let site = [];
        let liveSearchOk = false;
        const controller = new AbortController();
        try {
          const live = await withTimeout(
            searchCatalog(q, controller.signal), SEARCH_UPSTREAM_BUDGET_MS, null,
          );
          if (live === null) controller.abort();
          else { site = live; liveSearchOk = true; }
        } catch (e) { controller.abort(); } // the embedded index still answers
        hitS = {
          t: Date.now(), ttl: liveSearchOk ? 10 * 60 * 1000 : 30 * 1000,
          v: mergeSearch(site, q),
        };
        _cache.set(sc, hitS); // shared across catalog types and users
      }
      // one row per work: their 1080p copy wins only when we have no series for it
      const jcHits = [];
      {
        const nq = normTitle(q);
        const looseOk = nq.length >= 4;
        const hit = (t) => {
          const n = normTitle(t);
          if (n.indexOf(nq) >= 0) return true;
          if (!looseOk) return false;
          const nw = n.split(' ').filter(Boolean);
          return nw.some((w) => withinOne(w, nq)) ||
                 nq.split(' ').filter(Boolean).every((w) => nw.some((t2) => withinOne(t2, w)));
        };
        if (type === 'series') {
          for (const x of jcSeries()) if (hit(x.title)) jcHits.push({ id: 'jcseries-' + x.id, type: 'series', title: x.title, poster: x.poster, jc: true, eps: (x.episodes || []).length });
        } else {
          for (const x of jcMovies()) if (hit(x.title)) jcHits.push({ id: 'jcartoon-' + x.id, type: 'movie', title: x.title, poster: x.poster, jc: true });
        }
      }
      const merged = [];
      const stardimaByTitle = new Map();
      for (const x of hitS.v) if (x.type === type) {
        const k = normTitle(x.title);
        if (!stardimaByTitle.has(k)) stardimaByTitle.set(k, x);
      }
      const seenTitles = new Set();
      for (const x of hitS.v) {
        if (x.type !== type) continue;
        const k = normTitle(x.title);
        if (seenTitles.has(k)) continue;
        seenTitles.add(k);
        const jcSame = jcHits.find((j) => normTitle(j.title) === k);
        // a series in our library still wins (it carries the episode list); otherwise the
        // 1080p copy from jcartoon takes the row
        if (jcSame && type === 'movie') { merged.push(jcSame); } else { merged.push(x); }
      }
      for (const j of jcHits) {
        const k = normTitle(j.title);
        if (stardimaByTitle.has(k)) continue;
        merged.push(j);
      }
      const seenSearch = new Set();
      const metas = [];
      for (const x of merged) {
        const id = x.jc ? publicKey(x.id) : publicId(primarySlug(x.slug || x.id)); // duplicate uploads → one result
        if (seenSearch.has(id)) continue;
        seenSearch.add(id);
        metas.push({
          id, type, name: x.title,
          poster: x.poster || undefined,
          releaseInfo: relInfo(x.year, x.jc ? 1080 : qOf(primarySlug(x.slug || x.id)),
            x.jc ? rOf(x.id) : rOf('stardima:' + primarySlug(x.slug || x.id))),
          background: x.jc ? undefined : backOf(rOf('stardima:' + primarySlug(x.slug || x.id))),
          description: x.jc ? 'جودة ١٩٢٠×١٠٨٠ — FULL HD' : undefined,
        });
      }
      if (type === 'series') addDimaCards(metas, url.origin, q);
      const searchSkip = catalogOffset(extras);
      return json({ metas: metas.slice(searchSkip, searchSkip + CATALOG_PAGE_SIZE) });
    }

    const key = type === 'series' ? 'series' : 'movies'; // the type segment is authoritative
    const toMeta = (it) => {
      const ps = primarySlug(it[0]);
      return {
        id: publicId(ps), type, name: it[1],
        poster: decodePoster(it[2]) || undefined,
        releaseInfo: relInfo(it[3], qOf(ps) || qOf(it[0]), rOf('stardima:' + ps) || rOf('stardima:' + it[0])),
      };
    };
    // AI-assisted daily shelf: subject and story tags drive the choice; date-seeded
    // rotation gives a fresh, coherent set every day in Riyadh time.
    if (id === 'stardima-daily' || id === 'stardima-daily-movies') {
      const dailyKey = id === 'stardima-daily' ? 'series' : 'movies';
      const metas = dailyRecommendationItems(dailyKey, 20).map(toMeta);
      const q = (extras.search || '').trim();
      const out = q ? metas.filter((x) => normTitle(x.name).indexOf(normTitle(q)) >= 0) : metas;
      const skip = catalogOffset(extras);
      return json({ metas: out.slice(skip, skip + CATALOG_PAGE_SIZE) });
    }

    // Spacetoon & Venus Center shelf (كواكب سبيستون ومسلسلات مركز الزهرة)
    if (id === 'stardima-spacetoon') {
      const g = INDEX.genres || {};
      const labels = g.labels || [];
      const stSlugs = ['sbyston', 'asdarat-sbyston', 'sbys-baor'];
      const stIdxs = stSlugs.map((s) => labels.findIndex((x) => x[0] === s)).filter((i) => i >= 0);
      const rows = [];
      const seen = new Set();
      for (const it of (((INDEX.series || {}).items) || [])) {
        if (isAlias(it[0])) continue;
        const ps = primarySlug(it[0]);
        if (seen.has(ps)) continue;
        const raw = ',' + (g.items[it[0]] || '') + ',' + (g.items[ps] || '') + ',';
        if (stIdxs.some((i) => raw.includes(',' + i + ','))) {
          seen.add(ps);
          rows.push(toMeta(it));
        }
      }
      rows.sort((a, b) => byTitleAr(a.name, b.name));
      const q = (extras.search || '').trim();
      const out = q ? rows.filter((x) => normTitle(x.name).indexOf(normTitle(q)) >= 0) : rows;
      const sk = catalogOffset(extras);
      return json({ metas: out.slice(sk, sk + CATALOG_PAGE_SIZE) });
    }

    // Cartoon Network shelf (مسلسلات وأفلام كرتون نتورك بالعربية)
    if (id === 'stardima-cn' || id === 'stardima-cn-movies') {
      const cnKey = id === 'stardima-cn' ? 'series' : 'movies';
      const g = INDEX.genres || {};
      const labels = g.labels || [];
      const cnSlugs = ['krton-ntork', 'ben10', 'okt-almghamr'];
      const cnIdxs = cnSlugs.map((s) => labels.findIndex((x) => x[0] === s)).filter((i) => i >= 0);
      const rows = [];
      const seen = new Set();
      for (const it of (((INDEX[cnKey] || {}).items) || [])) {
        if (isAlias(it[0])) continue;
        const ps = primarySlug(it[0]);
        if (seen.has(ps)) continue;
        const raw = ',' + (g.items[it[0]] || '') + ',' + (g.items[ps] || '') + ',';
        if (cnIdxs.some((i) => raw.includes(',' + i + ','))) {
          seen.add(ps);
          rows.push(toMeta(it));
        }
      }
      rows.sort((a, b) => byTitleAr(a.name, b.name));
      const q = (extras.search || '').trim();
      const out = q ? rows.filter((x) => normTitle(x.name).indexOf(normTitle(q)) >= 0) : rows;
      const sk = catalogOffset(extras);
      return json({ metas: out.slice(sk, sk + CATALOG_PAGE_SIZE) });
    }

    // Classic golden era (كرتون الطيبين والزمن الجميل - قبل 2005)
    if (id === 'stardima-classic' || id === 'stardima-classic-movies') {
      const cKey = id === 'stardima-classic' ? 'series' : 'movies';
      const g = INDEX.genres || {};
      const og = INDEX.ourGenres || {};
      const kzIdx = (g.labels || []).findIndex((x) => x[0] === 'krton-zman');
      const clIdx = (og.labels || []).indexOf('كلاسيكي (قبل 2000)');
      const rows = [];
      const seen = new Set();
      for (const it of (((INDEX[cKey] || {}).items) || [])) {
        if (isAlias(it[0])) continue;
        const ps = primarySlug(it[0]);
        if (seen.has(ps)) continue;
        const y = parseInt(it[3], 10);
        const rawG = ',' + (g.items[it[0]] || '') + ',' + (g.items[ps] || '') + ',';
        const rawOG = ',' + (og.items[it[0]] || '') + ',' + (og.items[ps] || '') + ',';
        const isKz = kzIdx >= 0 && rawG.includes(',' + kzIdx + ',');
        const isCl = clIdx >= 0 && rawOG.includes(',' + clIdx + ',');
        const isRetro = y > 1950 && y <= 2004;
        if (isKz || isCl || isRetro) {
          seen.add(ps);
          rows.push({ card: toMeta(it), year: y || 1995 });
        }
      }
      rows.sort((a, b) => (b.year - a.year) || byTitleAr(a.card.name, b.card.name));
      const q = (extras.search || '').trim();
      const out = q ? rows.filter((x) => normTitle(x.card.name).indexOf(normTitle(q)) >= 0) : rows;
      const sk = catalogOffset(extras);
      return json({ metas: out.map((x) => x.card).slice(sk, sk + CATALOG_PAGE_SIZE) });
    }

    // top-rated shelf: needs a real vote count, otherwise a 10.0 from three people wins
    if (id === 'stardima-top' || id === 'stardima-top-movies') {
      const key = id === 'stardima-top' ? 'series' : 'movies';
      const minVotes = 50;
      const rows = [];
      for (const it of (((INDEX[key] || {}).items) || [])) {
        if (isAlias(it[0])) continue;
        const ps = primarySlug(it[0]);
        const r = rOf('stardima:' + ps) || rOf('stardima:' + it[0]);
        if (!r || !r.vote || (r.votes || 0) < minVotes) continue;
        rows.push({ card: toMeta(it), vote: r.vote, votes: r.votes || 0 });
      }
      for (const x of jcStandalone(key)) {
        const card = jcCard(x, type);
        const r = rOf(card.id);
        if (!r || !r.vote || (r.votes || 0) < minVotes) continue;
        rows.push({ card, vote: r.vote, votes: r.votes || 0 });
      }
      rows.sort((a, b) => b.vote - a.vote || b.votes - a.votes || byTitleAr(a.card.name, b.card.name));
      const q = (extras.search || '').trim();
      const out = q ? rows.filter((x) => normTitle(x.card.name).indexOf(normTitle(q)) >= 0) : rows;
      const sk = catalogOffset(extras);
      return json({ metas: out.map((x) => x.card).slice(sk, sk + CATALOG_PAGE_SIZE) });
    }

    // measured-quality shelf: everything we probed at 720p or better, best first
    if (id === 'stardima-hd' || id === 'stardima-hd-movies') {
      const key = id === 'stardima-hd' ? 'series' : 'movies';
      const qs = (INDEX.quality && INDEX.quality.items) || {};
      const rows = (((INDEX[key] || {}).items) || [])
        .filter((it) => !isAlias(it[0]))
        .map((it) => ({ card: toMeta(it), h: (qs[it[0]] ? qs[it[0]].h : 0) }))
        .filter((x) => x.h >= 720);
      for (const x of jcStandalone(key)) rows.push({ card: jcCard(x, type), h: 1080 }); // FULL HD source
      rows.sort((a, b) => b.h - a.h || byTitleAr(a.card.name, b.card.name));
      const q = (extras.search || '').trim();
      const out = q ? rows.filter((x) => normTitle(x.card.name).indexOf(normTitle(q)) >= 0) : rows;
      const sk = catalogOffset(extras);
      return json({ metas: out.map((x) => x.card).slice(sk, sk + CATALOG_PAGE_SIZE) });
    }

    if (id === 'stardima-new' || id === 'stardima-new-movies') {
      const seenNew = new Set(); const fresh = [];
      try {
        for (const it of await newestShelf(key)) {
          const ps = primarySlug(it[0]);
          if (seenNew.has(ps)) continue;
          seenNew.add(ps); fresh.push(it);
        }
      } catch (e) { /* site offline */ }
      if (fresh.length === 0) {
        // Fallback to recent embedded entries if live fetch is unavailable
        const all = (((INDEX[key] || {}).items) || []);
        for (const it of all.slice(0, CATALOG_PAGE_SIZE)) {
          const ps = primarySlug(it[0]);
          if (seenNew.has(ps)) continue;
          seenNew.add(ps); fresh.push(it);
        }
      }
      const q = (extras.search || '').trim();
      const out = q ? fresh.filter((x) => normTitle(x[1]).indexOf(normTitle(q)) >= 0) : fresh;
      const sk = catalogOffset(extras);
      return json({ metas: out.map(toMeta).slice(sk, sk + CATALOG_PAGE_SIZE) });
    }
    let sorted = await sortedItems(key);
    sorted = sorted.filter((it) => !isAlias(it[0])); // duplicate uploads live under the primary entry
    if (extras.genre) sorted = sorted.filter((it) => genreMatches(it[0], extras.genre));
    // one unified list: our works plus every 1080p-only work we do not already carry
    const metas = sorted.map(toMeta);
    if (!extras.genre) {
      const extra = jcStandalone(key).map((x) => jcCard(x, type));
      if (extra.length) { metas.push(...extra); metas.sort((a, b) => byTitleAr(a.name, b.name)); }
    }
    if (type === 'series' && !extras.genre) {
      addDimaCards(metas, url.origin);
      metas.sort((a, b) => byTitleAr(a.name, b.name));
    }
    const tuned = applyQualitySort(metas, extras, type);
    if (tuned !== metas) { metas.length = 0; metas.push(...tuned); } // same array when nothing was asked for

    // Deduplicate identical IDs deterministically across the whole catalog first
    const seenIds = new Set();
    const dedupedMetas = [];
    for (const it of metas) {
      if (!seenIds.has(it.id)) {
        seenIds.add(it.id);
        dedupedMetas.push(it);
      }
    }
    const total = dedupedMetas.length;

    // Older installs (and ?mode=chunked) still ask for stardima-s3 / stardima-m2
    // style ids — keep serving those as 450-item slices so nothing breaks.
    const isChunkId = /^stardima-[sm]\d+$/.test(id);
    if (isChunkId || catalogMode(url) === 'chunked') {
      const chunks = Math.max(1, Math.ceil(total / CHUNK_SIZE));
      const c = Math.min(Math.max(1, chunkOf(id)), chunks);
      const chunkStart = (c - 1) * CHUNK_SIZE;
      let start = chunkStart;
      let end = Math.min(chunkStart + CHUNK_SIZE, total);
      if (extras.skip != null) {
        const sk = Math.max(0, Number.parseInt(extras.skip, 10) || 0);
        start = chunkStart + sk;
      } else if (extras.index != null) {
        const idx = Number.parseInt(extras.index, 10);
        if (Number.isFinite(idx) && idx >= 0) {
          start = Math.floor(idx / CHUNK_SIZE) * CHUNK_SIZE;
          end = Math.min(start + CHUNK_SIZE, total);
        }
      }
      return json({ metas: dedupedMetas.slice(start, Math.min(end, start + CHUNK_SIZE)) });
    }

    // Single mode: standard Stremio pagination (100 items per batch)
    if (extras.skip != null) {
      const sk = catalogOffset(extras);
      return json({ metas: dedupedMetas.slice(sk, sk + CATALOG_PAGE_SIZE) });
    }

    // Initial page load is the same for every client. Nuvio advances using the
    // declared pageSize and skip extra; do not infer protocol behavior from UA.
    return json({ metas: dedupedMetas.slice(0, CATALOG_PAGE_SIZE) });
  }

  // /meta/{type}/{id}.json  (id = tt<imdb> when we know it, otherwise stardima:{slug})
  if (path.startsWith('/meta/')) {
    const m = /^\/meta\/([^/]+)\/([^/]+)$/.exec(path);
    if (!m) return notFound();
    const type = m[1];
    const requestedMetaId = decodeURIComponent(m[2]);
    // A linked work can be asked for by IMDb or TMDB — translate it to our own key.
    const metaIdArg = externalKeyArg(requestedMetaId, type) || await resolveUnknownExternal(requestedMetaId, type);
    if (metaIdArg == null) return notFound();
    if (metaIdArg.startsWith('dimanative-')) {
      const w = type === 'series' && dimaNativeEntries().find(w => dimaNativeKey(w) === metaIdArg);
      if (!w) return notFound();
      return json({ meta: { ...dimaNativeCard(w, url.origin), videos: dimaNativeVideos(w) } });
    }
    if (metaIdArg.startsWith('dimatoon-')) {
      if (type !== 'series') return notFound();
      const s = dimaFind(metaIdArg.split(':')[0]);
      if (!s) return notFound();
      return json({ meta: { ...dimaCard(s, url.origin), videos: dimaVideos(s) } });
    }
    const jcm = jcResolve(metaIdArg);
    if (jcm) {
      if (jcm.kind === 'series') {
        const it = jcSeriesOf(jcm.id);
        if (!it) return notFound();
        const videos = (it.episodes || []).map((e, i) => ({
          // standard shape: <metaId>:<season>:<episode> — Nuvio parses these numbers
          id: publicKey('jcseries-' + it.id) + ':' + (e[2] || 1) + ':' + (e[1] || i + 1),
          title: 'الحلقة ' + (e[1] || i + 1),
          season: e[2] || 1, episode: e[1] || i + 1, episodeId: e[0],
        }));
        const rrS = rOf('jcseries-' + it.id);
        return json({ meta: {
          id: publicKey('jcseries-' + it.id), type: 'series', name: it.title,
          poster: it.poster || artOf(rrS), background: backOf(rrS),
          description: (rrS ? (rrS.vote ? `★ ${rrS.vote}/10 من TMDB\n` : '') + (rrS.overview ? rrS.overview + '\n' : '') : '') + (it.desc || ''),
          genres: [String(it.genre || '').replace(/^كوكب\s*/, '')].filter(Boolean), videos,
        } });
      }
      const it = jcMovieOf(jcm.id) || jcSeriesOf(jcm.id); // be forgiving about type mix-ups
      if (!it) return notFound();
      if (it.episodes && (type !== 'movie' || (it.episodes || []).length > 1)) {
        const videos = (it.episodes || []).map((e, i) => ({
          id: publicKey('jcseries-' + it.id) + ':' + (e[2] || 1) + ':' + (e[1] || i + 1),
          title: 'الحلقة ' + (e[1] || i + 1),
          season: e[2] || 1, episode: e[1] || i + 1, episodeId: e[0],
        }));
        return json({ meta: { id: publicKey('jcseries-' + it.id), type: 'series', name: it.title, poster: it.poster || undefined, description: it.desc || undefined, genres: [String(it.genre || '').replace(/^كوكب\s*/, '')].filter(Boolean), videos } });
      }
      const rrM = rOf('jcartoon-' + it.id);
      return json({ meta: {
        id: publicKey('jcartoon-' + it.id), type: 'movie', name: it.title,
        poster: it.poster || artOf(rrM), background: backOf(rrM),
        description: (rrM ? (rrM.vote ? `★ ${rrM.vote}/10 من TMDB\n` : '') + (rrM.overview ? rrM.overview + '\n' : '') : '') + (it.desc || ''),
        genres: [String(it.genre || '').replace(/^كوكب\s*/, '')].filter(Boolean),
      } });
    }
    const slug = metaIdArg.replace(/^stardima:/, '').split(':')[0];
    const ck = 'meta:' + type + ':' + slug + ':' + requestedMetaId;
    const hit = _cache.get(ck);
    if (hit && Date.now() - hit.t < 30 * 60 * 1000) return json(hit.v);
    const meta = (type === 'series' || type === 'movie') ? await metaWithSlugFallback(slug, type) : null;
    if (!meta) return notFound();
    const responseMetaId = /^(?:tt\d+|tmdb:\d+)$/.test(requestedMetaId) ? requestedMetaId : publicId(slug);
    meta.id = responseMetaId;
    meta.imdb_id = IDS[slug] || undefined;
    meta.moviedb_id = TMDB[slug] ? Number(TMDB[slug].id) : undefined;
    const gs = genreBreakdown(slug); if (gs.length) meta.genres = gs;
    const ps = primarySlug(slug);
    const qh = qOf(slug) || qOf(ps);
    if (qh) meta.description = `الجودة الحقيقية: ${qh}p\n` + (meta.description || '');
    const rr = rOf('stardima:' + slug) || rOf('stardima:' + ps);
    if (rr) {
      const bk = backOf(rr);
      if (bk) meta.background = bk;
      if (!meta.poster) meta.poster = artOf(rr);
      const head = rr.vote ? `★ ${rr.vote}/10 من TMDB\n` : '';
      const body = rr.overview ? rr.overview + '\n' : '';
      if (head || body) meta.description = head + body + (meta.description || '');
    }
    const audioBadge = langLabel(slug, meta.name || '');
    if (audioBadge) {
      meta.description = `【${audioBadge}】\n` + (meta.description || '');
    }
    // Show which versions this work has (dubbed / subbed / uncut …) on the entry itself.
    const fm = familyOf(slug);
    if (fm && fm.fam.members.length > 1) {
      const langs = [...new Set(fm.fam.members.map((m) => (m.label || '').split(' · نسخة')[0]).filter(Boolean))];
      const copies = fm.fam.members.length - langs.length;
      const line = 'النسخ المتوفرة: ' + langs.join(' · ') + (copies > 0 ? (langs.length ? ' · ' : '') + copies + ' نسخة إضافية' : '');
      meta.description = line + '\n' + (meta.description || '');
    }
    let out;
    if (type === 'movie') {
      out = { meta: { ...meta, videos: undefined } };
    } else {
      const spine = fm ? fm.primary : slug;
      const epMap = fm ? ((INDEX.families.epMap || {})[fm.primary] || {}) : {};
      const own = new Map();
      for (const v of meta.videos || []) own.set((v.season || 1) + ':' + (v.episode || 1), v);
      const nb = (k) => k.split(':').map(Number);
      const allKeys = [...new Set([...Object.keys(epMap), ...own.keys()])];
      // the site occasionally stores a garbled episode number (e.g. 1920 instead of 19):
      // park those at the end and label them as extras instead of "الحلقة 1920"
      const weird = (k) => nb(k)[1] > 400;
      const keys = allKeys.filter((k) => !weird(k)).sort((a, b) => {
        const [as, ae] = nb(a); const [bs, be] = nb(b);
        return as - bs || ae - be;
      }).concat(allKeys.filter(weird).sort());
      const epIdOf = (v) => v.episodeId || String(v.id || '').split(':').pop();
      meta.videos = keys.map((k) => {
        const sN = Number(k.split(':')[0]) || 1; const eN = Number(k.split(':')[1]) || 1;
        const v = own.get(k);
        if (v) {
          const publicVideo = { ...v };
          delete publicVideo.seasonExplicit;
          return { ...publicVideo, id: /^(?:tt\d+|tmdb:\d+)$/.test(responseMetaId) ? `${responseMetaId}:${sN}:${eN}` : 'stardima:' + spine + ':' + epIdOf(v) };
        }
        // episode exists only in another edition → play it from there
        const list = epMap[k] || [];
        const pick = list.find((x) => x[0] !== spine) || list[0];
        if (!pick) return null;
        const title = eN > 400 ? 'حلقة إضافية' : 'الحلقة ' + eN;
        return { id: /^(?:tt\d+|tmdb:\d+)$/.test(responseMetaId) ? `${responseMetaId}:${sN}:${eN}` : 'stardima:' + pick[0] + ':' + pick[1], title, season: sN, episode: eN, episodeId: pick[1] };
      }).filter(Boolean);
      out = { meta };
    }
    // Empty transient metadata must not poison the detail screen for 30 minutes.
    if (type === 'movie' || out.meta.videos?.length) _cache.set(ck, { t: Date.now(), v: out });
    return json(out);
  }

  // /stream/{type}/{id}.json — servers health-ordered, resolved lazily at playback
  if (path.startsWith('/stream/')) {
    const m = /^\/stream\/([^/]+)\/([^/]+)$/.exec(path);
    if (!m) return notFound();
    const type = m[1];
    const metaRequests = new Map();
    const seriesMeta = key => {
      if (!metaRequests.has(key)) metaRequests.set(key, streamSeriesMeta(key));
      return metaRequests.get(key);
    };
    // A linked work may arrive as IMDb or TMDB, with an optional season/episode tail.
    let streamId = decodeURIComponent(m[2]);
    const ext = /^(?:tt\d+|tmdb:\d+)(?::(\d+):(\d+))?$/.exec(streamId);
    if (ext) {
      const local = externalKeyArg(streamId, type) || await resolveUnknownExternal(streamId, type);
      if (!local) return streamJson({ streams: [] });
      const k = local.split(':')[0];
      if (/^jc/.test(k)) {
        streamId = k + (ext[1] ? ':' + ext[1] + ':' + ext[2] : '');
      } else if (type === 'movie') {
        streamId = 'stardima:' + k;
      } else {
        const hit = ext[1]
          ? await resolveEpisodeId(k, Number(ext[1]), Number(ext[2]))
          : await firstEpisodeId(k);
        if (!hit || !hit.epId) return playbackUnavailable('metadata_unavailable', url.origin);
        streamId = 'stardima:' + hit.slug + ':' + hit.epId;
      }
    }
    if (streamId.startsWith('dimanative-')) {
      const m = /^(dimanative-\d+):1:(\d+)$/.exec(streamId);
      const w = type === 'series' && m && dimaNativeEntries().find(w => dimaNativeKey(w) === m[1]);
      const e = w && w.episodes.find(e => e[1] === Number(m[2]) && e[2]);
      const media = e && e[3];
      if (!media || !/^https:\/\//.test(media)) return streamJson({ streams: [] });
      return streamJson({ streams: [{ name: 'ديما تون · مباشر', title: w.name + ' — الحلقة ' + e[1], url: media,
        behaviorHints: { notWebReady: true, bingeGroup: dimaNativeKey(w), filename: dimaNativeKey(w) + '-E' + e[1] + '.mp4' } }] });
    }
    if (streamId.startsWith('dimatoon-')) {
      if (type !== 'series') return notFound();
      const match = /^(dimatoon-[^:]+):(\d+):(\d+)$/.exec(streamId);
      const s = match && dimaFind(match[1]);
      return streamJson({ streams: s ? dimaIndependentStreams(s, Number(match[2]), Number(match[3])) : [] });
    }
    const jcs = jcResolve(streamId);
    if (jcs) {
      if (jcs.kind === 'movie') {
        const it = jcMovieOf(jcs.id);
        if (it) {
          const fresh = await jcUrlForMovie(it.id);
          if (!fresh) return playbackUnavailable('secondary_unavailable', url.origin);
          return streamJson({ streams: jcStreams(fresh, url.origin, it.title, 'jcartoon') });
        }
        const alt = jcSeriesOf(jcs.id);            // it may be a series listed as a film
        if (!alt) return notFound();
        const ep0 = jcPickEpisode(alt, []);
        const fresh0 = ep0 ? await jcUrlForEpisode(ep0[0]) : null;
        if (!fresh0) return playbackUnavailable('secondary_unavailable', url.origin);
        return streamJson({ streams: jcStreams(fresh0, url.origin, alt.title, 'jcartoon') });
      }
      const it = jcSeriesOf(jcs.id);
      if (!it) return notFound();
      const ep = jcPickEpisode(it, jcs.tail);
      if (!ep) return streamJson({ streams: [] });
      const fresh = await jcUrlForEpisode(ep[0]);
      if (!fresh) return playbackUnavailable('secondary_unavailable', url.origin);
      return streamJson({ streams: jcStreams(fresh, url.origin, 'الحلقة ' + (ep[1] || ''), 'jcartoon') });
    }
    const raw = streamId.replace(/^stardima:/, '');
    if (type !== 'series' && type !== 'movie') return notFound();
    const parts = raw.split(':');
    const epId = parts.length >= 2 && /^\d+$/.test(parts[parts.length - 1]) ? parts[parts.length - 1] : null;
    const slug = epId ? parts.slice(0, -1).join(':') : parts[0];
    if (!epId && !slug) return streamJson({ streams: [] });

    // Series with no episode chosen: fall back to the first one.
    let useEpId = epId;
    if (!useEpId && type === 'series') {
      try {
        const mm = await seriesMeta(slug);
        const v = (mm && mm.videos) || [];
        if (v.length) useEpId = v[0].episodeId || String(v[0].id).split(':').pop();
      } catch (e) { /* none */ }
    }
    if (type === 'series' && !useEpId) return playbackUnavailable('metadata_unavailable', url.origin);

    // Which uploads of this work exist? (dubbed / subbed / uncut …)
    const fam = familyOf(slug);
    // Keep one canonical SxxExx coordinate for every language/upload copy. Nuvio
    // can then match the next episode by both bingeGroup and filename.
    let playbackSeason = 1, playbackEpisode = 1;
    if (type === 'series') {
      try {
        const mm = await seriesMeta(slug);
        const vv = ((mm && mm.videos) || []).find((x) => String(x.episodeId || String(x.id).split(':').pop()) === String(useEpId));
        if (vv) { playbackSeason = Number(vv.season) || 1; playbackEpisode = Number(vv.episode) || 1; }
      } catch (e) { /* retain safe defaults */ }
    }
    const targets = []; // [{ memberSlug, label, epId }]
    if (fam) {
      const seasonEpisode = useEpId ? keyOfEpisode(fam.primary, slug, useEpId) : null;
      if (seasonEpisode) {
        const se = seasonEpisode.split(':');
        playbackSeason = Number(se[0]) || playbackSeason;
        playbackEpisode = Number(se[1]) || playbackEpisode;
      }
      for (const m of fam.fam.members) {
        if (fam.fam.sec !== 'series') {
          // every movie upload is the full film — no episode map needed
          targets.push({ memberSlug: m.slug, label: m.label, epId: null });
          continue;
        }
        if (!seasonEpisode) continue;
        const ep = memberEpisode(fam.primary, m.slug, seasonEpisode.split(':')[0], seasonEpisode.split(':')[1]);
        if (ep) targets.push({ memberSlug: m.slug, label: m.label, epId: ep });
      }
    }
    if (!targets.length) {
      const idxItem = (((INDEX[type === 'movie' ? 'movies' : 'series'] || {}).items) || []).find((it) => it[0] === slug);
      const itemTitle = idxItem ? idxItem[1] : '';
      targets.push({ memberSlug: slug, label: langLabel(slug, itemTitle), epId: useEpId || null });
    }

    // Resolve secondary copies concurrently; never let them delay primary discovery.
    const jcFirst = [];
    const jcDeadline = Date.now() + 2500;
    const jcTask = (async () => {
    try {
      const movieHit = type === 'movie' ? jcMapMovie(slug) : null;
      if (movieHit) {
        const fresh = await jcUrlForMovie(movieHit.id);
        if (fresh) jcFirst.push(...jcStreams(fresh, url.origin, 'نسخة كاملة', 'jcartoon'));
      }
      // series: match the episode by its number in the original
      const seriesHit = type === 'series' ? jcMapSeries(slug) : null;
      if (seriesHit && !jcFirst.length) {
        const jcS = jcSeriesOf(seriesHit.id);
        let epNo = null;
        if (jcS) {
          try {
            const mm = await seriesMeta(slug);
            const v = ((mm && mm.videos) || []).find((x) => String(x.episodeId || String(x.id).split(':').pop()) === String(useEpId));
            if (v) epNo = v.episode || null;
          } catch (e) { /* fall through */ }
        }
        // a fuzzy title match (their "Slugterra Ascension" vs our "Slugterra") must not
        // swap in a different season/edition: episode counts have to line up
        let fuzzyOk = true;
        if (jcS && seriesHit.how && seriesHit.how.indexOf('fuzzy') === 0) {
          try {
            const mm2 = await seriesMeta(slug);
            const ours = ((mm2 && mm2.videos) || []).length;
            const theirs = (jcS.episodes || []).length;
            fuzzyOk = ours > 0 && theirs > 0 && Math.abs(ours - theirs) <= 1;
          } catch (e) { fuzzyOk = false; }
        }
        const jcEp = (jcS && fuzzyOk && epNo != null) ? (jcS.episodes || []).find((e) => String(e[1]) === String(epNo)) : null;
        if (jcEp) {
          const fresh = await jcUrlForEpisode(jcEp[0]);
          if (fresh) jcFirst.push(...jcStreams(fresh, url.origin, 'الحلقة ' + epNo, 'jcartoon'));
        }
      }
    } catch (e) { /* jcartoon down → Stardima streams still answer */ }
    })();

    const origin = url.origin;
    const collected = [];
    let sourceUnavailable = false;
    const targetRows = await mapLimit(targets, 4, async (t) => {
      const rows = [];
      const ck = t.epId ? 'servers:' + t.epId : 'movieServers:' + t.memberSlug;
      let list = null;
      const hit = _cache.get(ck);
      if (hit && Date.now() - hit.t < 10 * 60 * 1000) list = hit.v;
      if (!list) {
        let result;
        try {
          let discovery = _streamServerFlights.get(ck);
          if (!discovery && _streamServerFlights.size < 100) {
            discovery = withTimeout(t.epId ? getServers(t.epId) : getMovieServers(t.memberSlug), 5000, null)
              .finally(() => _streamServerFlights.delete(ck));
            _streamServerFlights.set(ck, discovery);
          }
          result = discovery ? await discovery : null;
          if (!result) sourceUnavailable = true;
        }
        catch (e) { result = null; sourceUnavailable = true; }
        if (result && result.blocked) {
          const msg = result.reason === 'login_required' ? 'يتطلب تسجيل الدخول' : 'يتطلب عضوية VIP';
          rows.push({ name: NAME, title: msg, externalUrl: BASE + '/membership' });
          return rows;
        }
        // nothing to play and nothing hidden: the source is still encoding this one,
        // so say that instead of showing an empty list and looking broken
        if (result && !(result.servers || []).length && result.pending) {
          rows.push({ name: NAME, title: 'قيد المعالجة عند المصدر — ما نزلت روابطه بعد، جرّبه لاحقًا', externalUrl: result.watch_url || BASE + '/' });
          return rows;
        }
        list = (result && result.servers) || [];
        if (list.length) _cache.set(ck, { t: Date.now(), v: list });
      }
      list = await orderServers(list, {
        maxProbe: 4, verifyBudget: 1200,
        waitUntil: pr => { try { ctx && ctx.waitUntil(pr); } catch (e) { /* no ctx */ } },
      });
      const qh = qOf(t.memberSlug); // the measured ceiling for this copy of the work
      const failed = [];
      let shownHere = 0;
      const sourceKey = (name) => {
        const n = String(name || '').toLowerCase();
        if (/uqload|strema/.test(n)) return 'uqload';
        if (/mixdrop|mix/.test(n)) return 'mixdrop';
        if (/streamhg|streamwish|wish/.test(n)) return 'streamhg';
        return n.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'source';
      };
      const copyKey = String(t.label || 'default').toLowerCase().replace(/[^a-z0-9\u0600-\u06ff]+/g, '-').replace(/^-|-$/g, '') || 'default';
      const episodeFilename = (srv) => `stardima-${copyKey}-${sourceKey(srv.name)}-S${String(playbackSeason).padStart(2, '0')}E${String(playbackEpisode).padStart(2, '0')}.mp4`;
      const bingeGroup = (srv) => `stardima|${copyKey}|${sourceKey(srv.name)}`;
      const isUqloadServer = (srv) => /uqload|strema\.top/i.test(
        (srv.name || '') + ' ' + (srv.embedUrl || '') + ' ' + (unwrapEmbed(srv.embedUrl) || ''),
      );
      const isLulustreamServer = (srv) => /lulustream|luplaylu\.com/i.test(
        (srv.name || '') + ' ' + (srv.embedUrl || '') + ' ' + (unwrapEmbed(srv.embedUrl) || ''),
      );
      const embedProxyPath = (srv) => isLulustreamServer(srv) ? '/proxy/embed.m3u8' : '/proxy/embed';
      for (const srv of (list || [])) {
        // Wrappers aside, judge the host that actually serves the file.
        const realUrl = unwrapEmbed(srv.embedUrl);
        const isUqload = isUqloadServer(srv);
        const isLulustream = isLulustreamServer(srv);
        const health = serverHealth(srv);
        // Keep Relay links explicit for both hosts whenever the private service is
        // configured. Uqload's probe can succeed at the Worker edge while its player
        // route still returns 404, so health must not hide the Deno path.
        const relayUrl = (isLulustream || isUqload) ? await relayEmbedUrl(srv.embedUrl, env) : null;
        if (isLulustream && relayUrl) {
          rows.push({
            name: srv.name + ' · سحابي Relay',
            title: (t.label ? t.label + ' · ' : '') + 'بروكسي وسائط احتياطي خارج Cloudflare مع تحويلات CDN آمنة',
            url: relayUrl,
            behaviorHints: { notWebReady: true, bingeGroup: bingeGroup(srv), filename: episodeFilename(srv) },
          });
        }
        if (isUqload && relayUrl) {
          rows.push({
            name: srv.name + (qh ? ' · ' + arabicNum(qh) + 'p' : '') + ' · Relay احتياطي',
            title: (t.label ? t.label + ' · ' : '') + 'بروكسي وسائط مقيّد خارج Cloudflare مع رابط موقّع',
            url: relayUrl,
            behaviorHints: { notWebReady: true, bingeGroup: bingeGroup(srv), filename: episodeFilename(srv) },
          });
        }
        // Experimental no-proxy Uqload path: resolve a fresh player URL and hand it
        // to Nuvio with the provider's Referer. Some Workers fail the media probe even
        // when a client-side player can fetch the same URL. Never expose the known
        // promo path; retain a Cloudflare-only row as an independent fallback.
        if (isUqload) {
          if (health === 'bad') failed.push(srv);
          const marks = qh ? ' · ' + arabicNum(qh) + 'p' : '';
          let direct = null;
          // 1.2s front budget only: on a cache miss the Relay row leads this
          // response while resolution finishes in the background and fills
          // the 10m cache, so reopening (or the next episode request after
          // warm-up) leads with the direct row without hammering Uqload.
          try {
            direct = serverResolved(srv) || await directResolver.resolveFront(srv.embedUrl, env, ctx);
          } catch (e) { direct = null; }
          if (direct && direct.url && ['hls', 'mp4'].includes(direct.type)
              && isSafePublicHttpsUrl(direct.url) && !/\/taunt\/promo\//i.test(direct.url)) {
            const requestHeaders = mediaRequestHeaders(direct.referer || 'https://uqload.vc/', {
              'User-Agent': UA, Accept: '*/*',
            });
            rows.push({
              name: srv.name + marks + ' · مباشر مع الترويسات',
              title: (t.label ? t.label + ' · ' : '') + 'رابط مباشر — Referer وOrigin من المصدر قبل خيار البروكسي',
              url: direct.url,
              behaviorHints: {
                notWebReady: true,
                bingeGroup: bingeGroup(srv),
                filename: episodeFilename(srv),
                proxyHeaders: { request: requestHeaders },
              },
            });
          }
          // Cloudflare-edge Uqload resolution 404s in production while direct
          // and Relay play; only keep it when there is no Relay alternative.
          if (!relayUrl) rows.push({
            name: srv.name + marks + ' · سحابي Cloudflare',
            title: (t.label ? t.label + ' · ' : '') + 'خيار مستقل عبر Cloudflare فقط؛ يتجاوز Relay ويظل مقيّدًا بالمضيف والتوقيع',
            url: `${origin}${embedProxyPath(srv)}?u=${b64url(srv.embedUrl)}&n=${b64url(srv.name || '')}&cf=1`,
            behaviorHints: { notWebReady: true, bingeGroup: bingeGroup(srv), filename: episodeFilename(srv) },
          });
          // Always keep the provider page as a last-resort viewing option,
          // even when Relay is configured: if every proxied route fails on
          // the client, the user can still open the episode externally.
          rows.push({
            name: srv.name + marks + ' · فتح خارجي',
            title: (t.label ? t.label + ' · ' : '') + 'صفحة Uqload الأصلية كخيار أخير',
            externalUrl: realUrl || srv.embedUrl,
          });
          continue;
        }
        if (health === 'bad' && !isLulustream) { failed.push(srv); continue; }
        const edgeDead = !!DEAD_FROM_EDGE && health !== 'ok'
          && DEAD_FROM_EDGE.test((srv.name || '') + ' ' + (realUrl || ''));
        const bits = [];
        if (t.label) bits.push(t.label);
        if (edgeDead) bits.push('قد لا يعمل');
        // what you pick matters: show the real quality and whether the host answered.
        // qh was measured on Uqload's copy, so it is only shown on that row.
        const marks = [];
        if (qh && /uqload|strema\.top/i.test((srv.name || '') + ' ' + (srv.embedUrl || ''))) marks.push(arabicNum(qh) + 'p');
        if (serverHealth(srv) === 'ok') marks.push('✓ يعمل');
        const resolved = serverResolved(srv);
        const baseName = srv.name + (marks.length ? ' · ' + marks.join(' · ') : '');
        const baseTitle = bits.length ? bits.join(' · ') : (srv.is_vip ? 'VIP' : srv.name);
        if (resolved && resolved.url && isSafePublicHttpsUrl(resolved.url)
            && !/\/taunt\/promo\//i.test(resolved.url)) {
          const requestHeaders = mediaRequestHeaders(resolved.referer, { 'User-Agent': UA, Accept: '*/*' });
          rows.push({
            name: baseName + ' · مباشر',
            title: baseTitle + ' · تشغيل فوري بدون بروكسي',
            url: resolved.url,
            behaviorHints: {
              notWebReady: true,
              bingeGroup: bingeGroup(srv),
              filename: episodeFilename(srv),
              proxyHeaders: { request: requestHeaders },
            },
          });
        }
        // Keep a true Cloudflare-only alternative for Relay-supported hosts; the
        // explicit flag prevents the Worker from redirecting it back to Deno.
        const separateRelayFallback = isLulustream || isUqload;
        if (!(isUqload && relayUrl)) rows.push({
          name: baseName + (separateRelayFallback ? ' · سحابي Cloudflare' : ' · سحابي'),
          title: baseTitle + (separateRelayFallback
            ? ' · خيار مستقل عبر Cloudflare فقط؛ يتجاوز Relay'
            : ' · عبر السحابة (Cloudflare)'),
          url: `${origin}${embedProxyPath(srv)}?u=${b64url(srv.embedUrl)}&n=${b64url(srv.name || '')}${separateRelayFallback ? '&cf=1' : ''}`,
          behaviorHints: { notWebReady: true, bingeGroup: bingeGroup(srv), filename: episodeFilename(srv) },
        });
        if (realUrl || srv.embedUrl) {
          rows.push({
            name: baseName + ' · فتح خارجي',
            title: baseTitle + ' · صفحة المصدر الأصلية كخيار أخير',
            externalUrl: realUrl || srv.embedUrl,
          });
        }
        shownHere++;
      }
      // Every host failed the six-second probe. Playback retries five times with a
      // backoff and often gets through where the quick probe did not, so offer the best
      // of them anyway — clearly marked, never with a ✓ it did not earn.
      if (!shownHere && failed.length) {
        // Uqload is represented by its official page above, not another gated HLS retry.
        const srv = failed.find(candidate => !isUqloadServer(candidate));
        if (srv) {
          rows.push({
            name: srv.name + (isLulustreamServer(srv) ? ' · سحابي' : ''),
            title: 'ما جاوب في الفحص السريع — قد يشتغل عند التشغيل',
            url: `${origin}${embedProxyPath(srv)}?u=${b64url(srv.embedUrl)}&n=${b64url(srv.name || '')}`,
            behaviorHints: { notWebReady: true, bingeGroup: bingeGroup(srv), filename: episodeFilename(srv) },
          });
        }
      }
      return rows;
    });
    for (const rows of targetRows) collected.push(...rows);
    // Prefer Dima only when the audited title mapping and exact part/episode exist.
    // Otherwise this stays empty and the usual Stardima/JCartoon order is unchanged.
    let dimaBackup = [];
    try {
      if (type === 'series') {
        const mm = await seriesMeta(slug);
        const v = ((mm && mm.videos) || []).find((x) => String(x.episodeId || String(x.id).split(':').pop()) === String(useEpId));
        // Inferred listing-order seasons are for display only. Dima linking requires
        // an explicit season label and both exact coordinates from the source metadata.
        if (v && v.seasonExplicit === true && v.season != null && v.episode != null) {
          dimaBackup = dimaStreams(slug, v.season, v.episode);
        }
      }
    } catch (e) { /* no eligible Dima source for this episode */ }
    await withTimeout(jcTask, Math.max(0, jcDeadline - Date.now()), undefined);
    const isLuluStream = (s) => /lulustream|luplaylu/i.test(s.name || '');
    const luluProxy = collected.filter((s) => isLuluStream(s) && (s.name || '').includes('سحابي') && s.url);
    const luluDirect = collected.filter((s) => isLuluStream(s) && (s.name || '').includes('مباشر') && s.url);
    const luluRows = new Set([...luluProxy, ...luluDirect]);
    const directFast = collected.filter((s) => (s.name || '').includes('مباشر') && !luluRows.has(s));
    const externalLinks = collected.filter((s) => !!s.externalUrl && !s.url);
    const cloudFallback = collected.filter((s) => !(s.name || '').includes('مباشر') && !s.externalUrl && !luluRows.has(s));
    // Stardima's resolved direct links lead. Every direct URL with a successful
    // resolution precedes its cloud/Relay alternative; Dima remains an explicit
    // backup after Stardima/JCartoon options, never the temporary primary.
    const finalStreams = [...directFast, ...luluDirect, ...cloudFallback, ...luluProxy, ...jcFirst, ...dimaBackup, ...externalLinks];
    if (!finalStreams.length) return playbackUnavailable(sourceUnavailable ? 'source_unavailable' : 'no_sources', url.origin);
    return streamJson({ streams: finalStreams });
  }


  // Resolve the host embed fresh at playback time. The .m3u8 alias helps native
  // players recognize Lulustream's HLS response before reading its MIME headers.
  if (path === '/proxy/embed' || path === '/proxy/embed.m3u8') {
    const embedUrl = unb64url(url.searchParams.get('u') || '');
    if (!embedUrl) return textResponse('missing embed', 400);
    if (!isPermittedHost(embedUrl) || !isPermittedHost(unwrapEmbed(embedUrl))) {
      console.warn('[proxy/embed] rejected embed host', safeTargetHost(unwrapEmbed(embedUrl)));
      return textResponse('forbidden embed domain', 403);
    }
    const origin = url.origin;
    const cloudflareOnly = url.searchParams.get('cf') === '1';
    const relayLocation = cloudflareOnly ? null : await relayEmbedUrl(embedUrl, env);
    if (relayLocation) return new Response(null, { status: 307, headers: {
      Location: relayLocation, 'Cache-Control': 'no-store', ...CORS_HEADERS,
    } });
    let lastStatus = 0;
    // Hosts refuse in bursts: hammering them four times in the same second never
    // helps, so the retries are spread out instead.
    const backoff = [0, 500, 1300, 2600, 4000];
    for (let attempt = 0; attempt < backoff.length; attempt++) {
      if (backoff[attempt]) await new Promise((r) => setTimeout(r, backoff[attempt]));
      try {
        const r = await resolveHost(embedUrl);
        if (!r || !r.url) { lastStatus = 404; continue; }
        if (!isSafePublicHttpsUrl(r.url)) {
          console.warn('[proxy/embed] rejected resolved media host', safeTargetHost(r.url));
          return textResponse('forbidden resolved target', 403);
        }
        const mediaHost = safeTargetHost(r.url);
        if (r.type === 'hls') {
          const fetched = await fetchAllowed(r.url, {
            headers: mediaRequestHeaders(r.referer, { 'User-Agent': UA, Accept: '*/*' }),
          }, 12000, fetch, [], [mediaHost], true);
          if (fetched.forbidden) {
            console.warn('[proxy/embed] rejected redirect host', safeTargetHost(fetched.url));
            return textResponse('forbidden redirect destination', 403);
          }
          if (fetched.tooManyRedirects) return textResponse('too many upstream redirects', 508);
          const up = fetched.response;
          lastStatus = up.status;
          if (!up.ok) continue; // try a fresh CDN edge
          const txt = await readResponseText(up, { maxBytes: 1024 * 1024, deadline: fetched.deadline });
          let rw;
          try { rw = await rewriteM3u8Scoped(txt, fetched.url, r.referer, origin, env && env.STARDIMA_PROXY_SECRET); }
          catch (e) {
            console.warn('[proxy/embed] rejected playlist media host', safeTargetHost(fetched.url));
            return textResponse('dynamic media proxy signing is not configured', 503);
          }
          return playlistResponse(url.searchParams.get('q') === 'best' ? (forceBestVariant(rw) || rw) : rw);
        }
        if (r.type === 'mp4') {
          // Range/seek requests use a signed, target-scoped proxy URL for dynamic CDN hosts.
          let targetLocation;
          try { targetLocation = await proxiedRawScoped(origin, r.url, r.referer, env && env.STARDIMA_PROXY_SECRET); }
          catch (e) { return textResponse('dynamic media proxy signing is not configured', 503); }
          return new Response(null, { status: 307, headers: {
            Location: targetLocation, 'Cache-Control': 'no-store', ...CORS_HEADERS,
          } });
        }
        const hdrs = mediaRequestHeaders(r.referer, { 'User-Agent': UA, Accept: '*/*' });
        const range = req.headers.get('range'); if (range) hdrs.Range = range;
        const fetched = await fetchAllowed(r.url, { headers: hdrs }, 20000, fetch, [], [mediaHost], true);
        if (fetched.forbidden) {
          console.warn('[proxy/embed] rejected redirect host', safeTargetHost(fetched.url));
          return textResponse('forbidden redirect destination', 403);
        }
        if (fetched.tooManyRedirects) return textResponse('too many upstream redirects', 508);
        const up = fetched.response;
        lastStatus = up.status;
        if (!up.ok) continue;
        return passthrough(up, req);
      } catch (e) {
        console.error('[proxy/embed] resolve error', { host: safeTargetHost(embedUrl), error: safeErrorName(e) });
        lastStatus = 502;
      }
    }
    return textResponse('could not resolve a working stream edge (last status ' + lastStatus + ')', lastStatus || 502);
  }

  // /proxy?u=<b64url>&r=<b64url>  (also accepts legacy /proxy/<encoded absolute url>)
  if (path === '/proxy' || path.startsWith('/proxy/')) {
    let target, referer, signedScope = false;
    const signedToken = url.searchParams.get('s');
    if (signedToken) {
      const claims = await verifyRouteToken(signedToken, env && env.STARDIMA_PROXY_SECRET, 'proxy-media');
      if (!claims || typeof claims.target !== 'string' || typeof claims.referer !== 'string') {
        return textResponse('invalid media signature', 403);
      }
      target = claims.target;
      referer = claims.referer || undefined;
      signedScope = true;
    } else {
      const targetParam = url.searchParams.get('u');
      const refParam = url.searchParams.get('r');
      try {
        target = targetParam ? unb64url(targetParam) : decodeURIComponent(path.slice(7));
        referer = refParam ? unb64url(refParam) : undefined;
      } catch (e) { return textResponse('bad target', 400); }
    }
    if (!/^https:\/\//i.test(target || '') || !isSafePublicHttpsUrl(target)) {
      console.warn('[proxy] rejected media host', safeTargetHost(target));
      return textResponse('forbidden media target', 403);
    }
    if (!signedScope && !isAllowedProxyUrl(target)) {
      console.warn('[proxy] rejected media host', safeTargetHost(target));
      return textResponse('forbidden target domain', 403);
    }
    try {
      const hdrs = mediaRequestHeaders(referer, { 'User-Agent': UA, Accept: '*/*' });
      const range = req.headers.get('range'); if (range) hdrs.Range = range;
      const targetHost = safeTargetHost(target);
      let up = null, finalTarget = target, finalDeadline = null, lastErr = null;
      for (let i = 0; i < 3; i++) {
        if (i) await sleep(250 * i);
        try {
          const fetched = await fetchAllowed(target, { headers: hdrs }, 15000, fetch,
            [], signedScope ? [targetHost] : [], signedScope);
          if (fetched.forbidden) {
            console.warn('[proxy] rejected redirect host', safeTargetHost(fetched.url));
            return textResponse('forbidden redirect destination', 403);
          }
          if (fetched.tooManyRedirects) return textResponse('too many upstream redirects', 508);
          up = fetched.response;
          finalTarget = fetched.url;
          finalDeadline = fetched.deadline;
        } catch (e) {
          lastErr = e;
          console.error('[proxy] upstream attempt failed', { host: targetHost, error: safeErrorName(e) });
          up = null;
          continue;
        }
        if (up.ok) break;
        if (up.status < 500 && up.status !== 429) break;
      }
      if (!up) {
        console.error('[proxy] all attempts failed', { host: targetHost, error: safeErrorName(lastErr) });
        return textResponse('proxy error: upstream request failed', 502);
      }
      if (!up.ok) return textResponse('upstream ' + up.status, up.status);
      const ctype = up.headers.get('content-type') || '';
      if (/\.m3u8(\?|$)/i.test(finalTarget) || /mpegurl/i.test(ctype)) {
        const txt2 = await readResponseText(up, { maxBytes: 1024 * 1024, deadline: finalDeadline });
        let rw2;
        try { rw2 = await rewriteM3u8Scoped(txt2, finalTarget, referer, url.origin, env && env.STARDIMA_PROXY_SECRET); }
        catch (e) {
          console.warn('[proxy] rejected playlist media host', safeTargetHost(finalTarget));
          return textResponse('dynamic media proxy signing is not configured', 503);
        }
        return playlistResponse(url.searchParams.get('q') === 'best' ? (forceBestVariant(rw2) || rw2) : rw2);
      }
      return passthrough(up, req);
    } catch (e) {
      console.error('[proxy] unhandled error', { host: safeTargetHost(target), error: safeErrorName(e) });
      return textResponse('proxy error: upstream request failed', 502);
    }
  }

  if (path.startsWith('/resolve/')) {
    try {
      const target = decodeURIComponent(path.slice(9));
      if (!/^https?:\/\//.test(target)) return new Response('bad', { status: 400, headers: CORS_HEADERS });
      if (!isPermittedHost(target) || !isPermittedHost(unwrapEmbed(target))) return new Response('forbidden target domain', { status: 403, headers: CORS_HEADERS });
      let out = isUqloadEmbedUrl(target) ? await resolveViaRelay(target, env) : null;
      if (!out) out = await resolveHost(target);
      if (!out || !isSafePublicHttpsUrl(out.url) || /\/taunt\/promo\//i.test(out.url)) {
        if (out && out.url) console.warn('[resolve] rejected media host', safeTargetHost(out.url));
        return json({ error: 'no playable media stream resolved' }, 404, 'no-store');
      }
      return json({ url: out.url, type: out.type, referer: out.referer }, 200, 'no-store');
    } catch (e) {
      console.error('[resolve] error', { error: safeErrorName(e) });
      return json({ error: 'upstream resolution failed' }, 500, 'no-store');
    }
  }

  return json({ name: NAME, status: 'ok', manifest: url.origin + '/manifest.json', version: VERSION });
}

module.exports = {
  async scheduled(event, env, ctx) {
    _env = env || _env;
    const r = await selfCheck();
    const lines = Object.entries(r.checks).map(([k, v]) => (v.ok ? '✅' : '❌') + ' ' + k + ': ' + JSON.stringify(v)).join('\n');
    if (!r.ok) await alertPush('تنبيه: عطل في أدئون ' + NAME, lines, false, env);
    return r;
  },
  async fetch(req, env, ctx) {
    _env = env || _env;
    try {
      return await handleRequest(new URL(req.url), req, ctx, env);
    } catch (e) {
      console.error('[worker-fetch] uncaught exception', { route: safeRouteLabel(req.url), error: safeErrorName(e) });
      return json({ error: 'request failed' }, 500, 'no-store');
    }
  },
};
