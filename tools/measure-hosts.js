// Live, token-safe per-host measurement for a deployed addon.
// Usage: ADDON_URL=https://... HOST_SAMPLE_IDS='stardima:<slug>:<episodeId>,...' npm run measure:hosts
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const { fetchAllowed, isSafePublicHttpsUrl, readResponseText } = require('../src/lib/safe-fetch.js');
const { UA } = require('../src/lib/hosts.js');

const base = String(process.env.ADDON_URL || '').replace(/\/$/, '');
if (!/^https?:\/\//i.test(base)) throw new Error('Set ADDON_URL to the isolated addon deployment');
const addonOrigin = new URL(base).origin;
const sampleIds = String(process.env.HOST_SAMPLE_IDS || 'stardima:6b1d761cd81c5:107729,stardima:video-78:2268')
  .split(',').map(value => value.trim()).filter(Boolean);
const providerNames = ['Uqload', 'Lulustream', 'Mixdrop', 'Streamhg'];
const report = {
  checkedAt: new Date().toISOString(), addon: addonOrigin, sampleIds,
  method: 'GET stream list; try direct/cloud/Relay rows; require HLS playlist plus first segment bytes (or progressive bytes); no URL/query/signature is saved.',
  hosts: Object.fromEntries(providerNames.map(name => [name, { samples: 0, passed: 0, successRate: null, routes: {} }])),
  measurements: [],
};

function providerOf(stream) {
  const name = String(stream?.name || '').toLowerCase();
  if (/uqload|strema/.test(name)) return 'Uqload';
  if (/lulustream|luplaylu/.test(name)) return 'Lulustream';
  if (/mixdrop|mxdrop/.test(name)) return 'Mixdrop';
  if (/streamhg|hgcloud|streamwish/.test(name)) return 'Streamhg';
  return null;
}
function routeOf(value) {
  try {
    const url = new URL(String(value || ''), base);
    if (url.origin === addonOrigin && url.pathname.startsWith('/proxy')) return 'addon-proxy';
    if (url.pathname.startsWith('/relay/v1/')) return 'relay';
    return 'direct';
  } catch { return 'unknown'; }
}
function safeTarget(value) {
  const target = new URL(String(value || ''), base);
  if (target.origin === addonOrigin) return target.href;
  if (!isSafePublicHttpsUrl(target.href)) throw new Error('Unsafe media target');
  return target.href;
}
async function readBytes(response, maxBytes = 65536) {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks = []; let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value.subarray(0, maxBytes - total);
      chunks.push(chunk); total += chunk.byteLength;
    }
  } finally { await reader.cancel().catch(() => {}); }
  const bytes = new Uint8Array(total); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}
async function fetchSafe(value, headers = {}, range) {
  const target = safeTarget(value);
  const requestHeaders = new Headers({ 'User-Agent': UA, Accept: '*/*' });
  for (const [name, header] of Object.entries(headers || {})) if (header != null) requestHeaders.set(name, String(header));
  if (range) requestHeaders.set('Range', range);
  const signal = AbortSignal.timeout(20000);
  if (new URL(target).origin === addonOrigin) {
    const response = await fetch(target, { headers: requestHeaders, signal });
    return { response, url: response.url || target };
  }
  const host = new URL(target).hostname;
  const fetched = await fetchAllowed(target, { headers: requestHeaders, signal }, 20000, fetch, [], [host], true);
  if (fetched.forbidden || fetched.tooManyRedirects || !fetched.response) throw new Error('Media redirect blocked');
  return { response: fetched.response, url: fetched.url };
}
async function measureStream(stream) {
  const measurement = {
    provider: providerOf(stream), route: routeOf(stream.url), transport: /مباشر/i.test(stream.name || '') ? 'direct' :
      /relay/i.test(stream.name || '') ? 'relay' : /سحابي/i.test(stream.name || '') ? 'cloud' : 'other',
    streamName: String(stream.name || '').slice(0, 100), ok: false,
  };
  const headers = stream.behaviorHints?.proxyHeaders?.request || {};
  try {
    let current = safeTarget(stream.url);
    let segment = null;
    for (let depth = 0; depth < 4; depth++) {
      const { response, url } = await fetchSafe(current, headers);
      measurement.playlistStatus = response.status;
      measurement.contentType = (response.headers.get('content-type') || '').split(';')[0].slice(0, 80);
      if (!response.ok) { await response.body?.cancel().catch(() => {}); return measurement; }
      const looksLikePlaylist = /mpegurl/i.test(measurement.contentType) || /\.m3u8(?:\?|$)/i.test(current);
      let body;
      if (looksLikePlaylist) body = await readResponseText(response, { maxBytes: 1024 * 1024, timeoutMs: 15000 });
      else {
        const preview = await readBytes(response, 65536);
        body = new TextDecoder().decode(preview);
        if (!body.trimStart().startsWith('#EXTM3U')) {
          measurement.bytes = preview.byteLength;
          measurement.ok = measurement.bytes > 0;
          return measurement;
        }
      }
      if (!body.trimStart().startsWith('#EXTM3U')) {
        measurement.bytes = new TextEncoder().encode(body).byteLength;
        measurement.ok = measurement.bytes > 0;
        return measurement;
      }
      const firstUri = body.split(/\r?\n/).map(line => line.trim()).find(line => line && !line.startsWith('#'));
      if (!firstUri) return measurement;
      const next = safeTarget(new URL(firstUri, url).href);
      if (body.includes('#EXT-X-STREAM-INF') || /\.m3u8(?:\?|$)/i.test(next)) { current = next; continue; }
      segment = next;
      break;
    }
    if (!segment) return measurement;
    measurement.segmentRoute = routeOf(segment);
    const result = await fetchSafe(segment, headers, 'bytes=0-65535');
    measurement.segmentStatus = result.response.status;
    measurement.segmentContentType = (result.response.headers.get('content-type') || '').split(';')[0].slice(0, 80);
    const bytes = await readBytes(result.response, 65536);
    measurement.segmentBytes = bytes.byteLength;
    measurement.ok = [200, 206].includes(result.response.status) && bytes.byteLength > 0;
    return measurement;
  } catch (error) {
    measurement.error = error && typeof error.name === 'string' ? error.name.slice(0, 32) : 'Error';
    return measurement;
  }
}

for (const id of sampleIds) {
  const requestPath = `/stream/series/${encodeURIComponent(id)}.json`;
  let data;
  try {
    const response = await fetch(addonOrigin + requestPath, { signal: AbortSignal.timeout(25000) });
    if (!response.ok) throw new Error('stream list HTTP ' + response.status);
    data = await response.json();
  } catch (error) {
    report.measurements.push({ id, error: 'stream-list-unavailable', status: error?.name || 'Error' });
    continue;
  }
  const byProvider = Object.fromEntries(providerNames.map(name => [name, []]));
  for (const stream of data.streams || []) {
    const provider = providerOf(stream);
    if (provider && stream.url) byProvider[provider].push(stream);
  }
  for (const provider of providerNames) {
    const rows = byProvider[provider];
    if (!rows.length) continue;
    // Measure both the resolved/direct route and the in-app cloud/Relay route when offered.
    const choices = [];
    for (const stream of rows) {
      const transport = /مباشر/i.test(stream.name || '') ? 'direct' : /relay/i.test(stream.name || '') ? 'relay' : /سحابي/i.test(stream.name || '') ? 'cloud' : 'other';
      const key = transport === 'direct' ? 'direct' : transport === 'relay' ? 'relay' : transport === 'cloud' ? 'cloud' : 'other';
      if (!choices.some(item => item.key === key)) choices.push({ key, stream });
    }
    for (const choice of choices) {
      const result = await measureStream(choice.stream);
      report.measurements.push({ id, ...result });
      const host = report.hosts[provider];
      host.samples++;
      if (result.ok) host.passed++;
      host.routes[result.route] ||= { samples: 0, passed: 0 };
      host.routes[result.route].samples++;
      if (result.ok) host.routes[result.route].passed++;
    }
  }
}
for (const host of Object.values(report.hosts)) {
  host.successRate = host.samples ? Number((host.passed / host.samples).toFixed(3)) : null;
  for (const route of Object.values(host.routes)) route.successRate = route.samples ? Number((route.passed / route.samples).toFixed(3)) : null;
}
writeFileSync('host-measurement-report.json', JSON.stringify(report, null, 2) + '\n');
for (const [name, result] of Object.entries(report.hosts)) {
  console.log(`${name}: ${result.passed}/${result.samples} sample transports (success=${result.successRate ?? 'n/a'})`);
}
console.log('Host report written to host-measurement-report.json; signed URLs and tokens were not recorded.');
if (!report.measurements.length || report.measurements.some(item => item.error || !item.ok)) process.exitCode = 1;
