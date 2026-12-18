// Private media relay used by the Cloudflare add-on for sources blocked at its edge.
// Public media routes require short-lived HMAC tickets scoped to one embed or URL.
const { resolveHost, unwrapEmbed, UA, mediaRequestHeaders, isLulustreamHost } = require('./hosts');
const { fetchAllowed, isPermittedHost, isSafePublicHttpsUrl, readResponseText } = require('./safe-fetch');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Range, Content-Type',
  'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Length, Content-Range, Content-Type',
};

function b64url(value) {
  const bytes = new TextEncoder().encode(String(value || ''));
  let bin = '';
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64url(value) {
  const text = String(value || '');
  if (!text || text.length > 8192) throw new Error('invalid base64url value');
  const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - text.length % 4) % 4));
  const bytes = Uint8Array.from(bin, char => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}
async function signPayload(payload, secret) {
  if (!secret || !globalThis.crypto?.subtle) throw new Error('relay signing secret unavailable');
  const key = await globalThis.crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const bytes = new Uint8Array(await globalThis.crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload)));
  let bin = '';
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function constantTimeEqual(left, right) {
  const a = String(left || ''), b = String(right || '');
  let mismatch = a.length ^ b.length;
  for (let i = 0, n = Math.max(a.length, b.length); i < n; i++) {
    mismatch |= (a.charCodeAt(i % (a.length || 1)) || 0) ^ (b.charCodeAt(i % (b.length || 1)) || 0);
  }
  return mismatch === 0;
}
async function verifyTicket(token, secret, expectedKind) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 2 || parts[0].length > 8192 || parts[1].length > 256) return null;
    const expected = await signPayload(parts[0], secret);
    if (!constantTimeEqual(expected, parts[1])) return null;
    const claims = JSON.parse(unb64url(parts[0]));
    const now = Math.floor(Date.now() / 1000);
    if (!claims || claims.v !== 1 || claims.kind !== expectedKind || !Number.isSafeInteger(claims.exp)
        || claims.exp <= now || claims.exp > now + 2 * 60 * 60) return null;
    return claims;
  } catch (e) { return null; }
}
async function issueTicket(claims, secret, ttl = 3600) {
  const payload = b64url(JSON.stringify({ v: 1, ...claims, exp: Math.floor(Date.now() / 1000) + ttl }));
  return payload + '.' + await signPayload(payload, secret);
}
function secretAvailable(secret) { return typeof secret === 'string' && secret.length >= 32; }
function secretEqual(req, secret) {
  return secretAvailable(secret) && constantTimeEqual(req.headers.get('authorization') || '', 'Bearer ' + secret);
}
function safeHost(value) {
  try { return new URL(String(value || '')).hostname.toLowerCase() || 'unknown'; }
  catch (e) { return 'invalid-target'; }
}
function safeErrorName(error) {
  const name = error && typeof error.name === 'string' ? error.name : 'Error';
  return /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(name) ? name : 'Error';
}
function normalizeTarget(value) {
  try {
    const parsed = new URL(String(value || ''));
    parsed.hash = '';
    return parsed.href;
  } catch (e) { return null; }
}
function isUqloadEmbed(value) {
  try {
    const original = normalizeTarget(value);
    const inner = normalizeTarget(unwrapEmbed(original));
    if (!original || !inner || !isPermittedHost(original) || !isPermittedHost(inner)) return false;
    if (new URL(original).protocol !== 'https:' || new URL(inner).protocol !== 'https:') return false;
    const host = new URL(inner).hostname.toLowerCase();
    return /^(?:[a-z0-9-]+\.)*uqload\.(?:to|co|io|ws|vc|is|com)$/.test(host)
      || /^(?:[a-z0-9-]+\.)*strema\.top$/.test(host);
  } catch (e) { return false; }
}
function isLulustreamEmbed(value) {
  try {
    const original = normalizeTarget(value);
    const inner = normalizeTarget(unwrapEmbed(original));
    if (!original || !inner || !isPermittedHost(original) || !isPermittedHost(inner)) return false;
    if (new URL(original).protocol !== 'https:' || new URL(inner).protocol !== 'https:') return false;
    return isLulustreamHost(inner);
  } catch (e) { return false; }
}
function isRelayEmbed(value) { return isUqloadEmbed(value) || isLulustreamEmbed(value); }
function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS,
  } });
}
function text(body, status) {
  return new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...CORS } });
}
function playlistResponse(body) {
  return new Response(body, { headers: {
    'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store', ...CORS,
  } });
}
function mediaHeaders(response) {
  const headers = new Headers(CORS);
  for (const name of ['content-type', 'content-length', 'accept-ranges', 'content-range']) {
    const value = response.headers.get(name);
    if (value) headers.set(name, value);
  }
  headers.set('Cache-Control', 'no-store');
  return headers;
}
async function rewritePlaylist(playlist, playlistUrl, referer, relayOrigin, secret) {
  const lines = String(playlist).split(/\r?\n/);
  const output = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') && !/URI="[^"]+"/.test(line)) {
      output.push(line);
      continue;
    }
    if (trimmed.startsWith('#')) {
      const matches = [...line.matchAll(/URI="([^"]+)"/g)];
      let cursor = 0, rewritten = '';
      for (const match of matches) {
        const target = normalizeTarget(new URL(match[1], playlistUrl).href);
        if (!target || !isSafePublicHttpsUrl(target)) throw new Error('unsafe playlist URI');
        const ticket = await issueTicket({ kind: 'relay-media', target, referer: String(referer || '') }, secret);
        rewritten += line.slice(cursor, match.index);
        rewritten += `URI="${relayOrigin}/relay/v1/media?t=${encodeURIComponent(ticket)}"`;
        cursor = match.index + match[0].length;
      }
      output.push(rewritten + line.slice(cursor));
    } else {
      const target = normalizeTarget(new URL(trimmed, playlistUrl).href);
      if (!target || !isSafePublicHttpsUrl(target)) throw new Error('unsafe playlist URI');
      const ticket = await issueTicket({ kind: 'relay-media', target, referer: String(referer || '') }, secret);
      output.push(`${relayOrigin}/relay/v1/media?t=${encodeURIComponent(ticket)}`);
    }
  }
  return output.join('\n');
}
async function fetchMedia(target, referer, request, secret, relayOrigin, forcedType = '') {
  if (!isSafePublicHttpsUrl(target)) {
    console.warn('[relay] rejected media host', safeHost(target));
    return text('forbidden media target', 403);
  }
  const requestHeaders = mediaRequestHeaders(referer, { 'User-Agent': UA, Accept: '*/*' });
  const range = request.headers.get('range');
  if (range) requestHeaders.Range = range;
  const host = safeHost(target);
  const fetched = await fetchAllowed(target, {
    method: request.method === 'HEAD' ? 'HEAD' : 'GET', headers: requestHeaders,
  }, 20000, fetch, [], [host], true);
  if (fetched.forbidden) {
    console.warn('[relay] rejected redirect host', safeHost(fetched.url));
    return text('forbidden redirect destination', 403);
  }
  if (fetched.tooManyRedirects) return text('too many upstream redirects', 508);
  const response = fetched.response;
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return text('upstream ' + response.status, response.status);
  }
  const contentType = response.headers.get('content-type') || '';
  const isPlaylist = forcedType === 'hls' || /\.m3u8(?:\?|$)/i.test(fetched.url) || /mpegurl/i.test(contentType);
  if (isPlaylist && request.method !== 'HEAD') {
    const body = await readResponseText(response, { maxBytes: 1024 * 1024, deadline: fetched.deadline });
    const rewritten = await rewritePlaylist(body, fetched.url, referer, relayOrigin, secret);
    return playlistResponse(rewritten);
  }
  return new Response(request.method === 'HEAD' ? null : response.body, {
    status: response.status, statusText: response.statusText, headers: mediaHeaders(response),
  });
}
async function resolveEmbed(embed, request, secret, relayOrigin) {
  if (!isRelayEmbed(embed)) return text('forbidden embed', 403);
  const resolved = await resolveHost(embed);
  if (!resolved || !['hls', 'mp4'].includes(resolved.type) || !isSafePublicHttpsUrl(resolved.url)
      || /\/taunt\/promo\//i.test(resolved.url)) {
    if (resolved && resolved.url) console.warn('[relay] rejected resolved media host', safeHost(resolved.url));
    return text('no playable source media found', 404);
  }
  if (resolved.type === 'mp4') {
    const ticket = await issueTicket({ kind: 'relay-media', target: resolved.url, referer: resolved.referer || '' }, secret);
    return new Response(null, { status: 307, headers: {
      Location: `${relayOrigin}/relay/v1/media?t=${encodeURIComponent(ticket)}`,
      'Cache-Control': 'no-store', ...CORS,
    } });
  }
  return fetchMedia(resolved.url, resolved.referer, request, secret, relayOrigin, 'hls');
}
async function handleRelayRequest(request, secret, configuredOrigin = '') {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (!['GET', 'HEAD'].includes(request.method)) return text('method not allowed', 405);
  if (!secretAvailable(secret)) return text('relay not configured', 503);
  if (!path.startsWith('/relay/v1/')) return text('not found', 404);
  let relayOrigin;
  try {
    const configured = new URL(String(configuredOrigin || url.origin));
    if (!isSafePublicHttpsUrl(configured.origin) || configured.pathname !== '/' || configured.search || configured.hash) {
      return text('invalid relay origin', 503);
    }
    relayOrigin = configured.origin;
    if (url.origin !== relayOrigin) return text('wrong relay origin', 421);
  } catch (e) { return text('invalid relay origin', 503); }

  if (path === '/relay/v1/resolve') {
    if (!secretEqual(request, secret)) return text('unauthorized', 401);
    let embed;
    try { embed = normalizeTarget(unb64url(url.searchParams.get('u') || '')); }
    catch (e) { return text('bad embed parameter', 400); }
    if (!embed || !isUqloadEmbed(embed)) return text('forbidden embed', 403);
    try {
      const resolved = await resolveHost(embed);
      if (!resolved || !['hls', 'mp4'].includes(resolved.type) || !isSafePublicHttpsUrl(resolved.url)
          || /\/taunt\/promo\//i.test(resolved.url)) {
        if (resolved && resolved.url) console.warn('[relay] rejected resolved media host', safeHost(resolved.url));
        return json({ error: 'no playable media found' }, 404);
      }
      return json({ url: resolved.url, type: resolved.type, referer: resolved.referer || 'https://uqload.vc/' });
    } catch (error) {
      console.error('[relay/resolve] failed', { host: safeHost(embed), error: safeErrorName(error) });
      return json({ error: 'upstream resolution failed' }, 502);
    }
  }

  if (path === '/relay/v1/embed') {
    const claims = await verifyTicket(url.searchParams.get('t'), secret, 'relay-embed');
    if (!claims || typeof claims.embed !== 'string' || !isRelayEmbed(claims.embed)) return text('invalid embed ticket', 403);
    try { return await resolveEmbed(claims.embed, request, secret, relayOrigin); }
    catch (error) {
      console.error('[relay/embed] failed', { host: safeHost(claims.embed), error: safeErrorName(error) });
      return text('relay resolution failed', 502);
    }
  }

  if (path === '/relay/v1/media') {
    const claims = await verifyTicket(url.searchParams.get('t'), secret, 'relay-media');
    if (!claims || typeof claims.target !== 'string' || typeof claims.referer !== 'string') return text('invalid media ticket', 403);
    const target = normalizeTarget(claims.target);
    if (!target || !isSafePublicHttpsUrl(target)) {
      console.warn('[relay] rejected ticket media host', safeHost(claims.target));
      return text('forbidden media target', 403);
    }
    try { return await fetchMedia(target, claims.referer, request, secret, relayOrigin); }
    catch (error) {
      console.error('[relay/media] failed', { host: safeHost(target), error: safeErrorName(error) });
      return text('media request failed', 502);
    }
  }

  return text('not found', 404);
}

module.exports = { handleRelayRequest, isUqloadEmbed, isLulustreamEmbed, isRelayEmbed, verifyTicket, issueTicket, rewritePlaylist };
