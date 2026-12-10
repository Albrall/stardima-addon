// Builds duplicate-upload families from complete language-filter scans and
// verified series metadata. Existing families.json is kept unless every scan succeeds.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getJson, BASE, normTitle, getSeriesMeta } = require('./lib/stardima');
const { scanListing, mapLimitFailFast } = require('./lib/paginated-scan');

const OUT = path.join(__dirname, 'families.json');
const CONC = 6;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function slugOf(url) {
  const parts = String(url || '').split('/').filter(Boolean);
  return parts[parts.length - 1] || '';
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

function sha256(data) { return crypto.createHash('sha256').update(data).digest('hex'); }
function readJsonSnapshot(file, label) {
  const bytes = fs.readFileSync(file);
  let value;
  try { value = JSON.parse(bytes.toString('utf8')); }
  catch (e) { throw new Error(`${label} is not valid JSON: ${e.message}`); }
  return { file, label, hash: sha256(bytes), value };
}
function verifyInputsUnchanged(inputs) {
  for (const input of inputs) {
    const current = fs.readFileSync(input.file);
    if (sha256(current) !== input.hash) throw new Error(`${input.label} changed during the scan; existing families snapshot was not changed`);
  }
}

function loadInputs(options = {}) {
  const inputs = [];
  let titles;
  let catalog;
  if (options.titlesData !== undefined) titles = options.titlesData;
  else {
    const input = readJsonSnapshot(options.titlesPath || path.join(__dirname, 'titles.json'), 'titles.json');
    inputs.push(input); titles = input.value;
  }
  if (options.catalogData !== undefined) catalog = options.catalogData;
  else {
    const input = readJsonSnapshot(options.catalogPath || path.join(__dirname, 'catalog-index.min.json'), 'catalog-index.min.json');
    inputs.push(input); catalog = input.value;
  }
  if (!titles || typeof titles !== 'object' || Array.isArray(titles)) throw new Error('titles.json has an invalid shape');
  if (!catalog || !Array.isArray(catalog.series && catalog.series.items) || !Array.isArray(catalog.movies && catalog.movies.items)) {
    throw new Error('catalog-index.min.json has an invalid shape');
  }
  return { titles, catalog, inputs };
}

function catalogRows(catalog, titles) {
  const rows = [];
  const seenAcrossSections = new Set();
  for (const [section, sec] of [['series', catalog.series], ['movies', catalog.movies]]) {
    if (!sec.items.length) throw new Error(`${section} catalog is empty; refusing to create an incomplete families snapshot`);
    const seen = new Set();
    for (const item of sec.items) {
      if (!Array.isArray(item) || typeof item[0] !== 'string' || !item[0].trim() || typeof item[1] !== 'string' || !item[1].trim()) {
        throw new Error(`${section} catalog contains a row without a slug/title`);
      }
      if (seen.has(item[0])) throw new Error(`${section} catalog contains duplicate slug ${item[0]}`);
      if (seenAcrossSections.has(item[0])) throw new Error(`catalog slug ${item[0]} appears in more than one section`);
      seen.add(item[0]);
      seenAcrossSections.add(item[0]);
      rows.push({
        slug: item[0], title: item[1], year: parseInt(item[3], 10) || 0,
        sec: section, d: (titles[item[0]] && titles[item[0]].d) || '',
      });
    }
  }
  return rows;
}

async function buildLanguageMap(options = {}) {
  const base = String(options.base || BASE).replace(/\/+$/, '');
  const getJsonImpl = options.getJsonImpl || getJson;
  const filterConcurrency = Math.max(1, Math.floor(Number(options.filterConcurrency) || 2));
  const pageConcurrency = Math.max(1, Math.floor(Number(options.pageConcurrency) || 3));
  const attempts = Math.max(1, Math.floor(Number(options.attempts) || 4));
  const retryDelay = Math.max(0, Number(options.retryDelay ?? 500));
  const onProgress = options.onProgress || (message => console.log('  ' + message));
  const filters = [];
  for (const [ep, kind] of [['mosalsalat', 'series'], ['aflam', 'movies']]) {
    for (const language of ['dub', 'sub']) filters.push({ ep, kind, language });
  }

  const scans = await mapLimitFailFast(filters, async filter => {
    const label = `language ${filter.language} (${filter.kind})`;
    const scan = await scanListing({
      label,
      fetchPage: page => getJsonImpl(`${base}/${filter.ep}?page=${page}&language=${filter.language}`, `${base}/${filter.ep}`),
      keyOf: row => slugOf(row && row.url),
      concurrency: pageConcurrency,
      attempts,
      retryDelay,
      onProgress,
    });
    onProgress(`${label}: complete (${scan.rowCount} titles, ${scan.lastPage} pages)`);
    return { ...filter, scan };
  }, filterConcurrency);

  const lang = {};
  for (const { language, scan } of scans) {
    for (const row of scan.rows) {
      const slug = slugOf(row && row.url);
      if (!slug) throw new Error('language scan returned a row without a usable slug');
      const prior = lang[slug];
      if (prior && prior !== language) {
        throw new Error(`language filters conflict for ${slug} (${prior}/${language}); refusing an ambiguous map`);
      }
      lang[slug] = language;
    }
  }
  return lang;
}

// ---------- duplicate detection ----------
const MARKERS = [
  [/مصري(?:ة|ه)?/, '🇪🇬 مصري'],
  [/فصحى/, '🇸🇦 فصيح'],
  [/بدون حذف|بدون حجب|غير محذوف/, 'F كاملة'],
  [/كامل(?:ة|ه)?(?:\s|$)/, 'F كاملة'],
  [/النسخة الأولى|النسخة الاولى/, 'نسخة 1'],
  [/النسخة الثانية/, 'نسخة 2'],
  [/النسخة الثالثة/, 'نسخة 3'],
  [/النسخة الرابعة/, 'نسخة 4'],
];
function normTitleKey(title) {
  return normTitle(String(title).replace(/[\(\)\[\]«»"'،,:؛!؟.\-–—]/g, ' ')).replace(/\s+/g, ' ').trim();
}
function labelFor(slug, title, lang) {
  const parts = [];
  for (const [regex, label] of MARKERS) if (regex.test(title)) parts.push(label);
  const language = lang[slug];
  if (language === 'sub' && !parts.some(part => /مترجم|فصيح|مصري/.test(part))) parts.push('E مترجم');
  else if (language === 'dub' && !parts.some(part => /مدبلج|فصيح|مصري|كاملة/.test(part))) parts.push('🇸🇦 مدبلج');
  if (!parts.length) parts.push('نسخة');
  return [...new Set(parts)].join(' · ');
}

function buildDuplicateGroups(rows) {
  const buckets = {};
  for (const row of rows) {
    const key = normTitleKey(row.title) + '|' + (row.year || '');
    (buckets[key] = buckets[key] || []).push(row);
  }
  const groups = [];
  for (const list of Object.values(buckets)) {
    if (list.length < 2) continue;
    const used = new Set();
    for (const row of list) {
      if (used.has(row.slug)) continue;
      const family = [row];
      used.add(row.slug);
      for (const other of list) {
        if (used.has(other.slug) || other.sec !== row.sec) continue;
        // The normalized title, year, and section form the family key. Descriptions
        // vary across uploaders, so they must not split otherwise identical entries.
        family.push(other);
        used.add(other.slug);
      }
      if (family.length > 1) groups.push({ sec: row.sec, title: row.title, year: row.year, members: family });
    }
  }
  return groups;
}

async function getCompleteSeriesMeta(slug, getSeriesMetaImpl, options) {
  let lastError;
  for (let attempt = 0; attempt < options.metaAttempts; attempt++) {
    try {
      const meta = await getSeriesMetaImpl(slug, { strict: true });
      if (!meta || !Array.isArray(meta.videos) || meta.videos.length === 0) {
        throw new Error('series metadata has no episodes');
      }
      const seen = new Set();
      const seenEpisodeIds = new Set();
      for (const video of meta.videos) {
        const season = Number(video.season);
        const episode = Number(video.episode);
        const id = String(video.episodeId || String(video.id || '').split(':').pop() || '').trim();
        if (!Number.isSafeInteger(season) || season < 1 || !Number.isSafeInteger(episode) || episode < 1 || !/^\d+$/.test(id)) {
          throw new Error('series metadata contains an episode without a valid season, number, or numeric ID');
        }
        const key = `${season}:${episode}`;
        if (seen.has(key)) throw new Error(`series metadata contains duplicate episode ${key}`);
        if (seenEpisodeIds.has(id)) throw new Error(`series metadata reuses episode ID ${id}`);
        seen.add(key);
        seenEpisodeIds.add(id);
      }
      return meta;
    } catch (e) {
      lastError = e;
      if (attempt + 1 < options.metaAttempts && options.retryDelay) await sleep(options.retryDelay * (attempt + 1));
    }
  }
  throw new Error(`series metadata ${slug} failed after ${options.metaAttempts} attempt(s): ${lastError && lastError.message || 'unknown error'}`);
}

async function buildFamilies(options = {}) {
  const { titles, catalog, inputs } = loadInputs(options);
  const rows = catalogRows(catalog, titles);
  const getSeriesMetaImpl = options.getSeriesMetaImpl || getSeriesMeta;
  const metaConcurrency = Math.max(1, Math.floor(Number(options.metaConcurrency) || 3));
  const metaAttempts = Math.max(1, Math.floor(Number(options.metaAttempts) || 3));
  const retryDelay = Math.max(0, Number(options.retryDelay ?? 500));
  const onProgress = options.onProgress || (message => console.log('  ' + message));

  onProgress(`scanning ${rows.length} titles for duplicate uploads`);
  const lang = await buildLanguageMap({ ...options, onProgress });
  onProgress(`language known for ${Object.keys(lang).length} titles`);

  const groups = buildDuplicateGroups(rows);
  onProgress(`duplicate families found: ${groups.length} (covering ${groups.reduce((sum, group) => sum + group.members.length, 0)} entries)`);

  const memberOf = {};
  const families = {};
  for (const group of groups) {
    const scored = group.members.map(member => ({ member, language: lang[member.slug] || '' }));
    scored.sort((a, b) => (a.language === 'dub' ? -1 : 0) - (b.language === 'dub' ? -1 : 0));
    const primary = scored[0].member;
    const seenLabel = new Map();
    const members = scored.map(({ member }) => {
      let label = labelFor(member.slug, member.title, lang);
      const count = (seenLabel.get(label) || 0) + 1;
      seenLabel.set(label, count);
      if (count > 1) label = (label ? label + ' · ' : '') + 'نسخة ' + count;
      return { slug: member.slug, label, year: member.year };
    });
    if (new Set(members.map(member => member.slug)).size !== members.length) {
      throw new Error(`duplicate member in family ${primary.slug}`);
    }
    families[primary.slug] = { sec: group.sec, title: group.title, year: group.year, members };
    for (const member of group.members) memberOf[member.slug] = primary.slug;
  }

  const seriesFamilies = Object.keys(families).filter(primary => families[primary].sec === 'series');
  onProgress(`building episode maps for ${seriesFamilies.length} series families`);
  let done = 0;
  const builtMaps = await mapLimitFailFast(seriesFamilies, async primary => {
    const family = families[primary];
    const map = {};
    for (const member of family.members) {
      const meta = await getCompleteSeriesMeta(member.slug, getSeriesMetaImpl, { metaAttempts, retryDelay });
      for (const video of meta.videos) {
        const season = Number(video.season);
        const episode = Number(video.episode);
        const episodeId = String(video.episodeId || String(video.id || '').split(':').pop() || '').trim();
        const key = `${season}:${episode}`;
        (map[key] = map[key] || []).push([member.slug, episodeId]);
      }
    }
    if (!Object.keys(map).length) throw new Error(`series family ${primary} has no verified episode map`);
    done++;
    onProgress(`episode maps: ${done}/${seriesFamilies.length}`);
    return [primary, map];
  }, metaConcurrency);
  const epMaps = Object.fromEntries(builtMaps);

  for (const [primary, map] of Object.entries(epMaps)) {
    const members = new Set(families[primary].members.map(member => member.slug));
    for (const [episode, entries] of Object.entries(map)) {
      if (!/^\d+:\d+$/.test(episode) || !Array.isArray(entries) || !entries.length) {
        throw new Error(`invalid episode map for ${primary}/${episode}`);
      }
      for (const entry of entries) {
        if (!members.has(entry[0]) || !entry[1]) throw new Error(`episode map references an invalid member for ${primary}/${episode}`);
      }
    }
  }

  verifyInputsUnchanged(inputs);
  return { families, memberOf, epMap: epMaps, lang, built: new Date().toISOString() };
}

async function refreshFamilies(options = {}) {
  const output = options.output || OUT;
  // Keep the historical lang-map.json output for scripts that consume it; the
  // embedded families snapshot also carries the same map for Worker runtime use.
  const langOutput = options.langOutput === false ? null
    : options.langOutput || (output === OUT ? path.join(__dirname, 'lang-map.json') : null);
  const snapshot = await buildFamilies(options);
  const bytes = atomicWriteJson(output, snapshot);
  if (langOutput) atomicWriteJson(langOutput, snapshot.lang);
  return { snapshot, output, bytes, langOutput };
}

async function main() {
  const started = Date.now();
  const { snapshot, output, bytes, langOutput } = await refreshFamilies();
  console.log(`families.json written (${(bytes / 1024).toFixed(0)} KB): ${output}`);
  if (langOutput) console.log(`language map written: ${langOutput}`);
  console.log(`families: ${Object.keys(snapshot.families).length} · episode maps: ${Object.keys(snapshot.epMap).length}`);
  console.log(`completed in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  console.log('\n--- samples ---');
  Object.entries(snapshot.families).slice(0, 10).forEach(([primary, family]) => {
    console.log(`  ${family.title.slice(0, 28)} [${family.sec}] -> ${family.members.map(member => member.slug.slice(0, 14) + ' (' + member.label + ')').join(' | ')}`);
  });
}

if (require.main === module) {
  main().catch(error => {
    console.error('Family refresh aborted; existing snapshot was not changed:', error && error.stack || error);
    process.exitCode = 1;
  });
}

module.exports = {
  slugOf,
  atomicWriteJson,
  loadInputs,
  buildLanguageMap,
  buildDuplicateGroups,
  buildFamilies,
  refreshFamilies,
};
