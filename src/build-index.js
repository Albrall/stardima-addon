/* Build a complete, compact catalog snapshot for embedding in the Worker.
 * A failed page, changing pagination boundary, duplicate slug, or partial response
 * is fatal: no snapshot is written unless both scans finish cleanly.
 * Upstream listings are Laravel + Inertia: getJson returns Inertia props (or
 * raw HTML when no props are embedded), not the old {videos,pagination} JSON,
 * and no reliable total is exposed. Each page is normalized into the shape
 * scanListing validates, with total left unknown (null). */
const fs = require('fs');
const path = require('path');
const { BASE, absPoster, getJson, listingRows, listingLastPage } = require('./lib/stardima');
const { scanListing, pageInfo } = require('./lib/paginated-scan');

const POSTER_PREFIX = BASE + '/storage/';
const AR_ORDER = 'ابتثجحخدذرزسشصضطظعغفقكلمنهوي';
function normTitle(t) {
  return (t || '')
    .replace(/[\u064B-\u0652\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي').replace(/ة/g, 'ه')
    .toLowerCase().trim();
}
function arKey(t) {
  const n = normTitle(t);
  let out = '';
  for (const ch of n) {
    const i = AR_ORDER.indexOf(ch);
    out += i >= 0 ? String.fromCharCode(0xe000 + i) : ch;
  }
  return out;
}
function slugFromUrl(url) {
  if (!url) return '';
  const m = String(url).split('/').filter(Boolean);
  return m[m.length - 1] || '';
}
function packPoster(p) {
  const abs = absPoster(p);
  if (!abs) return '';
  return abs.startsWith(POSTER_PREFIX) ? abs.slice(POSTER_PREFIX.length) : '!' + abs;
}
// Polite defaults for a full-library census against the live upstream.
const DEFAULT_CONCURRENCY = 2;
const DEFAULT_PAGE_DELAY = 300;

// Normalize one getJson listing result (Inertia props, HTML fallback, or the
// legacy {videos,pagination} JSON) into the shape scanListing validates.
// total is unknown for Inertia/HTML listings, so it stays null: scanListing
// then checks last_page stability, non-empty pages, duplicate slugs and the
// boundary recheck instead of an exact row count.
function normalizeListing(data, page) {
  return {
    videos: listingRows(data),
    pagination: { last_page: listingLastPage(data), total: null, current_page: page },
  };
}

async function build(ep, label, options = {}) {
  const base = String(options.base || BASE).replace(/\/+$/, '');
  const getJsonImpl = options.getJsonImpl || getJson;
  const concurrency = Math.max(1, Math.floor(Number(options.concurrency) || DEFAULT_CONCURRENCY));
  const attempts = Math.max(1, Math.floor(Number(options.attempts) || 3));
  const retryDelay = Math.max(0, Number(options.retryDelay ?? 800));
  const pageDelay = Math.max(0, Number(options.pageDelay ?? DEFAULT_PAGE_DELAY));
  const onProgress = options.onProgress || (() => {});
  const scan = await scanListing({
    label,
    fetchPage: async page => normalizeListing(
      await getJsonImpl(`${base}/${ep}?page=${page}`, `${base}/${ep}`), page),
    // Page sizes may vary between Inertia/HTML listing pages (card scraping
    // de-duplicates; featured rows appear on one page only), and the last
    // page is normally short. With no known total, exact page-size equality
    // would reject a complete census; see scanListing for what still guards
    // completeness in this mode.
    allowVariablePageSize: true,
    keyOf: video => slugFromUrl(video && video.url),
    concurrency,
    attempts,
    retryDelay,
    pageDelay,
    onProgress,
  });
  if (!scan.rows.length) throw new Error(`${label}: listing is empty; refusing to write an empty catalog`);

  const items = scan.rows.map((video, pageIndex) => {
    const slug = slugFromUrl(video && video.url);
    const title = String(video && video.title || '').trim();
    if (!title) throw new Error(`${label}: row ${pageIndex + 1} (${slug}) has no title`);
    return [slug, title, packPoster(video.poster_url || video.poster), String(video.year || '')];
  }).sort((a, b) => {
    const ka = arKey(a[1]), kb = arKey(b[1]);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  return { last_page: scan.lastPage, count: items.length, items };
}

function writeSnapshots(index, directory = __dirname) {
  const serialized = JSON.stringify(index);
  const targets = ['catalog-index.json', 'catalog-index.min.json'].map(name => path.join(directory, name));
  const suffix = `${process.pid}-${Date.now()}`;
  const temp = targets.map(target => `${target}.tmp-${suffix}`);
  try {
    temp.forEach(file => fs.writeFileSync(file, serialized, { flag: 'wx' }));
    targets.forEach((target, i) => fs.renameSync(temp[i], target));
  } finally {
    for (const file of temp) { try { fs.unlinkSync(file); } catch (e) { /* already renamed */ } }
  }
  return Buffer.byteLength(serialized);
}

async function main() {
  const t0 = Date.now();
  const onProgress = message => console.log('  ' + message);
  const series = await build('mosalsalat', 'series', { onProgress });
  const movies = await build('aflam', 'movies', { onProgress });
  // Do not touch either existing snapshot until BOTH complete scans have succeeded.
  const index = { built: new Date().toISOString(), base: BASE, series, movies };
  const bytes = writeSnapshots(index);
  console.log(`series: ${series.count} · movies: ${movies.count}`);
  console.log(`index written: ${(bytes / 1024).toFixed(0)} KB in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log('first 3 series:', series.items.slice(0, 3).map(i => i[1]));
  console.log('first 3 movies:', movies.items.slice(0, 3).map(i => i[1]));
}

if (require.main === module) {
  main().catch(e => { console.error('Catalog refresh aborted; existing snapshots were not changed:', e.message); process.exitCode = 1; });
}
module.exports = { build, normalizeListing, pageInfo, slugFromUrl, packPoster, writeSnapshots, DEFAULT_CONCURRENCY, DEFAULT_PAGE_DELAY };
