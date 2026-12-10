// Builds the genre map only from complete, internally consistent upstream scans.
// No existing snapshot is touched until every category/section census succeeds.
const fs = require('fs');
const path = require('path');
const { getJson, getHtml, BASE } = require('./lib/stardima');
const { scanListing, mapLimitFailFast } = require('./lib/paginated-scan');

const CONC = 4;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function slugFromUrl(url) {
  if (!url) return '';
  const parts = String(url).split('/').filter(Boolean);
  return parts[parts.length - 1] || '';
}

function parseLabels(html) {
  if (typeof html !== 'string' || !html.trim()) throw new Error('category page is empty');
  const labels = [];
  const re = /for="category-([a-z0-9-]+)"[\s\S]{0,200}?<\/span>([^<]{1,60})<\/label>/g;
  let match;
  while ((match = re.exec(html))) {
    const slug = match[1];
    const label = match[2].trim();
    if (slug !== 'all') {
      if (!label) throw new Error(`category ${slug} has an empty label`);
      labels.push([slug, label]);
    }
  }
  if (!labels.length) throw new Error('no categories were parsed from the category page');
  const seen = new Set();
  for (const [slug] of labels) {
    if (seen.has(slug)) throw new Error(`duplicate category slug ${slug}`);
    seen.add(slug);
  }
  return labels;
}

function atomicWriteJson(file, value) {
  const serialized = JSON.stringify(value);
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(temp, serialized, { flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    try { fs.unlinkSync(temp); } catch (e) { /* renamed or never created */ }
  }
  return Buffer.byteLength(serialized);
}

async function fetchLabels(getHtmlImpl, base, attempts = 3) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try { return parseLabels(await getHtmlImpl(base + '/mosalsalat')); }
    catch (e) {
      lastError = e;
      if (attempt + 1 < attempts) await sleep(250 * (attempt + 1));
    }
  }
  throw new Error(`category page failed after ${attempts} attempt(s): ${lastError && lastError.message || 'unknown error'}`);
}

async function buildGenres(options = {}) {
  const base = String(options.base || BASE).replace(/\/+$/, '');
  const getJsonImpl = options.getJsonImpl || getJson;
  const getHtmlImpl = options.getHtmlImpl || getHtml;
  const groupConcurrency = Math.max(1, Math.floor(Number(options.groupConcurrency) || 2));
  const pageConcurrency = Math.max(1, Math.floor(Number(options.pageConcurrency) || 2));
  const attempts = Math.max(1, Math.floor(Number(options.attempts) || 4));
  const retryDelay = Math.max(0, Number(options.retryDelay ?? 700));
  const onProgress = options.onProgress || (message => console.log('  ' + message));

  const labels = await fetchLabels(getHtmlImpl, base, options.htmlAttempts || 3);
  const jobs = labels.flatMap(([slug, label]) => ['mosalsalat', 'aflam'].map(ep => ({ slug, label, ep })));
  onProgress(`categories: ${labels.length}; category/section scans: ${jobs.length}`);

  const completed = await mapLimitFailFast(jobs, async job => {
    const label = `${job.ep}/${job.slug}`;
    const scan = await scanListing({
      label,
      fetchPage: page => getJsonImpl(
        `${base}/${job.ep}?page=${page}&category=${encodeURIComponent(job.slug)}`,
        `${base}/${job.ep}`,
      ),
      keyOf: row => slugFromUrl(row && row.url),
      concurrency: pageConcurrency,
      attempts,
      retryDelay,
      onProgress,
    });
    return { ...job, slugs: scan.rows.map(row => slugFromUrl(row && row.url)), rowCount: scan.rowCount };
  }, groupConcurrency);

  // Re-read the category controls after all page scans. A category list that moved
  // during the census is not a safe basis for numeric category indexes.
  const labelsAfter = await fetchLabels(getHtmlImpl, base, options.htmlAttempts || 3);
  if (JSON.stringify(labelsAfter) !== JSON.stringify(labels)) {
    throw new Error('category labels changed during the scan; existing genres snapshot was not changed');
  }

  const items = {};
  const counts = {};
  const labelIndex = new Map(labels.map(([slug], index) => [slug, index]));
  for (const job of completed) {
    const index = labelIndex.get(job.slug);
    if (!Number.isInteger(index)) throw new Error(`category index disappeared for ${job.slug}`);
    counts[job.slug] = (counts[job.slug] || 0) + job.rowCount;
    for (const slug of job.slugs) {
      (items[slug] = items[slug] || new Set()).add(index);
    }
  }

  const compact = {};
  for (const [slug, set] of Object.entries(items)) {
    compact[slug] = [...set].sort((a, b) => a - b).join(',');
  }
  return { labels, items: compact, counts, built: new Date().toISOString() };
}

async function refreshGenres(options = {}) {
  const output = options.output || path.join(__dirname, 'genres.json');
  const snapshot = await buildGenres(options);
  const bytes = atomicWriteJson(output, snapshot);
  return { snapshot, output, bytes };
}

async function main() {
  const started = Date.now();
  const { snapshot, output, bytes } = await refreshGenres();
  console.log(`genres written: ${output} | titles tagged: ${Object.keys(snapshot.items).length} | size: ${(bytes / 1024).toFixed(0)}KB`);
  console.log(`per category: ${Object.entries(snapshot.counts).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([key, value]) => key + ':' + value).join(' ')}`);
  console.log(`completed in ${((Date.now() - started) / 1000).toFixed(1)}s`);
}

if (require.main === module) {
  main().catch(error => {
    console.error('Genre refresh aborted; existing snapshot was not changed:', error && error.stack || error);
    process.exitCode = 1;
  });
}

module.exports = { slugFromUrl, parseLabels, atomicWriteJson, buildGenres, refreshGenres };
