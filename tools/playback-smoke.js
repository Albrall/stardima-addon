// Opt-in real network check, separate from deterministic unit/integration tests.
// ADDON_URL=https://... npm run smoke:playback
// Checks bytes/Range and next-episode hints, NOT decoded playback or dub identity.
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import { createDecipheriv } from 'node:crypto';
const require = createRequire(import.meta.url);
const { probeMedia } = require('../src/lib/media-probe.js');
const { ALLOWED_TARGET_DOMAINS, isSafePublicHttpsUrl, fetchAllowed } = require('../src/lib/safe-fetch.js');
const { UA, mediaRequestHeaders, unwrapEmbed } = require('../src/lib/hosts.js');
const base = (process.env.ADDON_URL || '').replace(/\/$/, '');
if (!/^https?:\/\//.test(base)) throw new Error('Set ADDON_URL to the instance being validated');
// Dima direct-media URLs use this CDN rather than the Worker proxy's allowlist.
// Keep it explicit so the smoke probe can test those URLs without widening the addon proxy.
const addonOrigin = new URL(base).origin;
const relayUrl = process.env.STARDIMA_RELAY_URL ? new URL(process.env.STARDIMA_RELAY_URL) : null;
const allowedHosts = [...new Set([new URL(base).hostname, ...(relayUrl ? [relayUrl.hostname] : []), ...ALLOWED_TARGET_DOMAINS, 'site.word.tn'])];
const relayOnly = process.env.RELAY_PLAYBACK_ONLY === '1';
const report = { checkedAt: new Date().toISOString(), addon: base, mode: relayOnly ? 'relay-acceptance' : 'full-playback', workerRelayConfigured: null, samples: [], targetEpisode: null, dynamicCdnSample: null, limitations: [
  'Media bytes and byte seeking only; no Nuvio device/decoder playback test.',
  'The target series/season/episode metadata is checked, but media bytes do not prove the underlying video or dub matches that metadata.',
  'A passing proxyHeaders contract check does not establish that Nuvio applies Referer/Origin to every HLS segment; validate on the target Nuvio version/device.',
] };
const get = async path => {
  const start = performance.now();
  const r = await fetch(base + path, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error('addon HTTP ' + r.status);
  return { data: await r.json(), ms: Math.round(performance.now() - start) };
};
async function readWithLimit(response, limit) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Empty response body');
  const parts = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) { await reader.cancel(); throw new Error('Response exceeded smoke-test limit'); }
    parts.push(value);
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { result.set(part, offset); offset += part.byteLength; }
  return result;
}

function parseAttributes(tag) {
  const result = {};
  const payload = tag.slice(tag.indexOf(':') + 1);
  for (const match of payload.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/gi)) {
    result[match[1].toUpperCase()] = match[2].replace(/^"|"$/g, '');
  }
  return result;
}

function parsePlaylist(text) {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines[0] !== '#EXTM3U') throw new Error('Invalid HLS manifest signature');
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue;
    const uri = lines.slice(i + 1).find(line => !line.startsWith('#'));
    if (!uri) continue;
    const attrs = parseAttributes(lines[i]);
    variants.push({ uri, bandwidth: Number(attrs.BANDWIDTH) || 0 });
  }
  if (variants.length) return { kind: 'master', variants };

  const segments = lines.filter(line => !line.startsWith('#'));
  const duration = lines.reduce((sum, line) => {
    const match = line.match(/^#EXTINF:([0-9.]+)/);
    return sum + (match ? Number(match[1]) : 0);
  }, 0);
  if (!segments.length || duration < 1200 || duration > 1500) {
    throw new Error(`Playlist is not the expected full 22-minute episode (${Math.round(duration)}s, ${segments.length} segments)`);
  }

  let currentKey = null;
  let mapUri = null;
  let byteRange = null;
  for (const line of lines) {
    if (line.startsWith('#EXT-X-KEY:')) currentKey = parseAttributes(line);
    if (!mapUri && line.startsWith('#EXT-X-MAP:')) mapUri = parseAttributes(line).URI || null;
    if (line.startsWith('#EXT-X-BYTERANGE:')) byteRange = line.slice(line.indexOf(':') + 1);
    if (!line.startsWith('#')) break;
  }
  const mediaSequenceLine = lines.find(line => line.startsWith('#EXT-X-MEDIA-SEQUENCE:'));
  const mediaSequence = mediaSequenceLine ? Number(mediaSequenceLine.split(':')[1]) : 0;
  const method = currentKey?.METHOD || 'NONE';
  if (method !== 'NONE' && method !== 'AES-128') throw new Error(`Unsupported HLS encryption method: ${method}`);
  if (method === 'AES-128' && !currentKey.URI) throw new Error('AES-128 playlist has no key URI');
  return {
    kind: 'media', duration, segments, firstSegment: segments[0],
    keyUri: method === 'AES-128' ? currentKey.URI : null,
    iv: method === 'AES-128' ? (currentKey.IV || null) : null,
    mediaSequence: Number.isSafeInteger(mediaSequence) && mediaSequence >= 0 ? mediaSequence : 0,
    mapUri, byteRange, endList: lines.includes('#EXT-X-ENDLIST'),
  };
}

function sequenceIv(sequence) {
  let value = BigInt(sequence);
  const iv = Buffer.alloc(16);
  for (let i = 15; i >= 0; i--) { iv[i] = Number(value & 255n); value >>= 8n; }
  if (value) throw new Error('HLS media sequence does not fit AES IV');
  return iv;
}

function parseIv(value, sequence) {
  if (!value) return sequenceIv(sequence);
  const hex = value.replace(/^0x/i, '');
  if (!/^[0-9a-f]{1,32}$/i.test(hex)) throw new Error('Invalid HLS AES IV');
  return Buffer.from(hex.padStart(32, '0'), 'hex');
}

function sniffMediaFormat(bytes) {
  const data = Buffer.from(bytes);
  for (let offset = 0; offset < Math.min(188, data.length - 376); offset++) {
    if (data[offset] === 0x47 && data[offset + 188] === 0x47 && data[offset + 376] === 0x47) return 'mpeg-ts';
  }
  const boxes = new Set(['ftyp', 'styp', 'moof', 'mdat', 'sidx', 'moov']);
  for (let offset = 4; offset + 4 <= Math.min(data.length, 512); offset++) {
    if (boxes.has(data.toString('ascii', offset, offset + 4))) return 'iso-bmff';
  }
  return null;
}

function safeMediaUrl(value, parent = base) {
  const url = new URL(String(value || ''), parent);
  if (url.origin === addonOrigin) return url.href;
  if (!isSafePublicHttpsUrl(url.href)) {
    throw new Error('Media request target is outside the smoke-test public-host guard');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) {
    throw new Error('Media request target violates HTTPS/authority checks');
  }
  return url.href;
}

function sanitizeDiagnostic(value) {
  return String(value || '')
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[url]')
    .replace(/\b(token|sig|signature|expires|key)=([A-Za-z0-9._~+\/=:-]+)/gi, '$1=[redacted]')
    .replace(/\b[A-Za-z0-9_-]{48,}\b/g, '[redacted]')
    .replace(/\s+/g, ' ').trim().slice(0, 180);
}
function summarizeEmbedHosts(embedUrl) {
  try {
    const outerHost = new URL(embedUrl).hostname.toLowerCase();
    const innerHost = new URL(unwrapEmbed(embedUrl)).hostname.toLowerCase();
    return {
      outerHost, innerHost,
      innerMatchesUqloadRelay: /^(?:[a-z0-9-]+\.)*uqload\.(?:to|co|io|ws|vc|is|com)$/.test(innerHost)
        || /^(?:[a-z0-9-]+\.)*strema\.top$/.test(innerHost),
    };
  } catch { return null; }
}
function summarizePlaybackRoute(pathname) {
  return ['/relay/v1/embed', '/relay/v1/media', '/proxy/embed', '/proxy/embed.m3u8', '/proxy'].includes(pathname)
    ? pathname : 'other';
}
function classifyPlaybackResponse(detail) {
  const text = String(detail || '').toLowerCase();
  if (/wrong relay origin/.test(text)) return 'relay-origin-mismatch';
  if (/invalid relay origin/.test(text)) return 'relay-origin-invalid';
  if (/relay not configured/.test(text)) return 'relay-not-configured';
  if (/no playable source media found/.test(text)) return 'no-playable-source';
  if (/invalid (?:embed|media) ticket|invalid embed ticket/.test(text)) return 'invalid-ticket';
  if (/forbidden (?:embed|media|redirect|resolved)/.test(text)) return 'target-rejected';
  if (/could not resolve a working stream edge/.test(text)) return 'worker-resolution-failed';
  if (/relay resolution failed/.test(text)) return 'relay-resolution-failed';
  if (/upstream \d{3}/.test(text)) return 'upstream-error';
  if (/not found/.test(text)) return 'route-not-found';
  return text ? 'other' : 'empty';
}

async function fetchBytes(url, headers, limit, timeoutMs, range) {
  const target = safeMediaUrl(url);
  const requestHeaders = { ...headers };
  if (range) requestHeaders.Range = range;
  const signal = AbortSignal.timeout(timeoutMs);
  let response, finalUrl = target, redirectSummary = null;
  if (new URL(target).origin === addonOrigin) {
    response = await fetch(target, { signal, headers: requestHeaders, redirect: 'manual' });
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location) {
      const nextUrl = new URL(location, target);
      const next = safeMediaUrl(nextUrl.href);
      redirectSummary = {
        status: response.status,
        destination: relayUrl && nextUrl.origin === relayUrl.origin ? 'configured-relay'
          : nextUrl.origin === addonOrigin ? 'addon' : 'other',
        route: relayUrl && nextUrl.origin === relayUrl.origin ? summarizePlaybackRoute(nextUrl.pathname) : 'other',
      };
      await response.body?.cancel().catch(() => {});
      const hostname = new URL(next).hostname;
      const fetched = await fetchAllowed(next, { signal, headers: requestHeaders }, timeoutMs, fetch, [], [hostname], true);
      if (fetched.forbidden || fetched.tooManyRedirects) throw new Error('Media redirect rejected by public-host guard');
      response = fetched.response;
      finalUrl = fetched.url || response.url || next;
    } else {
      finalUrl = response.url || target;
    }
  } else {
    const hostname = new URL(target).hostname;
    const fetched = await fetchAllowed(target, { signal, headers: requestHeaders }, timeoutMs, fetch, [], [hostname], true);
    if (fetched.forbidden || fetched.tooManyRedirects) throw new Error('Media redirect rejected by public-host guard');
    response = fetched.response;
    finalUrl = fetched.url || response.url || target;
  }
  if (!response.ok) {
    let detail = '';
    try { detail = sanitizeDiagnostic(new TextDecoder().decode(await readWithLimit(response.clone(), 1024))); } catch {}
    const error = new Error(`Media request HTTP ${response.status}${detail ? ': ' + detail : ''}`);
    const final = new URL(finalUrl);
    error.playbackDiagnostic = {
      status: response.status,
      origin: final.origin === addonOrigin ? 'addon'
        : relayUrl && final.origin === relayUrl.origin ? 'configured-relay' : 'other',
      path: summarizePlaybackRoute(final.pathname),
      responseClass: classifyPlaybackResponse(detail),
      redirect: redirectSummary,
    };
    throw error;
  }
  return { response, bytes: await readWithLimit(response, limit), url: finalUrl, redirect: redirectSummary };
}

async function loadMediaPlaylist(url, headers) {
  let current = url, initialRedirect = null;
  for (let depth = 0; depth < 4; depth++) {
    const { response, bytes, url, redirect } = await fetchBytes(current, headers, 2 * 1024 * 1024, 25000);
    if (depth === 0) initialRedirect = redirect;
    const effectiveUrl = url || response.url || current;
    const parsed = parsePlaylist(new TextDecoder().decode(bytes));
    if (parsed.kind === 'master') {
      const variant = parsed.variants.sort((a, b) => b.bandwidth - a.bandwidth)[0];
      current = new URL(variant.uri, effectiveUrl).href;
      continue;
    }
    return { playlist: parsed, url: effectiveUrl, status: response.status,
      contentType: response.headers.get('content-type') || '', redirect: initialRedirect };
  }
  throw new Error('Too many nested HLS variant playlists');
}

async function diagnoseDirectLulustream(source) {
  try {
    const playerUrl = 'https://luplaylu.com/e/qzo743fgg29c';
    const { data } = await get('/resolve/' + encodeURIComponent(playerUrl));
    source.directResolverType = data.type || null;
    if (!data.url || data.type !== 'hls') throw new Error('Resolver did not return an HLS media URL');
    const baseHeaders = mediaRequestHeaders(data.referer || 'https://lulustream.com/', {
      'User-Agent': UA, Accept: '*/*',
    });
    const trials = [
      { name: 'canonical-lulustream', headers: baseHeaders },
      { name: 'luplaylu-origin', headers: { ...baseHeaders, Referer: 'https://luplaylu.com/', Origin: 'https://luplaylu.com' } },
      { name: 'luplaylu-player-page', headers: { ...baseHeaders, Referer: playerUrl, Origin: 'https://luplaylu.com' } },
      { name: 'no-origin-or-referer', headers: { 'User-Agent': UA, Accept: '*/*' } },
    ];
    source.directHeaderTrials = [];
    for (const trial of trials) {
      try {
        const loaded = await loadMediaPlaylist(data.url, trial.headers);
        source.directHeaderTrials.push({ name: trial.name, status: loaded.status, ok: true });
        source.directHeaderVariant = trial.name;
        source.directManifestContentType = loaded.contentType;
        source.directDurationSeconds = Math.round(loaded.playlist.duration);
        source.directSegmentCount = loaded.playlist.segments.length;
        source.directManifestOk = true;
        return;
      } catch (error) {
        source.directHeaderTrials.push({ name: trial.name, ok: false, error: sanitizeDiagnostic(error.message) });
      }
    }
  } catch (error) { source.directManifestError = sanitizeDiagnostic(error.message); }
}

async function checkTargetEpisode() {
  const row = {
    id: 'stardima:video-78:2268', expectedSeriesTitle: 'اسرار ليلى',
    expectedSeason: 1, expectedEpisodeNumber: 1, expectedEpisode: 'اسرار ليلى - الحلقة 1',
    expectedDurationSeconds: 1359, sources: [], ok: false,
  };
  report.targetEpisode = row;
  try {
    const metaResponse = await get('/meta/series/' + encodeURIComponent('stardima:video-78') + '.json');
    const episode = (metaResponse.data.meta?.videos || []).find(video => video.id === row.id);
    row.seriesTitle = metaResponse.data.meta?.name || null;
    row.sourceEpisodeLabel = episode?.title || null;
    row.metadataSeason = episode?.season ?? null;
    row.metadataEpisodeNumber = episode?.episode ?? null;
    row.metadataIdentityOk = !!episode
      && row.seriesTitle === row.expectedSeriesTitle
      && Number(episode.season) === row.expectedSeason
      && Number(episode.episode) === row.expectedEpisodeNumber;
    if (!episode) throw new Error('Target episode is missing from series metadata');
    if (!row.metadataIdentityOk) throw new Error('Target metadata does not match the expected series, season and episode');

    const { data: listing } = await get('/stream/series/' + encodeURIComponent(row.id) + '.json');
    const streams = listing.streams || [];
    row.streamRows = streams.length;
    const candidates = streams.filter(item => /lulustream|luplaylu|uqload/i.test(item.name || ''))
      .sort((a, b) => Number(/lulustream|luplaylu/i.test(b.name || '')) - Number(/lulustream|luplaylu/i.test(a.name || '')));
    for (const stream of candidates) {
      const provider = /lulustream|luplaylu/i.test(stream.name || '') ? 'Lulustream' : 'Uqload';
      const source = { name: provider, hasUrl: !!stream.url, ok: false };
      row.sources.push(source);
      if (provider === 'Lulustream' && !row.directLuluDiagnosed) {
        row.directLuluDiagnosed = true;
        await diagnoseDirectLulustream(source);
      }
      try {
        if (!stream.url) throw new Error('Provider row has no in-app media URL');
        const streamUrl = new URL(stream.url, base);
        const luluRelay = provider === 'Lulustream' && relayUrl
          && streamUrl.origin === relayUrl.origin && streamUrl.pathname === '/relay/v1/embed';
        if (provider === 'Lulustream') source.transport = luluRelay
          ? 'private-relay' : streamUrl.origin === addonOrigin ? 'cloudflare-proxy' : 'direct-media';
        const headers = stream.behaviorHints?.proxyHeaders?.request || {};
        const loaded = await loadMediaPlaylist(stream.url, headers);
        const loadedUrl = new URL(loaded.url);
        if (luluRelay && (loadedUrl.origin !== relayUrl.origin
            || !['/relay/v1/embed', '/relay/v1/media'].includes(loadedUrl.pathname))) {
          throw new Error('Lulustream playlist left the configured private Relay routes');
        }
        const assertRelayMediaUrl = value => {
          if (!luluRelay) return;
          const target = new URL(value, loaded.url);
          if (target.origin !== relayUrl.origin || target.pathname !== '/relay/v1/media') {
            throw new Error('Lulustream HLS resource is not a signed Relay media route');
          }
        };
        source.playlistRoute = luluRelay ? loadedUrl.pathname : undefined;
        source.responseStatus = loaded.status;
        source.responseOrigin = loadedUrl.origin === addonOrigin ? 'addon'
          : relayUrl && loadedUrl.origin === relayUrl.origin ? 'configured-relay' : 'other';
        source.responsePath = summarizePlaybackRoute(loadedUrl.pathname);
        source.workerRedirect = loaded.redirect;
        const playlist = loaded.playlist;
        source.playlistStatus = loaded.status;
        source.playlistContentType = loaded.contentType;
        source.durationSeconds = Math.round(playlist.duration);
        source.segmentCount = playlist.segments.length;
        source.endList = playlist.endList;
        source.encrypted = !!playlist.keyUri;
        if (!playlist.endList) throw new Error('Lulustream playlist is incomplete: missing #EXT-X-ENDLIST');
        if (playlist.duration < 1200 || playlist.duration > 1500) throw new Error('Episode playlist duration is outside the expected 20–25 minute range');

        if (playlist.mapUri) {
          const mapUrl = new URL(playlist.mapUri, loaded.url).href;
          assertRelayMediaUrl(mapUrl);
          const { response, bytes, url: fetchedMapUrl } = await fetchBytes(mapUrl, headers, 2 * 1024 * 1024, 15000);
          assertRelayMediaUrl(fetchedMapUrl);
          source.initStatus = response.status;
          if (sniffMediaFormat(bytes) !== 'iso-bmff') throw new Error('HLS initialization map has no recognized ISO-BMFF boxes');
          source.initBytes = bytes.byteLength;
        }

        let key = null;
        if (playlist.keyUri) {
          const keyUrl = new URL(playlist.keyUri, loaded.url).href;
          assertRelayMediaUrl(keyUrl);
          const keyResult = await fetchBytes(keyUrl, headers, 1024, 15000);
          assertRelayMediaUrl(keyResult.url);
          source.keyStatus = keyResult.response.status;
          if (keyResult.bytes.byteLength !== 16) throw new Error(`Invalid HLS AES-128 key length: ${keyResult.bytes.byteLength}`);
          key = keyResult.bytes;
        }

        let range = null;
        let rangeOffset = 0;
        if (playlist.byteRange) {
          const match = playlist.byteRange.match(/^(\d+)(?:@(\d+))?$/);
          if (!match) throw new Error('Invalid first HLS byte-range declaration');
          const length = Number(match[1]);
          rangeOffset = match[2] === undefined ? 0 : Number(match[2]);
          if (!Number.isSafeInteger(length) || length < 188 || !Number.isSafeInteger(rangeOffset)) throw new Error('Invalid first HLS byte-range size');
          if (key) throw new Error('Cannot independently decrypt an AES-encrypted byte-range segment');
          range = `bytes=${rangeOffset}-${rangeOffset + length - 1}`;
        }
        const firstSegmentUrl = new URL(playlist.firstSegment, loaded.url).href;
        assertRelayMediaUrl(firstSegmentUrl);
        if (luluRelay) source.segmentRoute = new URL(firstSegmentUrl).pathname;
        const segmentResult = await fetchBytes(firstSegmentUrl, headers, 16 * 1024 * 1024, 25000, range);
        assertRelayMediaUrl(segmentResult.url);
        source.segmentStatus = segmentResult.response.status;
        source.segmentBytes = segmentResult.bytes.byteLength;
        let mediaBytes = segmentResult.bytes;
        if (key) {
          if (mediaBytes.byteLength % 16 !== 0) throw new Error('AES-128 segment is not block-aligned');
          try {
            const decipher = createDecipheriv('aes-128-cbc', Buffer.from(key), parseIv(playlist.iv, playlist.mediaSequence));
            mediaBytes = Buffer.concat([decipher.update(mediaBytes), decipher.final()]);
          } catch (error) { throw new Error('First AES-128 segment decryption failed: ' + error.message); }
          source.decryptsFirstSegment = true;
          source.decryptedSegmentBytes = mediaBytes.byteLength;
        }
        source.mediaFormat = sniffMediaFormat(mediaBytes);
        if (!source.mediaFormat) throw new Error('First segment did not contain recognizable MPEG-TS or ISO-BMFF media bytes');
        source.ok = true;
        break;
      } catch (error) {
        source.error = sanitizeDiagnostic(error.message);
        const diagnostic = error.playbackDiagnostic;
        if (diagnostic) {
          source.responseStatus = diagnostic.status;
          source.responseOrigin = diagnostic.origin;
          source.responsePath = diagnostic.path;
          source.responseClass = diagnostic.responseClass;
          source.workerRedirect = diagnostic.redirect;
        }
      }
    }
    row.lulustreamOk = row.sources.some(source => /lulustream|luplaylu/i.test(source.name || '') && source.ok);
    row.ok = row.lulustreamOk;
    if (!row.sources.length) row.error = 'No Lulustream or Uqload stream rows were returned';
    else if (!row.lulustreamOk) row.error = 'No Lulustream URL returned a full-length manifest and recognizable media bytes';
  } catch (error) { row.error = sanitizeDiagnostic(error.message); }
  console.log(`::${row.ok ? 'notice' : 'error'} title=Target episode::${JSON.stringify(row)}`);
}
async function checkDynamicCdnSample() {
  const id = 'stardima:6b1d761cd81c5:107729';
  const row = { id, ok: false, expectedPlaylistRoute: '/relay/v1/embed', expectedSegmentRoute: '/relay/v1/media',
    workerRelayConfigured: report.workerRelayConfigured };
  report.dynamicCdnSample = row;
  try {
    const { data } = await get('/stream/series/' + encodeURIComponent(id) + '.json');
    const uqloadRows = (data.streams || []).filter(stream => stream.url && /uqload/i.test(stream.name || ''));
    const classifyCandidate = stream => {
      try {
        const url = new URL(stream.url, base);
        if (relayUrl && url.origin === relayUrl.origin && url.pathname === '/relay/v1/embed') return 'direct-relay';
        if (url.origin === addonOrigin && /^\/proxy\/embed(?:\.m3u8)?$/.test(url.pathname)) return 'worker-proxy';
      } catch { /* ignore malformed stream URLs */ }
      return null;
    };
    const candidate = uqloadRows.find(stream => classifyCandidate(stream) === 'direct-relay')
      || uqloadRows.find(stream => classifyCandidate(stream) === 'worker-proxy');
    row.uqloadStreamRows = uqloadRows.length;
    row.relayCandidateCount = uqloadRows.filter(stream => classifyCandidate(stream) === 'direct-relay').length;
    row.workerProxyCandidateCount = uqloadRows.filter(stream => classifyCandidate(stream) === 'worker-proxy').length;
    row.relayCandidateRoutes = uqloadRows.slice(0, 6).map(stream => {
      try {
        const url = new URL(stream.url, base);
        return { route: summarizePlaybackRoute(url.pathname), origin: relayUrl && url.origin === relayUrl.origin
          ? 'configured-relay' : url.origin === addonOrigin ? 'addon' : 'other' };
      } catch { return { route: 'other', origin: 'other' }; }
    });
    if (!candidate) throw new Error('No Uqload Relay embed or Worker proxy stream was returned for GT1');
    row.sourceName = candidate.name || 'unnamed';
    row.requestedRoute = classifyCandidate(candidate);
    if (row.requestedRoute === 'worker-proxy') {
      try {
        const proxyUrl = new URL(candidate.url, base);
        row.workerProxyMode = proxyUrl.searchParams.get('cf') === '1' ? 'cloudflare-only' : 'relay-aware';
        const encodedEmbed = proxyUrl.searchParams.get('u');
        if (encodedEmbed) row.embedHosts = summarizeEmbedHosts(Buffer.from(encodedEmbed, 'base64url').toString('utf8'));
      } catch { /* diagnostics intentionally keep hostnames only */ }
    }
    const relayOrigin = relayUrl && relayUrl.origin;
    if (!relayOrigin) throw new Error('Configured STARDIMA_RELAY_URL is required for GT1 Relay verification');
    row.relayOrigin = relayOrigin;
    const headers = candidate.behaviorHints?.proxyHeaders?.request || {};
    let current = safeMediaUrl(candidate.url);
    let segmentUrl = null;
    let playlistBody = '';
    row.playlistResponses = [];
    for (let depth = 0; depth < 4; depth++) {
      const requestUrl = new URL(current);
      const requestRoute = requestUrl.pathname;
      const validRequestRoute = depth === 0
        ? (row.requestedRoute === 'direct-relay'
          ? requestUrl.origin === relayOrigin && requestRoute === '/relay/v1/embed'
          : requestUrl.origin === addonOrigin && /^\/proxy\/embed(?:\.m3u8)?$/.test(requestRoute))
        : requestUrl.origin === relayOrigin && requestRoute === '/relay/v1/media';
      if (!validRequestRoute) throw new Error('GT1 HLS playlist escaped the configured Relay routes');
      let fetched;
      try { fetched = await fetchBytes(current, headers, 1024 * 1024, 25000); }
      catch (error) {
        if (depth === 0 && error.playbackDiagnostic) {
          row.responseStatus = error.playbackDiagnostic.status;
          row.responseOrigin = error.playbackDiagnostic.origin;
          row.responsePath = error.playbackDiagnostic.path;
          row.responseClass = error.playbackDiagnostic.responseClass;
          row.workerRedirect = error.playbackDiagnostic.redirect;
        }
        throw error;
      }
      const effectiveUrl = fetched.url || fetched.response.url || current;
      if (depth === 0) row.workerRedirect = fetched.redirect;
      const effective = new URL(effectiveUrl);
      if (depth === 0) {
        row.responseStatus = fetched.response.status;
        row.responseOrigin = effective.origin === addonOrigin ? 'addon'
          : effective.origin === relayOrigin ? 'configured-relay' : 'other';
        row.responsePath = summarizePlaybackRoute(effective.pathname);
      }
      const expectedResponseRoute = depth === 0 ? '/relay/v1/embed' : '/relay/v1/media';
      if (effective.origin !== relayOrigin || effective.pathname !== expectedResponseRoute) {
        throw new Error('GT1 playlist response did not finish on the configured Relay route');
      }
      const contentType = fetched.response.headers.get('content-type') || '';
      row.playlistResponses.push({ requestedRoute: requestRoute, route: effective.pathname,
        status: fetched.response.status, bytes: fetched.bytes.byteLength, contentType });
      row.playlistStatus = fetched.response.status;
      row.playlistContentType = contentType;
      row.playlistRoute = effective.pathname;
      if (depth === 0) {
        row.embedPlaylistStatus = fetched.response.status;
        row.embedPlaylistBytes = fetched.bytes.byteLength;
        if (fetched.response.status !== 200) throw new Error(`GT1 /relay/v1/embed returned HTTP ${fetched.response.status}, expected 200`);
      }
      playlistBody = new TextDecoder().decode(fetched.bytes);
      if (!playlistBody.trimStart().startsWith('#EXTM3U')) throw new Error('Relay response is not an HLS playlist');
      const lines = playlistBody.split(/\r?\n/).map(line => line.trim());
      const next = lines.find(line => line && !line.startsWith('#'));
      if (!next) throw new Error('HLS playlist has no child playlist or media segment');
      const nextUrl = new URL(next, effectiveUrl);
      if (nextUrl.origin !== relayOrigin || nextUrl.pathname !== '/relay/v1/media') {
        throw new Error('GT1 HLS child URI is not a signed Relay media route');
      }
      const resolved = safeMediaUrl(nextUrl.href);
      if (lines.some(line => line.startsWith('#EXT-X-STREAM-INF')) || /\.m3u8(?:\?|$)/i.test(resolved)) {
        current = resolved;
        continue;
      }
      segmentUrl = resolved;
      break;
    }
    if (!segmentUrl) throw new Error('No media segment found within four Relay playlist levels');
    const segment = new URL(segmentUrl);
    row.segmentRoute = segment.pathname;
    row.segmentUsesRelay = segment.origin === relayOrigin && segment.pathname === '/relay/v1/media';
    if (!row.segmentUsesRelay) throw new Error('First GT1 HLS segment did not route through the configured Relay');
    const fetchedSegment = await fetchBytes(segmentUrl, headers, 65536, 20000, 'bytes=0-2047');
    row.segmentStatus = fetchedSegment.response.status;
    row.segmentBytes = fetchedSegment.bytes.byteLength;
    row.segmentFormat = sniffMediaFormat(fetchedSegment.bytes);
    if (![200, 206].includes(row.segmentStatus) || !row.segmentBytes || !row.segmentFormat) {
      throw new Error('First Relay HLS segment returned no recognizable media bytes');
    }
    row.ok = true;
  } catch (error) { row.error = sanitizeDiagnostic(error.message); }
  console.log(`::${row.ok ? 'notice' : 'error'} title=GT1 Relay Uqload sample::${JSON.stringify(row)}`);
}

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
    const streamRows = b.data.streams || [];
    if (source === 'dima-backup') {
      const dimaIndex = streamRows.findIndex(s => /ديما تون/i.test(s.name || '') && s.url);
      const stardimaIndex = streamRows.findIndex(s => s.url && !/ديما تون|jcartoon/i.test(s.name || ''));
      row.dimaBackupAvailable = dimaIndex >= 0;
      row.stardimaAlternativeAvailable = stardimaIndex >= 0;
      row.dimaFollowsStardima = dimaIndex > stardimaIndex;
      if (!row.stardimaAlternativeAvailable) throw new Error('Mapped episode did not retain a playable Stardima alternative');
      if (dimaIndex >= 0 && !row.dimaFollowsStardima) throw new Error('Dima option appeared before Stardima playback options');
    }
    const streams = streamRows.filter(s => s.url && (source !== 'dima-backup' || /ديما تون/i.test(s.name || '')));
    if (!streams.length) throw new Error('No playable stream rows');
    let tested = null;
    for (const s of streams.slice(0, 3)) {
      const headers = s.behaviorHints?.proxyHeaders?.request || {};
      if (await probeMedia(s.url, { headers, timeout: 10000, allowedHosts })) { tested = s; break; }
    }
    if (!tested) throw new Error('No sampled stream returned recognized media bytes');
    row.mediaBytes = true; row.streamName = tested.name;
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
  } catch (e) { row.error = sanitizeDiagnostic(e.message); }
  console.log(`::${row.ok ? 'notice' : 'error'} title=Playback sample::${JSON.stringify(row)}`);
}
try {
  if (relayOnly && !relayUrl) throw new Error('Set STARDIMA_RELAY_URL to the configured private Relay origin');
  if (relayOnly) {
    const { data: health } = await get('/health');
    report.workerRelayConfigured = health.privateRelayConfigured === true;
  }
  if (!relayOnly) {
    const { data: manifest } = await get('/manifest.json');
    if (!manifest.catalogs?.some(c => c.id === 'dimatoon')) throw new Error('Dima shelf missing');
  }
  await checkTargetEpisode();
  await checkDynamicCdnSample();
  if (!relayOnly) {
    await check('dimatoon-digimon-adventure-part-1', 'dima');
    await check('dimatoon-football-heroes-part-1', 'dima');
    await check('dimanative-22', 'dima-native');
    await check('dimanative-196', 'dima-native');
    await check('stardima:video-98', 'dima-backup');
  }
} catch (e) { report.error = sanitizeDiagnostic(e.message); }
const relayedPlaybackOk = report.targetEpisode?.lulustreamOk === true && report.dynamicCdnSample?.ok === true;
report.ok = !report.error && relayedPlaybackOk
  && (relayOnly || (report.samples.length === 5 && report.samples.every(s => s.ok)));
// Never save or log signed playback URLs or proxy headers.
writeFileSync('playback-smoke-report.json', JSON.stringify(report, null, 2) + '\n');
console.log(report.ok
  ? (relayOnly ? 'PASS: Relay-backed Uqload and Lulustream acceptance' : 'PASS: sampled media, seeking and next-episode hints')
  : 'FAIL: inspect playback-smoke-report.json');
if (!report.ok) process.exitCode = 1;
