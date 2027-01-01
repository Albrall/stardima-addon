// Strict helper for upstream paginated listings. A caller gets either a complete,
// internally consistent census or an error; partial page results are never returned.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function pageInfo(data, label, page) {
  if (!data || !Array.isArray(data.videos) || !data.pagination || typeof data.pagination !== 'object') {
    throw new Error(`${label} page ${page}: invalid listing response`);
  }
  const lastPage = Number(data.pagination.last_page);
  if (!Number.isSafeInteger(lastPage) || lastPage < 1) {
    throw new Error(`${label} page ${page}: invalid last_page`);
  }
  let total = null;
  if (data.pagination.total != null && data.pagination.total !== '') {
    total = Number(data.pagination.total);
    if (!Number.isSafeInteger(total) || total < 0) throw new Error(`${label} page ${page}: invalid total`);
  }
  const currentRaw = data.pagination.current_page ?? data.pagination.page;
  const currentPage = currentRaw == null ? null : Number(currentRaw);
  if (currentPage != null && (!Number.isSafeInteger(currentPage) || currentPage !== page)) {
    throw new Error(`${label} page ${page}: response identifies page ${currentRaw}`);
  }
  return { lastPage, total, currentPage, videos: data.videos };
}

async function mapLimitFailFast(items, worker, concurrency = 4) {
  const limit = Math.max(1, Math.min(items.length || 1, Math.floor(Number(concurrency) || 1)));
  let next = 0;
  let failure = null;
  const out = new Array(items.length);
  await Promise.all(Array.from({ length: limit }, async () => {
    while (!failure) {
      const index = next++;
      if (index >= items.length) return;
      try { out[index] = await worker(items[index], index); }
      catch (e) { failure = e instanceof Error ? e : new Error(String(e)); }
    }
  }));
  if (failure) throw failure;
  return out;
}

function rowKey(row, keyOf, label, page) {
  const key = keyOf(row);
  if (key == null || String(key).trim() === '') throw new Error(`${label} page ${page}: row has no usable identity`);
  return String(key);
}

async function scanListing({
  label,
  fetchPage,
  keyOf,
  concurrency = 4,
  attempts = 3,
  retryDelay = 500,
  pageDelay = 0,
  verifyBoundaries = true,
  allowVariablePageSize = false,
  onProgress = () => {},
} = {}) {
  if (!label || typeof fetchPage !== 'function' || typeof keyOf !== 'function') {
    throw new TypeError('scanListing requires label, fetchPage, and keyOf');
  }
  const retries = Math.max(1, Math.floor(Number(attempts) || 1));
  const pause = Math.max(0, Number(retryDelay) || 0);
  const betweenPages = Math.max(0, Number(pageDelay) || 0);

  const load = async (page, baseline) => {
    let lastError;
    for (let attempt = 0; attempt < retries; attempt++) {
      try {
        const info = pageInfo(await fetchPage(page), label, page);
        if (baseline) {
          if (info.lastPage !== baseline.lastPage) {
            throw new Error(`pagination changed from ${baseline.lastPage} to ${info.lastPage}`);
          }
          if (info.total !== baseline.total) {
            throw new Error(`total changed from ${baseline.total == null ? 'unknown' : baseline.total} to ${info.total == null ? 'unknown' : info.total}`);
          }
        }
        return info;
      } catch (e) {
        lastError = e;
        if (attempt + 1 < retries && pause) await sleep(pause * (attempt + 1));
      }
    }
    throw new Error(`${label} page ${page} failed after ${retries} attempt(s): ${lastError && lastError.message || 'unknown error'}`);
  };

  const first = await load(1, null);
  const lastPage = first.lastPage;
  const expectedTotal = first.total;
  const firstPageSize = first.videos.length;
  if (lastPage > 1 && firstPageSize === 0) {
    throw new Error(`${label}: pagination advertises ${lastPage} pages but page 1 is empty`);
  }
  if (expectedTotal === 0 && (lastPage !== 1 || firstPageSize !== 0)) {
    throw new Error(`${label}: zero total conflicts with page 1 or last_page`);
  }
  if (expectedTotal != null && firstPageSize > expectedTotal) {
    throw new Error(`${label}: page 1 has ${firstPageSize} rows but total is ${expectedTotal}`);
  }

  const pages = new Array(lastPage);
  pages[0] = first.videos;
  const seen = new Set();
  const addPage = (rows, page) => {
    for (const row of rows) {
      const key = rowKey(row, keyOf, label, page);
      if (seen.has(key)) throw new Error(`${label}: duplicate row ${key} (pagination changed or source duplicated an item)`);
      seen.add(key);
    }
  };
  addPage(first.videos, 1);

  const pending = Array.from({ length: Math.max(0, lastPage - 1) }, (_, i) => i + 2);
  let done = 1;
  await mapLimitFailFast(pending, async page => {
    const info = await load(page, first);
    if (lastPage > 1) {
      if (allowVariablePageSize) {
        // For listings with no known total whose page sizes legitimately vary
        // (e.g. Inertia/HTML pages where card scraping de-duplicates or a
        // featured row appears on one page only), exact page-size equality
        // would fail a complete census. Completeness then rests on every
        // page 1..last_page being fetched and non-empty, last_page staying
        // stable, duplicate rows being fatal, and the boundary recheck.
        // A silently truncated page cannot be detected by size alone here.
        if (page < lastPage && info.videos.length === 0) {
          throw new Error(`${label} page ${page}: empty page in multi-page listing`);
        }
        if (page === lastPage && info.videos.length === 0) {
          throw new Error(`${label} page ${page}: invalid last-page size ${info.videos.length}`);
        }
      } else {
        if (page < lastPage && info.videos.length !== firstPageSize) {
          throw new Error(`${label} page ${page}: page size changed from ${firstPageSize} to ${info.videos.length}`);
        }
        if (page === lastPage && (info.videos.length === 0 || info.videos.length > firstPageSize)) {
          throw new Error(`${label} page ${page}: invalid last-page size ${info.videos.length}`);
        }
      }
    }
    pages[page - 1] = info.videos;
    addPage(info.videos, page);
    done++;
    onProgress(`${label}: ${done}/${lastPage} pages`);
    if (betweenPages) await sleep(betweenPages);
  }, concurrency);

  if (pages.some(page => !Array.isArray(page))) throw new Error(`${label}: one or more pages were not scanned`);
  const rowCount = pages.reduce((sum, page) => sum + page.length, 0);
  if (expectedTotal != null && rowCount !== expectedTotal) {
    throw new Error(`${label}: expected ${expectedTotal} rows but scanned ${rowCount}`);
  }
  if (seen.size !== rowCount) throw new Error(`${label}: unique row count does not match scanned rows`);

  // Recheck page 1 and the last page after the census. Together with per-page
  // pagination/total checks, this catches boundary churn before any snapshot is written.
  if (verifyBoundaries) {
    const boundaries = [...new Set([1, lastPage])];
    await mapLimitFailFast(boundaries, async page => {
      const info = await load(page, first);
      const original = pages[page - 1].map(row => rowKey(row, keyOf, label, page));
      const checked = info.videos.map(row => rowKey(row, keyOf, label, page));
      if (original.length !== checked.length || original.some((key, i) => key !== checked[i])) {
        throw new Error(`${label} page ${page}: boundary rows changed during the scan`);
      }
    }, Math.min(concurrency, boundaries.length));
  }

  return { lastPage, total: expectedTotal, rowCount, pages, rows: pages.flat() };
}

module.exports = { pageInfo, mapLimitFailFast, scanListing };
