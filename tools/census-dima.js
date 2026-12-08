// Full REST census. Missing pages/totals are fatal; never overwrite a good snapshot with a partial scan.
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const { mapLimit } = require('../src/lib/async-tools.js');
const { createLibrary, text, mediaUrl } = require('../src/lib/dima-library.js');
const old = require('../src/dima.json');
const API = 'https://www.dima-toon.com/wp-json/wp/v2/';
async function request(path) {
  let error;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(API + path, { headers: { 'User-Agent': 'KrtoonZaman-CatalogAudit/1.0', Accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) { await r.body?.cancel(); throw new Error(`HTTP ${r.status} at ${path.split('?')[0]}`); }
      return { body: await r.json(), total: r.headers.has('x-wp-total') ? Number(r.headers.get('x-wp-total')) : null, pages: r.headers.has('x-wp-totalpages') ? Number(r.headers.get('x-wp-totalpages')) : null };
    } catch (e) { error = e; if (attempt < 2) await new Promise(r => setTimeout(r, 500 * (attempt + 1))); }
  }
  throw error;
}
async function collection(type, fields, extra = '') {
  const query = `${type}?per_page=100&orderby=id&order=asc&_fields=${fields}${extra}`;
  const first = await request(query + '&page=1');
  if (!Array.isArray(first.body) || !Number.isInteger(first.total) || !Number.isInteger(first.pages) || (first.total && !first.pages)) throw new Error('Missing pagination totals: ' + type);
  const rest = await mapLimit(Array.from({ length: Math.max(0, first.pages - 1) }, (_, i) => i + 2), 3, async page => {
    const result = await request(query + '&page=' + page);
    if (result.total !== first.total || result.pages !== first.pages || !Array.isArray(result.body)) throw new Error('Changing/incomplete page: ' + type + '/' + page);
    return result.body;
  });
  const rows = first.body.concat(...rest);
  if (rows.length !== first.total || new Set(rows.map(x => x.id)).size !== first.total) throw new Error('Count/ID mismatch: ' + type);
  const final = await request(query + '&page=1');
  if (final.total !== first.total || final.pages !== first.pages) throw new Error('Source changed during scan: ' + type);
  return { rows, total: first.total, pages: first.pages };
}
const built = new Date().toISOString();
try {
  const terms = await collection('cartoon', 'id,name,count', '&hide_empty=false');
  const episodes = await collection('cartoon-episode', 'id,title,cartoon,content,featured_media');
  const movies = await collection('cartoon-movie', 'id,title,content,featured_media');
  const result = createLibrary(terms.rows, episodes.rows, built);
  result.library.movies = movies.rows.map(m => ({ id: m.id, name: text(m.title?.rendered), media: !!mediaUrl(m.content?.rendered), image: m.featured_media || 0 }));
  // Only associate a taxonomy group with an old group when actual URLs AND episode numbers agree.
  const oldUrls = new Map();
  for (const s of old.series) for (const p of s.parts) for (const n of p.e) {
    const u = p.b + ((p.x || {})[n] || `${p.f}-${n}.mp4`);
    const records = oldUrls.get(u) || []; records.push({ key: s.parts[0].f, n }); oldUrls.set(u, records);
  }
  const posts = new Map(episodes.rows.map(e => [e.id, e]));
  for (const w of result.library.works) {
    if (!w.episodes.length || w.excludedEpisodes || w.episodes.some(e => !e[2])) continue;
    let keys = null;
    for (const [id, n] of w.episodes) {
      const candidates = new Set((oldUrls.get(mediaUrl(posts.get(id)?.content?.rendered)) || []).filter(x => x.n === n).map(x => x.key));
      keys = keys === null ? candidates : new Set([...keys].filter(k => candidates.has(k)));
    }
    if (keys?.size === 1) w.legacy = [...keys][0];
  }
  const imageIds = [...new Set([...result.library.works, ...result.library.movies].map(w => w.image).filter(Boolean))];
  const images = new Map(), imageFailures = [];
  await mapLimit(Array.from({ length: Math.ceil(imageIds.length / 100) }, (_, i) => imageIds.slice(i * 100, i * 100 + 100)), 2, async ids => {
    try {
      const r = await request('media?per_page=100&include=' + ids.join(',') + '&_fields=id,source_url');
      if (!Array.isArray(r.body)) throw new Error('invalid media collection');
      for (const image of r.body) if (/^https:\/\//.test(image.source_url || '')) images.set(image.id, image.source_url);
    } catch (e) { imageFailures.push(...ids); }
  });
  for (const w of [...result.library.works, ...result.library.movies]) { if (images.has(w.image)) w.poster = images.get(w.image); delete w.image; }
  const report = { built, complete: true, scope: 'Public dima-toon.com REST taxonomy, cartoon-episode and cartoon-movie; taxonomy groups may be seasons, not unique franchises. Not Cartoonat.com.',
    pages: { terms: terms.pages, episodes: episodes.pages, movies: movies.pages },
    ...result.summary, moviePosts: movies.total, moviesWithDirectMedia: result.library.movies.filter(m => m.media).length,
    posters: images.size, imageFailures, legacySnapshot: { built: old.built, groups: old.series.length },
    exclusions: result.exclusions, mediaValidation: 'Links extracted from source HTML only; this census does not probe/guarantee playback.',
    groups: result.library.works.map(({ episodes, ...w }) => ({ ...w, importedEpisodes: episodes.length, directMediaEpisodes: episodes.filter(e => e[2]).length })),
  };
  mkdirSync('docs', { recursive: true });
  writeFileSync('src/dima-library.json', JSON.stringify(result.library) + '\n');
  writeFileSync('docs/dima-census.json', JSON.stringify(report, null, 2) + '\n');
  console.log('::notice title=Dima census::' + JSON.stringify({ ...result.summary, moviePosts: report.moviePosts, moviesWithDirectMedia: report.moviesWithDirectMedia, posters: report.posters }));
} catch (e) {
  console.error('::error title=Incomplete Dima census::' + e.message);
  console.error('Existing snapshots were not overwritten.');
  process.exitCode = 1;
}
