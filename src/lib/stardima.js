const { mapLimit } = require('./async-tools');
const { fetchAllowed, isAllowedProxyUrl, isSafePublicHttpsUrl, readResponseText } = require('./safe-fetch');
// Stardima site client: catalog scraping, show meta, seasons, episodes,
// and episode stream-link lookup. All endpoints reverse-engineered from the
// site's own frontend (Laravel + Inertia).

const BASE = process.env.STARDIMA_BASE || 'https://stardima-s7.stardima.com.im';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// Full browser-like header sets. Cloudflare/front-ends often 403 requests from
// datacenter IPs (Render etc.) that look like bots; a complete, realistic header
// set is the first line of defence.
function htmlHeaders(referer) {
  return {
    'User-Agent': UA,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9,ar;q=0.8',
    'Cache-Control': 'no-cache',
    'Pragma': 'no-cache',
    'Sec-Ch-Ua': '"Not/A)Brand";v="8", "Chromium";v="126", "Google Chrome";v="126"',
    'Sec-Ch-Ua-Mobile': '?0',
    'Sec-Ch-Ua-Platform': '"Windows"',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': referer ? 'same-origin' : 'none',
    'Sec-Fetch-User': '?1',
    'Upgrade-Insecure-Requests': '1',
    ...(referer ? { 'Referer': referer } : { 'Referer': BASE + '/' }),
  };
}
function ajaxHeaders(referer) {
  const headers = {
    'User-Agent': UA,
    'Accept': 'application/json, text/html, text/javascript, */*; q=0.01',
    'Accept-Language': 'en-US,en;q=0.9,ar;q=0.8',
    'X-Requested-With': 'XMLHttpRequest',
    'Sec-Ch-Ua': '"Not/A)Brand";v="8", "Chromium";v="126", "Google Chrome";v="126"',
    'Sec-Ch-Ua-Mobile': '?0',
    'Sec-Ch-Ua-Platform': '"Windows"',
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-origin',
    'Referer': referer || BASE + '/',
  };
  if (_inertiaVersion) {
    headers['X-Inertia'] = 'true';
    headers['X-Inertia-Version'] = _inertiaVersion;
  }
  return headers;
}

// If a cloud host's IP is blocked by Stardima/Cloudflare (403), automatically
// fall back to the user's Cloudflare Worker relay (clean CF edge IP). This makes
// the addon work on Render etc. with NO environment configuration.
const WORKER_FALLBACK = (process.env.STARDIMA_RELAY || 'https://stardima-proxy.ingots-18joist.workers.dev').replace(/\/+$/, '');
let _inertiaVersion = '';
const _slugAliases = new Map();

async function smartFetch(path, headers, signal) {
  let target;
  try {
    target = new URL(path, BASE);
    if (target.origin !== new URL(BASE).origin || !isAllowedProxyUrl(target.href)) {
      throw new Error('source URL is not allowed');
    }
  } catch (e) {
    throw new Error('invalid source URL');
  }
  const rel = target.pathname + target.search;
  let result;
  try {
    result = await fetchAllowed(target.href, { headers, signal }, 7000);
  } catch (e) { result = null; }
  const res = result && !result.forbidden && !result.tooManyRedirects ? result.response : null;
  if (res && res.ok) {
    Object.defineProperty(res, '_sourceUrl', { value: result.url || target.href, configurable: true });
    return res;
  }
  const blocked = !res || res.status === 403 || res.status === 429 || res.status === 503;
  let fallbackHost = '';
  try {
    const fallback = new URL(WORKER_FALLBACK);
    if (isSafePublicHttpsUrl(fallback.href)) fallbackHost = fallback.hostname;
  } catch (e) { /* no configured fallback */ }
  if (blocked && fallbackHost && !signal?.aborted) {
    try {
      const fallback = await fetchAllowed(WORKER_FALLBACK + rel, { headers, signal }, 7000, fetch, [], [fallbackHost]);
      if (!fallback.forbidden && !fallback.tooManyRedirects && fallback.response.ok) {
        Object.defineProperty(fallback.response, '_sourceUrl', { value: fallback.url, configurable: true });
        return fallback.response;
      }
    } catch (e) { /* preserve the source response error */ }
  }
  if (!res) throw new Error('network error for ' + target);
  return res;
}

async function getJson(path, referer, signal) {
  let res = await smartFetch(path, ajaxHeaders(referer), signal);
  if (res.status === 409 && res.headers.get('x-inertia-location')) {
    await res.body?.cancel().catch(() => {});
    _inertiaVersion = '';
    res = await smartFetch(path, ajaxHeaders(referer), signal);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error('HTTP ' + res.status + ' for ' + path);
  }
  const text = await readResponseText(res, { maxBytes: 2 * 1024 * 1024, timeoutMs: 7000 });
  let json;
  try { json = JSON.parse(text); } catch (e) { /* HTML/Inertia response */ }
  if (json && typeof json === 'object' && json.props && typeof json.props === 'object') {
    if (typeof json.version === 'string') _inertiaVersion = json.version;
    return { ...json.props, __inertia: json, __sourceUrl: res._sourceUrl || '' };
  }
  if (json !== undefined) return json;
  const page = parseInertiaPage(text);
  if (page) {
    if (typeof page.version === 'string') _inertiaVersion = page.version;
    return { ...page.props, __inertia: page, __html: text, __sourceUrl: res._sourceUrl || '' };
  }
  return { __html: text, __sourceUrl: res._sourceUrl || '' };
}
async function getHtmlPage(path, referer, signal) {
  const res = await smartFetch(path, htmlHeaders(referer), signal);
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error('HTTP ' + res.status + ' for ' + path);
  }
  return {
    html: await readResponseText(res, { maxBytes: 2 * 1024 * 1024, timeoutMs: 7000 }),
    url: res._sourceUrl || path,
  };
}
async function getHtml(path, referer, signal) {
  return (await getHtmlPage(path, referer, signal)).html;
}

function parseInertiaPage(html) {
  const match = String(html || '').match(/\bdata-page\s*=\s*(["'])([\s\S]*?)\1/i);
  if (!match) return null;
  try {
    const page = JSON.parse(decodeEntities(match[2]));
    return page && typeof page === 'object' && page.props && typeof page.props === 'object' ? page : null;
  } catch (e) { return null; }
}

function listingRows(data) {
  let rows = Array.isArray(data && data.videos) ? data.videos : null;
  const props = data && data.__inertia && data.__inertia.props;
  if (!rows && props) rows = propArray(props, ['videos', 'items', 'results', 'data']);
  if (!rows && data && data.__html) {
    rows = scrapeCards(data.__html).map(card => ({
      id: card.slug, title: card.title, url: `/${card.type === 'movie' ? 'movie' : 'tvshow'}/${card.slug}`,
      poster_url: card.poster,
    }));
  }
  return (rows || []).map(row => {
    if (!row) return null;
    const path = row.url || row.href || row.path;
    if (path) return { ...row, url: path };
    const slug = row.slug || row.hash || row.hashid;
    if (!slug) return row;
    const movie = row.type === 'movie' || row.is_series === false;
    return { ...row, url: `/${movie ? 'movie' : 'tvshow'}/${slug}` };
  }).filter(Boolean);
}

function listingLastPage(data, html = '') {
  const pagination = propRecord(data && data.__inertia && data.__inertia.props,
    item => !!(item.last_page || item.lastPage));
  const candidates = [
    data && data.pagination && data.pagination.last_page,
    data && data.last_page,
    pagination && (pagination.last_page || pagination.lastPage),
  ];
  for (const value of candidates) {
    const n = Number(value);
    if (Number.isSafeInteger(n) && n > 0) return n;
  }
  const content = String(html || (data && data.__html) || '');
  const pages = [...content.matchAll(/[?&]page=(\d+)/gi)].map(m => Number(m[1]));
  const labels = [...content.matchAll(/(?:صفحة|page)\s*\d+\s*(?:من|of)\s*(\d+)/gi)].map(m => Number(m[1]));
  return Math.max(1, ...pages, ...labels);
}

const KNOWN_SLUG_ALIASES = new Map([['6b1d761cd81c5', '6b3122883f31d']]);
function slugFromPageUrl(value) {
  try {
    const match = new URL(value, BASE).pathname.match(/\/tvshow\/([a-z0-9-]+)/i);
    return match ? match[1] : null;
  } catch (e) { return null; }
}
function propRecord(value, predicate, depth = 0, seen = new Set()) {
  if (!value || typeof value !== 'object' || depth > 8 || seen.has(value)) return null;
  seen.add(value);
  if (!Array.isArray(value) && predicate(value)) return value;
  const values = Array.isArray(value) ? value : Object.values(value);
  for (const child of values) {
    const result = propRecord(child, predicate, depth + 1, seen);
    if (result) return result;
  }
  return null;
}
function propArray(value, keys, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 8) return null;
  if (!Array.isArray(value)) {
    for (const key of keys) {
      if (Array.isArray(value[key]) && value[key].length) return value[key];
    }
    for (const child of Object.values(value)) {
      const result = propArray(child, keys, depth + 1);
      if (result) return result;
    }
  } else {
    for (const child of value) {
      const result = propArray(child, keys, depth + 1);
      if (result) return result;
    }
  }
  return null;
}
function cleanEpisodeTitle(title, number) {
  let clean = decodeEntities(String(title || '')).replace(/\s+/g, ' ').trim();
  // The redesigned player page repeats the number around the label
  // ("2 الحلقة 2 الحلقة 2") and its language switcher leaks in as the first
  // episode's title ("Go to English"). Neither is an episode name.
  if (/^(go to|switch to)\s+(english|arabic|العربية|الانجليزية|الإنجليزية)$/i.test(clean)
      || /^(english|arabic|العربية)$/i.test(clean)) clean = '';
  const repeated = clean.match(/^(?:\d+\s+)?الحلقة\s*(\d+)(?:\s+الحلقة\s*\1)+$/);
  if (repeated) clean = 'الحلقة ' + repeated[1];
  if (!clean && number) clean = 'الحلقة ' + number;
  return clean;
}
function normalizeEpisodeRows(rows) {
  const seen = new Set();
  const out = [];
  for (const row of rows || []) {
    if (!row || row.id == null || seen.has(String(row.id))) continue;
    seen.add(String(row.id));
    out.push({ ...row, id: String(row.id) });
  }
  // Fill a missing number from listing order only when it cannot collide with
  // a number the source actually gave (first row unnumbered, second is 2, …).
  // A null episode breaks Nuvio ordering, binge matching and SxxExx filenames.
  const used = new Set(out.map(row => row.episode_number).filter(n => Number.isSafeInteger(n) && n > 0));
  out.forEach((row, index) => {
    if (!(Number.isSafeInteger(row.episode_number) && row.episode_number > 0)) {
      const inferred = index + 1;
      row.episode_number = used.has(inferred) ? null : inferred;
      if (row.episode_number) used.add(inferred);
    }
    row.title = cleanEpisodeTitle(row.title, row.episode_number);
  });
  return out;
}
function episodeRows(data, slug) {
  let rows = Array.isArray(data && data.episodes) ? data.episodes : null;
  if (!rows && data && data.__inertia) {
    rows = propArray(data.__inertia.props, ['episodes', 'videos', 'items', 'data']);
  }
  if (rows && rows.length) {
    return normalizeEpisodeRows(rows.map((row) => {
      const id = row && (row.id ?? row.episode_id ?? row.video_id);
      if (id == null) return null;
      const rawNumber = row.episode_number ?? row.episodeNumber ?? row.episode ?? row.number ?? row.order;
      const number = Number(String(rawNumber ?? '').replace(/[٠-٩۰-۹]/g, d =>
        String(d.codePointAt(0) - (d >= '۰' ? 0x06f0 : 0x0660))));
      let title = decodeEntities(row.title || row.name || '');
      if (!(Number.isSafeInteger(number) && number > 0)) {
        const fromTitle = title.replace(/[٠-٩۰-۹]/g, d =>
          String(d.codePointAt(0) - (d >= '۰' ? 0x06f0 : 0x0660)))
          .match(/(?:الحلقة|episode|ep\.?)\s*[-:#]?\s*(\d+)/i);
        if (fromTitle) return { ...row, id: String(id), title, episode_number: Number(fromTitle[1]) };
      }
      return {
        ...row, id: String(id), title,
        episode_number: Number.isSafeInteger(number) && number > 0 ? number : null,
      };
    }).filter(Boolean));
  }
  const html = String(data && data.__html || '');
  const out = [];
  const anchorRe = /<a\b[^>]*href=["'][^"']*\/tvshow\/[a-z0-9-]+\/play\/(\d+)[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = anchorRe.exec(html))) {
    const title = decodeEntities(match[2].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim());
    const digits = title.replace(/[٠-٩۰-۹]/g, d =>
      String(d.codePointAt(0) - (d >= '۰' ? 0x06f0 : 0x0660)));
    const numberMatch = digits.match(/(?:الحلقة|episode|ep\.?)\s*[-:#]?\s*(\d+)/i)
      || digits.match(/(?:^|\s)(\d{1,4})(?:\s|$)/);
    out.push({
      id: match[1], title, episode_number: numberMatch ? Number(numberMatch[1]) : null, slug,
    });
  }
  return normalizeEpisodeRows(out);
}

function normalizeSourceUrl(value) {
  if (!value || typeof value !== 'string') return null;
  try {
    const url = new URL(value, BASE);
    return isAllowedProxyUrl(url.href) ? url.href : null;
  } catch (e) { return null; }
}

function decodeEntities(s) {
  return (s || '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#039;|&apos;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/\\u([\da-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .trim();
}
function metaContent(html, prop) {
  const re = new RegExp('<meta[^>]+(?:property|name)="' + prop + '"[^>]+content="([^"]*)"', 'i');
  const m = html.match(re);
  return m ? decodeEntities(m[1]) : null;
}

// ---- CATALOG ----
// The public site spreads its library across a few listing pages (homepage plus
// category pages). We union them all so the addon shows the maximum public set.
const CATALOG_PAGES = ['/', '/mosalsalat', '/aflam', '/newrelases'];

function stripTags(s) { return (s || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(); }

function scrapeCards(html) {
  const byKey = new Map();
  const anchorRe = /<a\b([^>]*)href=["'][^"']*?\/(tvshow|movie)\/([a-z0-9-]+)(?:\/play\/\d+)?["']([^>]*)>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = anchorRe.exec(html)) !== null) {
    const attrs = (m[1] || '') + ' ' + (m[4] || '');
    const inner = m[5] || '';
    const type = m[2].toLowerCase() === 'movie' ? 'movie' : 'series';
    const slug = m[3];
    const before = html.slice(Math.max(0, m.index - 800), m.index);
    const after = html.slice(m.index, m.index + 900);
    const attr = (name) => {
      const hit = attrs.match(new RegExp('\\b' + name + '=["\']([^"\']+)["\']', 'i'));
      return hit ? decodeEntities(hit[1]) : '';
    };
    const imgIn = inner.match(/<img\b[^>]*>/i);
    const imgAttr = (name) => {
      if (!imgIn) return '';
      const hit = imgIn[0].match(new RegExp('\\b' + name + '=["\']([^"\']+)["\']', 'i'));
      return hit ? decodeEntities(hit[1]) : '';
    };
    const alts = [...before.matchAll(/alt=["']Poster for ([^"']*)["']/gi)];
    const imgs = [...before.matchAll(/<img[^>]*src=["']([^"']+)["']/gi)];
    let title = attr('title') || attr('aria-label')
      || imgAttr('alt').replace(/^Poster for\s+/i, '')
      || (alts.length ? decodeEntities(alts[alts.length - 1][1]) : '');
    const poster = imgAttr('src') || imgAttr('data-src')
      || (imgs.length ? imgs[imgs.length - 1][1] : null);
    if (!title) {
      const innerHeading = (inner.match(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/i) || [])[1];
      const bh = [...before.matchAll(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/gi)];
      const ah = (after.match(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/i) || [])[1];
      const h = innerHeading || (bh.length ? bh[bh.length - 1][1] : ah);
      title = h ? decodeEntities(stripTags(h)) : '';
    }
    if (!title) title = decodeEntities(stripTags(inner));
    const clean = (title || '').trim();
    const noEp = clean.replace(/\s*-?\s*حلقة\s*\d+$/, '').trim();
    const card = { id: type + ':' + slug, type, slug, title: (!noEp || /^شاهد/.test(noEp)) ? slug : noEp, poster };
    const key = card.id;
    const prev = byKey.get(key);
    // The same work is linked several times per card; keep the richest copy so
    // a bare poster link never overwrites the titled one (or vice versa).
    const score = (c) => (c.title && c.title !== c.slug ? 2 : 0) + (c.poster ? 1 : 0);
    if (!prev || score(card) > score(prev)) byKey.set(key, card);
  }
  return [...byKey.values()];
}

// Full-library paginated catalog. The site's listing pages expose an AJAX JSON
// endpoint: GET /mosalsalat?page=N (or /aflam) with X-Requested-With returns
// { pagination:{last_page}, videos:[...] } with 15 items per page. We serve any
// [skip, skip+limit) window lazily and cache each upstream page.
const LIST_ENDPOINT = { series: '/mosalsalat', movie: '/aflam' };
const DEFAULT_PAGE_SIZE = 15;
const _pageCache = new Map();
const _pageSize = new Map();
const PAGE_TTL = 6 * 60 * 60 * 1000;

// Tiered freshness: new releases land on the first pages, so those refresh
// quickly; deep pages rarely change and stay cached longer.
function pageTtl(p) {
  if (p === 1) return 15 * 60 * 1000;        // 15 min
  if (p <= 5) return 2 * 3600 * 1000;        // 2 h
  return 12 * 3600 * 1000;                   // 12 h
}
function pageCacheGet(ep, p) {
  const e = _pageCache.get(ep + ':' + p);
  if (e && Date.now() - e.t < pageTtl(p)) return e.v;
  return null;
}
function pageCacheSet(ep, p, v) { _pageCache.set(ep + ':' + p, { v, t: Date.now() }); }
const _lastPage = new Map();

async function fetchPage(ep, p) {
  const hit = pageCacheGet(ep, p);
  if (hit) return hit;
  let vids = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const data = await getJson(ep + '?page=' + p, BASE + ep);
      vids = listingRows(data);
      const lastPage = listingLastPage(data);
      if (lastPage > 1) _lastPage.set(ep, lastPage);
      if (p === 1 && vids.length) _pageSize.set(ep, vids.length);
      if (vids.length) { pageCacheSet(ep, p, vids); return vids; }
    } catch (e) { /* retry */ }
    await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
  }
  return vids; // do NOT cache empty (avoids poisoning the cache on rate-limit)
}

// Fetch EVERY page of a listing (chunked concurrency) -> full library list.
async function getFull(ep, t) {
  await fetchPage(ep, 1);
  const last = _lastPage.get(ep) || 1;
  const pages = [];
  for (let p = 2; p <= last; p++) pages.push(p);
  for (let i = 0; i < pages.length; i += 10) {
    const chunk = pages.slice(i, i + 10);
    await Promise.all(chunk.map((p) => fetchPage(ep, p)));
    await new Promise((r) => setTimeout(r, 120));
  }
  const items = [];
  for (let p = 1; p <= last; p++) {
    for (const v of (pageCacheGet(ep, p) || [])) items.push(videoToItem(v, t));
  }
  return items;
}

const TMDB_W500 = 'https://image.tmdb.org/t/p/w500/';
// Compact poster encoding for the embedded index:
//   '@path' -> TMDB w500 image | '!url' -> other absolute url | 'path' -> BASE/storage/path
function compactPoster(u) {
  const abs = absPoster(u);
  if (!abs) return '';
  if (abs.indexOf(TMDB_W500) === 0) return '@' + abs.slice(TMDB_W500.length);
  if (abs.indexOf(BASE + '/storage/') === 0) return abs.slice((BASE + '/storage/').length);
  return '!' + abs;
}
function decodePoster(p) {
  if (!p) return '';
  if (p[0] === '@') return TMDB_W500 + p.slice(1);
  if (p[0] === '!') return p.slice(1);
  return BASE + '/storage/' + p;
}
// Arabic-aware title collation (Workers have limited ICU, so order is explicit).
const AR_ORDER = 'ابتثجحخدذرزسشصضطظعغفقكلمنهوي';
function normTitle(t) {
  let x = t || '';
  try { x = x.normalize('NFKC'); } catch (e) { /* no-op */ } // presentation forms -> base letters
  return x
    // Treat Arabic-Indic, Eastern Arabic-Indic (Persian), and Western digits alike in search keys.
    .replace(/[٠-٩۰-۹]/g, (d) => String(d.codePointAt(0) - (d >= '۰' ? 0x06f0 : 0x0660)))
    .replace(/[\u064B-\u0652\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي').replace(/ة/g, 'ه')
    .toLowerCase().trim();
}
function arKey(t) {
  const n = normTitle(t);
  const clean = n.replace(/^[^\p{L}\p{N}]+/gu, '');
  const first = clean[0] || '';
  const isArabicStart = AR_ORDER.indexOf(first) >= 0;
  let out = isArabicStart ? '0_' : '1_';
  for (const ch of n) {
    const i = AR_ORDER.indexOf(ch);
    out += i >= 0 ? String.fromCharCode(0xe000 + i) : ch;
  }
  return out;
}
function byTitleAr(a, b) {
  const ka = arKey(a), kb = arKey(b);
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

function absPoster(u) {
  if (!u) return null;
  if (/^https?:/i.test(u)) return u;
  if (u.startsWith('//')) return 'https:' + u;
  if (u.startsWith('/')) return BASE + u;
  return BASE + '/storage/' + u;
}
function videoToItem(v, fallbackType) {
  const um = (v.url || '').match(/\/(tvshow|movie)\/([a-z0-9-]+)/i);
  const type = v.is_series ? 'series' : (um ? (um[1].toLowerCase() === 'movie' ? 'movie' : 'series') : fallbackType);
  const slug = um ? um[2] : String(v.id);
  return {
    id: type + ':' + slug, type, slug,
    title: decodeEntities(v.title || ''),
    poster: absPoster(v.poster_url || v.poster),
    year: v.year || undefined,
    description: decodeEntities(v.description || '') || undefined,
  };
}

async function getCatalog({ search, type, skip, limit } = {}) {
  if (search && search.trim()) return searchCatalog(search);
  const t = type === 'movie' ? 'movie' : 'series';
  const ep = LIST_ENDPOINT[t];
  skip = parseInt(skip || 0, 10) || 0;
  limit = parseInt(limit || 50, 10) || 50;
  await fetchPage(ep, 1);
  const pageSize = _pageSize.get(ep) || DEFAULT_PAGE_SIZE;
  if (limit >= 1000) {
    const all = await getFull(ep, t);
    return all.slice(skip, skip + limit);
  }
  const firstPage = Math.floor(skip / pageSize) + 1;
  const lastPage = Math.floor((skip + limit - 1) / pageSize) + 1;
  const startGlobal = (firstPage - 1) * pageSize;
  const pageNos = [];
  for (let p = firstPage; p <= lastPage; p++) pageNos.push(p);
  const results = await Promise.all(pageNos.map(async (p) => {
    let vids = pageCacheGet(ep, p);
    if (!vids) {
      try {
        const data = await getJson(ep + '?page=' + p, BASE + ep);
        vids = listingRows(data);
        const last = listingLastPage(data);
        if (last > 1) _lastPage.set(ep, last);
        if (vids.length) pageCacheSet(ep, p, vids);
      } catch (e) { vids = []; }
    }
    return vids;
  }));
  const concat = [];
  for (const vids of results) for (const v of vids) concat.push(videoToItem(v, t));
  return concat.slice(skip - startGlobal, skip - startGlobal + limit);
}

// Search via the site's JSON search endpoint.
async function searchCatalog(query, signal) {
  const q = encodeURIComponent(query);
  // The search endpoint is paginated (per_page ~12); query the newest pages for recent
  // additions without firing up to 10 sequential HTTP requests that stall TV clients.
  const first = await getJson('/search?query=' + q, undefined, signal);
  const lastPage = Math.min(listingLastPage(first), 2);
  let vids = listingRows(first).slice();
  for (let p = 2; p <= lastPage; p++) {
    try {
      const j = await getJson('/search?query=' + q + '&page=' + p, undefined, signal);
      const more = listingRows(j);
      if (!more.length) break;
      vids = vids.concat(more);
    } catch (e) { break; }
  }
  const out = new Map();
  for (const v of vids) {
    const urlStr = v.url || '';
    if (/\/play\//i.test(urlStr)) continue;            // episode row, not a title
    const um = urlStr.match(/\/(tvshow|movie)\/([a-z0-9-]+)/i);
    if (!um) continue;                                    // unopenable shape
    const type = v.is_series === false || um[1].toLowerCase() === 'movie' ? 'movie' : 'series';
    const slug = um[2];
    const key = type + ':' + slug;
    if (out.has(key)) continue;                           // dedupe across pages
    const title = decodeEntities(v.title || v.name || '');
    if (!title) continue;
    out.set(key, {
      id: key, type, slug,
      title,
      poster: absPoster(v.poster_url || v.poster || v.cover || (v.poster_path ? 'https://image.tmdb.org/t/p/w500' + v.poster_path : null)) || undefined,
      year: v.year || v.release_year || undefined,
      description: decodeEntities(v.description || ''),
    });
  }
  return [...out.values()];
}

// ---- META (series) ----
// show page -> title/desc/poster + first episode play link
// player page -> season ids -> /series/season/{id} -> episodes
async function getSeriesMeta(slug, { signal, strict = false } = {}) {
  const requestedSlug = String(slug || '');
  slug = _slugAliases.get(requestedSlug) || KNOWN_SLUG_ALIASES.get(requestedSlug) || requestedSlug;
  const showPage = await getHtmlPage('/tvshow/' + encodeURIComponent(slug), undefined, signal);
  const showHtml = showPage.html;
  const canonicalHref = (showHtml.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)/i) || [])[1];
  const canonicalSlug = slugFromPageUrl(canonicalHref) || slugFromPageUrl(showPage.url);
  if (canonicalSlug && canonicalSlug !== requestedSlug) _slugAliases.set(requestedSlug, canonicalSlug);
  if (canonicalSlug) slug = canonicalSlug;
  const showPageData = parseInertiaPage(showHtml);
  if (showPageData && typeof showPageData.version === 'string') _inertiaVersion = showPageData.version;
  const showProps = showPageData && showPageData.props;
  if (!metaContent(showHtml, 'og:title') && !/<title[^>]*>[^<]+<\/title>/i.test(showHtml)) {
    if (!showProps) throw new Error('invalid source metadata page');
  }
  const showRecord = propRecord(showProps, item => !!(item.title || item.name)
    && (item.slug || item.url || item.seasons || item.episodes || item.videos));
  const title = metaContent(showHtml, 'og:title')
    || decodeEntities((showHtml.match(/<title>([^<]*)<\/title>/) || [])[1] || '')
    || decodeEntities(showRecord && (showRecord.title || showRecord.name) || '')
    || requestedSlug;
  const description = metaContent(showHtml, 'og:description') || metaContent(showHtml, 'description')
    || decodeEntities(showRecord && (showRecord.description || showRecord.overview) || '');
  let poster = metaContent(showHtml, 'og:image') || (showRecord && (showRecord.poster_url || showRecord.poster || showRecord.image)) || null;
  // first episode player link
  const playLink = showHtml.match(/\/tvshow\/[a-z0-9-]+\/play\/(\d+)/i);
  const showEpisodes = propArray(showProps, ['episodes', 'videos', 'episodeList']);
  const firstEpId = (playLink && playLink[1])
    || (showEpisodes && showEpisodes[0] && (showEpisodes[0].id || showEpisodes[0].episode_id))
    || null;
  if (strict && !firstEpId) throw new Error('series metadata page has no first episode link');

  const meta = {
    id: 'series:' + requestedSlug,
    type: 'series',
    name: title.split('|')[0].trim(),
    poster,
    background: poster,
    description,
    slug,
    videos: [],
  };

  if (!firstEpId) return meta;

  // player page holds the season dropdown
  const playerPage = await getHtmlPage('/tvshow/' + encodeURIComponent(slug) + '/play/' + encodeURIComponent(firstEpId),
    BASE + '/tvshow/' + slug, signal);
  const playerHtml = playerPage.html;
  const playerData = parseInertiaPage(playerHtml);
  if (playerData && typeof playerData.version === 'string') _inertiaVersion = playerData.version;
  const playerProps = playerData && playerData.props;
  const seasons = [];
  const seasonTags = playerHtml.match(/<[^>]*\bdata-season-id\s*=\s*(?:"[^"]*"|'[^']*')[^>]*>/gi) || [];
  for (const tag of seasonTags) {
    const id = tag.match(/\bdata-season-id\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const label = tag.match(/\bdata-season-number\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const seasonId = id && (id[1] || id[2]);
    if (seasonId) seasons.push({ id: seasonId, label: decodeEntities(label && (label[1] || label[2]) || '') });
  }
  if (!seasons.length) {
    const seasonRows = propArray(playerProps, ['seasons', 'parts', 'seasonList']);
    for (const season of seasonRows || []) {
      const id = season && (season.id || season.season_id);
      if (id == null) continue;
      seasons.push({
        id: String(id),
        label: decodeEntities(season.season_number ?? season.number ?? season.name ?? season.title ?? ''),
      });
    }
  }
  if (!seasons.length) {
    const directEpisodes = episodeRows({ __inertia: playerData, __html: playerHtml }, slug);
    if (directEpisodes.length) {
      meta.videos = directEpisodes.map(ep => ({
        id: 'series:' + slug + ':' + ep.id,
        title: ep.title || ('الحلقة ' + (ep.episode_number || '')),
        season: 1, seasonExplicit: false, episode: ep.episode_number,
        episodeId: ep.id, slug,
      }));
      meta.slug = slug;
      return meta;
    }
  }
  // de-dupe, keep order
  const uniq = []; const sSeen = new Set();
  for (const s of seasons) { if (!sSeen.has(s.id)) { sSeen.add(s.id); uniq.push(s); } }
  if (strict && !uniq.length) throw new Error('series metadata page has no seasons');
  meta.seasonIds = uniq.map((s) => s.id);

  // Fetch seasons in bounded parallel batches, retaining the source's order.
  const seasonVideos = await mapLimit(uniq, 4, async (s, index) => {
    let epData;
    try { epData = await getJson('/series/season/' + encodeURIComponent(s.id), BASE + '/tvshow/' + slug + '/play/' + firstEpId, signal); }
    catch (e) { if (signal?.aborted || strict) throw e; return []; }
    const eps = episodeRows(epData, slug);
    if (strict && !eps.length) {
      throw new Error('series season ' + s.id + ' has no episode list');
    }
    const normalizedSeasonLabel = String(s.label || '').replace(/[٠-٩۰-۹]/g, d =>
      String(d.codePointAt(0) - (d >= '۰' ? 0x06f0 : 0x0660)));
    const numMatch = normalizedSeasonLabel.match(/(\d+)/);
    const parsedSeason = numMatch ? Number(numMatch[1]) : NaN;
    const seasonExplicit = Number.isSafeInteger(parsedSeason) && parsedSeason > 0;
    // Keep the listing-order fallback for catalog display/legacy clients, but mark it
    // as inferred so it can never authorize cross-source Dima playback.
    const sNum = seasonExplicit ? parsedSeason : index + 1;
    return eps.map(ep => ({
      id: 'series:' + slug + ':' + ep.id,
      title: decodeEntities(ep.title || ('الحلقة ' + ep.episode_number)),
      season: sNum, seasonExplicit, episode: ep.episode_number, episodeId: String(ep.id), slug,
    }));
  });
  meta.videos = seasonVideos.flat();
  meta.slug = slug;
  return meta;
}

// ---- META (movie) ----
async function getMovieMeta(slug) {
  const html = await getHtml('/movie/' + slug);
  const title = metaContent(html, 'og:title') || slug;
  const description = metaContent(html, 'og:description') || metaContent(html, 'description') || '';
  const poster = metaContent(html, 'og:image');
  // movie play link -> episode id
  // Movies play through /play/<slug> (an HTML page with the embed iframe), so a
  // numeric play id only exists for the rare legacy layout. Require a boundary
  // so '/play/6a5e8ef498a55' is not mistaken for episode id '6'.
  const playLink = html.match(/\/play\/(\d+)(?![a-z0-9])/i);
  const epId = playLink ? playLink[1] : null;
  const meta = {
    id: 'movie:' + slug,
    type: 'movie',
    name: title.split('|')[0].trim(),
    poster, background: poster, description, slug,
  };
  if (epId) meta.movieEpisodeId = epId;
  meta.moviePlaySlug = slug; // resolver fetches /play/<slug> for the embed
  return meta;
}

// ---- EPISODE -> stream link ----
// Returns { watch_url, download_url, can_watch, reason, series, season }
async function getEpisodeLink(episodeId) {
  const data = await getJson('/series/episode/' + encodeURIComponent(episodeId), BASE + '/');
  const props = data && data.__inertia && data.__inertia.props;
  const ep = propRecord(props || data, item =>
    !!(item.watch_url || item.watchUrl || item.embed_url || item.embedUrl))
    || (data && data.episode)
    || propRecord(props || data, item => !!(item.download_url || item.downloadUrl))
    || {};
  const html = String(data && data.__html || '');
  const embeddedWatch = html.match(/https?:\\?\/\\?\/v\d+\.hyperwatching\.com\\?\/watch\\?\/[a-z0-9_-]+/i)
    || html.match(/https?:\/\/v\d+\.hyperwatching\.com\/watch\/[a-z0-9_-]+/i);
  const rawWatch = ep.watch_url || ep.watchUrl || ep.embed_url || ep.embedUrl
    || (embeddedWatch && embeddedWatch[0]);
  const watchUrl = normalizeSourceUrl(rawWatch);
  const rawDownload = ep.download_url || ep.downloadUrl;
  return {
    watch_url: watchUrl,
    download_url: normalizeSourceUrl(rawDownload),
    can_watch: ep.can_watch !== false,
    reason: ep.reason || null,
    title: decodeEntities(ep.title || ep.name || metaContent(html, 'og:title') || ''),
    series: data.series || (props && props.series) || {},
    season: data.season || (props && props.season) || {},
  };
}

const CHUNK_PAGES = 30;
async function getLastPages() {
  await fetchPage('/mosalsalat', 1);
  await fetchPage('/aflam', 1);
  return { series: _lastPage.get('/mosalsalat') || 1, movie: _lastPage.get('/aflam') || 1 };
}
async function getCatalogChunk(type, chunk) {
  const t = type === 'movie' ? 'movie' : 'series';
  const ep = LIST_ENDPOINT[t];
  const lp = (await getLastPages())[t];
  const start = chunk * CHUNK_PAGES + 1;
  const end = Math.min(lp, (chunk + 1) * CHUNK_PAGES);
  if (start > lp) return [];
  const pages = [];
  for (let p = start; p <= end; p++) pages.push(p);
  for (let i = 0; i < pages.length; i += 10) {
    await Promise.all(pages.slice(i, i + 10).map((p) => fetchPage(ep, p)));
    await new Promise((r) => setTimeout(r, 120));
  }
  const items = [];
  for (let p = start; p <= end; p++) for (const v of (pageCacheGet(ep, p) || [])) items.push(videoToItem(v, t));
  return items;
}

module.exports = { BASE, compactPoster, decodePoster, byTitleAr, arKey, normTitle, TMDB_W500, getCatalog, searchCatalog, getSeriesMeta, getMovieMeta, getEpisodeLink, getHtml, getJson, listingRows, listingLastPage, decodeEntities, getLastPages, getCatalogChunk, CHUNK_PAGES, absPoster };
