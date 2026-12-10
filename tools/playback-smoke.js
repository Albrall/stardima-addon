// Opt-in real network check, separate from deterministic unit/integration tests.
// ADDON_URL=https://... npm run smoke:playback
// Checks bytes/Range and next-episode hints, NOT decoded playback or dub identity.
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const { probeMedia } = require('../src/lib/media-probe.js');
const base = (process.env.ADDON_URL || '').replace(/\/$/, '');
if (!/^https?:\/\//.test(base)) throw new Error('Set ADDON_URL to the instance being validated');
// Direct Dima backups use this CDN rather than the Worker proxy's allowlist.
// Keep it explicit so the smoke probe can test those URLs without widening the addon proxy.
const allowedHosts = [new URL(base).hostname, 'site.word.tn'];
const report = { checkedAt: new Date().toISOString(), addon: base, samples: [], limitations: [
  'Media bytes and byte seeking only; no decoder/device playback test.',
  'Does not verify dub, edition, or full episode content.',
] };
const get = async path => {
  const start = performance.now();
  const r = await fetch(base + path, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error('addon HTTP ' + r.status);
  return { data: await r.json(), ms: Math.round(performance.now() - start) };
};
async function check(id, source) {
  const row = { id, source, ok: false };
  report.samples.push(row);
  try {
    let videos = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      row.metadataAttempts = attempt + 1;
      const { data } = await get('/meta/series/' + encodeURIComponent(id) + '.json');
      videos = data.meta?.videos || [];
      row.metadataTitle = data.meta?.name;
      row.metadataFields = Object.keys(data.meta || data);
      row.metadataEpisodeCount = videos.length;
      if (videos.length >= 2) break;
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 1000));
    }
    if (videos.length < 2) throw new Error('No pair of episodes to test');
    const first = videos[0], second = videos[1];
    const a = await get('/stream/series/' + encodeURIComponent(first.id) + '.json');
    const b = await get('/stream/series/' + encodeURIComponent(first.id) + '.json');
    row.coldStreamMs = a.ms; row.warmStreamMs = b.ms;
    const streams = b.data.streams?.filter(s => s.url && (source !== 'primary' || !/ديما تون|jcartoon/i.test(s.name || ''))) || [];
    if (!streams.length) throw new Error('No playable stream rows');
    let tested = null;
    for (const s of streams.slice(0, 3)) {
      const headers = s.behaviorHints?.proxyHeaders?.request || {};
      if (await probeMedia(s.url, { headers, timeout: 10000, allowedHosts })) { tested = s; break; }
    }
    if (!tested) throw new Error('No sampled stream returned recognized media bytes');
    row.mediaBytes = true; row.streamName = tested.name;
    if (source === 'primary') {
      const cloud = streams.find(s => s.url.startsWith(base + '/proxy/embed?'));
      if (cloud) {
        row.cloudMediaBytes = await probeMedia(cloud.url, { timeout: 15000, allowedHosts });
        if (!row.cloudMediaBytes) throw new Error('Primary cloud alternative did not return media bytes');
      }
    }
    // Only progressive MP4 is required to support byte-range seeking here.
    if (/\.mp4(?:\?|$)/i.test(tested.url)) {
      const range = await fetch(tested.url, { signal: AbortSignal.timeout(10000), headers: {
        ...(tested.behaviorHints?.proxyHeaders?.request || {}), Range: 'bytes=1024-2047',
      } });
      row.byteSeeking = range.status === 206 && /^bytes 1024-2047\//.test(range.headers.get('content-range') || '');
      await range.body?.cancel();
      if (!row.byteSeeking) throw new Error('Progressive source did not honor the requested Range');
    }
    const next = await get('/stream/series/' + encodeURIComponent(second.id) + '.json');
    const group = tested.behaviorHints?.bingeGroup;
    const same = (next.data.streams || []).find(s => s.url && s.behaviorHints?.bingeGroup === group);
    row.nextEpisodeHints = !!group && !!same && tested.url !== same.url &&
      tested.behaviorHints?.filename !== same.behaviorHints?.filename;
    if (!row.nextEpisodeHints) row.nextGroups = (next.data.streams || []).map(s => s.behaviorHints?.bingeGroup).filter(Boolean);
    if (!row.nextEpisodeHints) throw new Error('No distinct next episode with matching source group');
    row.ok = true;
  } catch (e) { row.error = e.message; }
  console.log(`::${row.ok ? 'notice' : 'error'} title=Playback sample::${JSON.stringify(row)}`);
}
try {
  const { data: manifest } = await get('/manifest.json');
  if (!manifest.catalogs?.some(c => c.id === 'dimatoon')) throw new Error('Dima shelf missing');
  await check('dimatoon-digimon-adventure-part-1', 'dima');
  await check('dimatoon-football-heroes-part-1', 'dima');
  await check('dimanative-22', 'dima-native');
  await check('dimanative-196', 'dima-native');
  await check('stardima:video-98', 'primary');
} catch (e) { report.error = e.message; }
report.ok = !report.error && report.samples.length === 5 && report.samples.every(s => s.ok);
// Never save or log signed playback URLs or proxy headers.
writeFileSync('playback-smoke-report.json', JSON.stringify(report, null, 2) + '\n');
console.log(report.ok ? 'PASS: sampled media, seeking and next-episode hints' : 'FAIL: inspect playback-smoke-report.json');
if (!report.ok) process.exitCode = 1;
