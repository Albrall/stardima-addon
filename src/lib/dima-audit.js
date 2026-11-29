// Conservative offline title audit. Eligibility is not proof of identical dub/edit.
// No prefix/fuzzy matches, season stripping, or guessing edition offsets.
const { normTitle } = require('./stardima');
function titleKey(title) {
  return normTitle(String(title || '')).replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}
function auditDima(dima, catalog) {
  const items = (catalog.series && catalog.series.items) || [];
  const bySlug = new Map(items.map(item => [item[0], item]));
  const playbackMap = {}, mappings = [], issues = [];
  const series = dima.series || [];
  const invalid = new Set();
  series.forEach((s, i) => {
    const seen = new Set();
    for (const p of s.parts || []) {
      if (!Number.isInteger(p.p) || p.p < 1 || !p.f || !/^https:\/\//.test(p.b || '')) {
        issues.push({ index: i, title: s.n, reason: 'invalid_part' }); invalid.add(i);
      }
      for (const ep of p.e || []) {
        const coordinate = p.p + ':' + ep;
        if (!Number.isInteger(ep) || ep < 1 || seen.has(coordinate)) {
          issues.push({ index: i, title: s.n, coordinate, reason: 'invalid_or_duplicate_episode' }); invalid.add(i);
        }
        seen.add(coordinate);
      }
    }
    if (!(s.parts || []).length) { invalid.add(i); issues.push({ index: i, reason: 'missing_parts' }); }
  });
  for (const [slug, index] of Object.entries(dima.map || {})) {
    const item = bySlug.get(slug), target = series[index];
    let reason = null;
    if (!item || !target) reason = 'missing_work';
    else if (invalid.has(index)) reason = 'invalid_episode_index';
    else if (/مترجم|subbed|subtitled/i.test(item[1])) reason = 'language_unverified';
    else if (!titleKey(item[1]) || titleKey(item[1]) !== titleKey(target.n)) reason = 'edition_or_title_mismatch';
    if (!reason) playbackMap[slug] = index;
    mappings.push({ slug, sourceTitle: item && item[1], targetTitle: target && target.n,
      index, status: reason ? 'excluded' : 'eligible_exact_title', reason: reason || 'runtime_season_episode_check_required' });
  }
  const eligible = Object.keys(playbackMap).length;
  return { playbackMap, summary: {
    sourceSeries: series.length,
    sourceEpisodes: series.reduce((n, s) => n + (s.parts || []).reduce((a, p) => a + (p.e || []).length, 0), 0),
    existingMappings: mappings.length, eligibleMappings: eligible,
    excludedMappings: mappings.length - eligible,
    mappedSourceSeries: new Set(Object.values(playbackMap)).size,
    indexIssues: issues.length,
  }, caveat: 'Exact normalized titles only. Dub, edition and episode content are not verified; live metadata must supply exact season and episode. Excluded works remain available in the independent catalog.', mappings, issues };
}
module.exports = { auditDima, titleKey };
