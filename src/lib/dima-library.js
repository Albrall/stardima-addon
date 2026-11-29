// Source-native import helpers: taxonomy IDs establish episode ownership, never title guessing.
function text(value) {
  return String(value || '').replace(/<[^>]*>/g, ' ').replace(/&#(x[0-9a-f]+|\d+);/gi, (_, n) => String.fromCodePoint(n[0].toLowerCase() === 'x' ? parseInt(n.slice(1), 16) : Number(n)))
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/[\u200b-\u200f\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
}
function mediaUrl(html) {
  const source = String(html || '');
  const candidates = [...source.matchAll(/(?:src|href)\s*=\s*["'](https?:[^"']+\.(?:mp4|m3u8)(?:\?[^"']*)?)["']/gi)];
  for (const m of candidates) {
    try {
      const u = new URL(text(m[1]).replace(/\\\//g, '/'));
      if (u.protocol === 'https:' && !/\/(?:blank|placeholder)\.(?:mp4|m3u8)$/i.test(u.pathname)) return u.href;
    } catch (e) { /* invalid media candidate */ }
  }
  return null;
}
function episodeNumber(title) {
  const normalized = text(title).replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
  const m = /(?:الحلقة|حلقة)\s*(\d+)/.exec(normalized);
  const n = m && Number(m[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
function createLibrary(terms, episodes, built) {
  const groups = new Map(terms.map(t => [t.id, []]));
  const unmatched = [], mediaMissing = [], numberMissing = [];
  let direct = 0;
  const episodeById = new Map();
  for (const e of episodes) {
    const url = mediaUrl(e.content?.rendered);
    if (url) direct++; else mediaMissing.push(e.id);
    const n = episodeNumber(e.title?.rendered);
    if (!n) numberMissing.push(e.id);
    const record = { id: e.id, n, title: text(e.title?.rendered), media: !!url, url, image: e.featured_media || 0 };
    episodeById.set(e.id, record);
    let assigned = false;
    for (const term of e.cartoon || []) if (groups.has(term)) { groups.get(term).push(record); assigned = true; }
    if (!assigned) unmatched.push(e.id);
  }
  const duplicates = [], works = [];
  for (const term of terms) {
    const records = groups.get(term.id).sort((a, b) => a.id - b.id);
    const counts = new Map();
    for (const e of records) if (e.n) counts.set(e.n, (counts.get(e.n) || 0) + 1);
    // Ambiguous/missing numbering is recorded, not silently overwritten or guessed.
    const unique = records.filter(e => e.n && counts.get(e.n) === 1);
    const conflicting = records.filter(e => e.n && counts.get(e.n) > 1);
    if (conflicting.length) duplicates.push({ term: term.id, episodes: conflicting.map(e => e.id) });
    works.push({ id: term.id, name: text(term.name), count: records.length, declaredCount: term.count,
      // compact [native episode post ID, actual episode number, has direct media]
      episodes: unique.map(e => [e.id, e.n, e.media ? 1 : 0, e.url]).sort((a, b) => a[1] - b[1]),
      image: records.find(e => e.image)?.image || 0,
      excludedEpisodes: records.length - unique.length,
    });
  }
  return { library: { built, source: 'https://www.dima-toon.com', works }, summary: {
    taxonomyGroups: terms.length, groupsWithEpisodes: works.filter(w => w.count).length,
    episodePosts: episodes.length, episodesWithDirectMedia: direct,
    importedNumberedEpisodes: works.reduce((n, w) => n + w.episodes.length, 0),
    playableNumberedEpisodes: works.reduce((n, w) => n + w.episodes.filter(e => e[2]).length, 0),
    groupsWithPlayableEpisodes: works.filter(w => w.episodes.some(e => e[2])).length,
    unmatchedEpisodes: unmatched.length, missingMedia: mediaMissing.length,
    missingEpisodeNumber: numberMissing.length, groupsWithDuplicateNumbers: duplicates.length,
  }, exclusions: { unmatched, mediaMissing, numberMissing, duplicates } };
}
module.exports = { text, mediaUrl, episodeNumber, createLibrary };
