// Generic stream extractor for the third-party video hosts that hyperwatching
// embeds (Lulustream, Mixdrop, Uqload, Goodstream/strema, Streamhg/hgcloud, etc).
// Strategy: fetch the host embed page, unpack any Dean Edwards packer, then
// search the unpacked + raw HTML for an HLS (.m3u8) or progressive (.mp4) URL.

const { unpackAll } = require('./unpacker');
const { fetchAllowed, readResponseText, isPermittedHost } = require('./safe-fetch');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const UQLOAD_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36';
function isUqloadHost(value) {
  try {
    const host = new URL(String(value)).hostname.toLowerCase();
    return ['uqload.vc', 'uqload.io', 'uqload.net', 'uqload.com', 'uqload.to', 'uqload.co', 'uqload.ws', 'uqload.is']
      .some(domain => host === domain || host.endsWith('.' + domain));
  } catch (e) { return false; }
}
function userAgentFor(value) { return isUqloadHost(value) ? UQLOAD_UA : UA; }

function isLulustreamHost(value) {
  try {
    const host = new URL(String(value)).hostname.toLowerCase();
    return host === 'lulustream.com' || host.endsWith('.lulustream.com')
      || host === 'luplaylu.com' || host.endsWith('.luplaylu.com');
  } catch (e) { return false; }
}
function canonicalOrigin(value) {
  try {
    const url = new URL(String(value));
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    return isLulustreamHost(url.href) ? 'https://lulustream.com' : url.origin;
  } catch (e) { return null; }
}
function canonicalReferer(value) {
  const origin = canonicalOrigin(value);
  return origin ? origin + '/' : null;
}
function normalizeLulustreamPlayerUrl(value) {
  try {
    const url = new URL(String(value));
    if (url.hostname.toLowerCase() === 'lulustream.com' || url.hostname.toLowerCase() === 'www.lulustream.com') {
      // The current player page is served by this alias; resolving the canonical
      // upload host from Workers can return no player HTML even though the alias works.
      url.hostname = 'luplaylu.com';
    }
    return url.href;
  } catch (e) { return value; }
}
// The media CDNs for Lulustream require both Referer and Origin. The redirect
// host (luplaylu.com) is an alias; use the service's canonical origin so the
// signed HLS playlist and every segment see the same browser-style headers.
function mediaRequestHeaders(referer, headers = {}) {
  const out = { ...headers };
  const normalized = canonicalReferer(referer);
  if (normalized) {
    out.Referer = normalized;
    out.Origin = new URL(normalized).origin;
  }
  return out;
}

function normalizeUrl(u) {
  if (!u) return null;
  u = u.trim().replace(/\\\//g, '/'); // unescape \/
  if (u.startsWith('//')) u = 'https:' + u;
  return u;
}

// Pull candidate stream URLs out of a blob of (unpacked) JS/HTML.
function extractCandidates(blob) {
  const found = { m3u8: [], mp4: [] };
  // Direct URLs
  for (const m of blob.matchAll(/https?:\/\/[^"'\s\\<>]+?\.m3u8[^"'\s\\<>]*/g)) found.m3u8.push(m[0]);
  for (const m of blob.matchAll(/https?:\/\/[^"'\s\\<>]+?\.mp4[^"'\s\\<>]*/g)) found.mp4.push(m[0]);
  // Protocol-relative URLs (e.g. mixdrop wurl = //host/file.mp4?...)
  for (const m of blob.matchAll(/["'(]\/\/[^"'\s\\<>]+?\.mp4[^"'\s\\<>]*/g)) found.mp4.push(normalizeUrl(m[0].slice(1)));
  for (const m of blob.matchAll(/["'(]\/\/[^"'\s\\<>]+?\.m3u8[^"'\s\\<>]*/g)) found.m3u8.push(normalizeUrl(m[0].slice(1)));
  // Common JS variable patterns
  const varPatterns = [
    /wurl\s*[:=]\s*["']([^"']+)["']/g,
    /furl\s*[:=]\s*["']([^"']+)["']/g,
    /\bfile\s*[:=]\s*["']([^"']+\.(?:m3u8|mp4)[^"']*)["']/g,
    /\bsrc\s*[:=]\s*["']([^"']+\.(?:m3u8|mp4)[^"']*)["']/g,
    /["']?(?:hls_?url|stream_?url|video_?url|playlist)["']?\s*[:=]\s*["']([^"']+\.(?:m3u8|mp4)[^"']*)["']/gi,
  ];
  for (const re of varPatterns) {
    for (const m of blob.matchAll(re)) {
      const u = normalizeUrl(m[1]);
      if (!u) continue;
      if (u.includes('.m3u8')) found.m3u8.push(u);
      else if (u.includes('.mp4')) found.mp4.push(u);
    }
  }
  found.m3u8 = [...new Set(found.m3u8.filter(Boolean))];
  found.mp4 = [...new Set(found.mp4.filter(Boolean))];
  return found;
}

// Some hosts (Goodstream via strema.top) hand back a tiny "validating" page with
// a form that must be POSTed before the real player HTML is returned.
function parseForm(html) {
  const m = html.match(/<form[^>]*action=["']([^"']+)["'][^>]*>([\s\S]*?)<\/form>/i);
  if (!m) return null;
  const action = m[1].replace(/&amp;/g, '&');
  const fields = {};
  const ire = /<input[^>]*>/gi; let i;
  while ((i = ire.exec(m[2]))) {
    const tag = i[0];
    const name = (tag.match(/name=["']([^"']+)["']/i) || [])[1];
    if (!name) continue;
    const val = (tag.match(/value=["']([^"']*)["']/i) || [])[1] || '';
    fields[name] = val.replace(/&amp;/g, '&');
  }
  return { action, fields };
}
async function submitForm(pageUrl, html, ms = 15000, userAgent = UA) {
  const f = parseForm(html);
  if (!f) return null;
  const action = normalizeUrl(new URL(f.action, pageUrl).href);
  const body = Object.entries(f.fields)
    .map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
  try {
    const pageHeaders = {
      'User-Agent': userAgent, 'Referer': pageUrl, 'Accept': '*/*',
      'Content-Type': 'application/x-www-form-urlencoded',
    };
    const origin = canonicalOrigin(pageUrl);
    if (origin) pageHeaders.Origin = origin;
    const fetched = await fetchAllowed(action, {
      method: 'POST', headers: pageHeaders, body,
    }, ms);
    if (fetched.forbidden || fetched.tooManyRedirects || !fetched.response.ok) return null;
    return {
      html: await readResponseText(fetched.response, { maxBytes: 2 * 1024 * 1024, deadline: fetched.deadline }),
      url: fetched.url,
    };
  } catch (e) { return null; }
}

function isUqloadPromoUrl(value) {
  return /\/taunt\/promo(?:\/|$)/i.test(String(value || ''));
}
function pick(cand, referer) {
  // Some Uqload pages expose the short promo playlist alongside the real source.
  // Prefer a non-promo candidate; if only the promo exists, report no stream rather
  // than letting callers mistake the ad for the episode.
  const hls = cand.m3u8.find((url) => !isUqloadPromoUrl(url));
  if (hls) return { url: hls, type: 'hls', referer };
  const mp4 = cand.mp4.find((url) => !isUqloadPromoUrl(url));
  if (mp4) return { url: mp4, type: 'mp4', referer };
  return null;
}
function normalizeUqloadMediaUrl(raw, pageUrl) {
  let value = String(raw || '').trim()
    .replace(/&amp;/gi, '&')
    .replace(/\\u002f/gi, '/')
    .replace(/\\x2f/gi, '/')
    .replace(/\\\//g, '/');
  if (/^https?%3a/i.test(value) || /^%2f%2f/i.test(value)) {
    try { value = decodeURIComponent(value); } catch (e) { /* retain the raw candidate */ }
  }
  if (value.startsWith('//')) value = 'https:' + value;
  try {
    const parsed = new URL(value, pageUrl);
    if (!['http:', 'https:'].includes(parsed.protocol) || !isPermittedHost(parsed.href)
        || !/\.(?:m3u8|mp4)(?:$|[?#])/i.test(parsed.href) || isUqloadPromoUrl(parsed.href)) return null;
    return parsed.href;
  } catch (e) { return null; }
}
function findUqloadMaster(blob, pageUrl) {
  const normalized = String(blob || '')
    .replace(/\\u002f/gi, '/')
    .replace(/\\x2f/gi, '/')
    .replace(/\\\//g, '/');
  const patterns = [
    /\bfile\b["']?\s*[:=]\s*["']([^"']*master\.m3u8[^"']*)["']/gi,
    /(?:https?:)?\/\/strm\d*\.uqload\.[a-z]{2,}\/[^"'\\\s<>]*master\.m3u8[^"'\\\s<>]*/gi,
  ];
  for (const source of [normalized, blob]) {
    for (const pattern of patterns) {
      for (const match of source.matchAll(pattern)) {
        const candidate = normalizeUqloadMediaUrl(match[1] || match[0], pageUrl);
        if (candidate && /\.m3u8(?:$|[?#])/i.test(candidate)) return candidate;
      }
    }
  }
  return null;
}
function scan(html, pageUrl) {
  const blob = unpackAll(html) + '\n' + html;
  const cand = extractCandidates(blob);
  const hit = pick(cand, canonicalReferer(pageUrl) || new URL(pageUrl).origin + '/');
  if (isUqloadHost(pageUrl)) {
    const url = (hit && normalizeUqloadMediaUrl(hit.url, pageUrl)) || findUqloadMaster(blob, pageUrl);
    if (url) return { url, type: /\.m3u8(?:$|[?#])/i.test(url) ? 'hls' : 'mp4', referer: canonicalReferer(pageUrl) };
  } else if (hit) return hit;
  const inner = blob.match(/https?:\/\/[^"'\s\\<>]+?\/embed[^"'\s\\<>]*/i);
  return inner ? { inner: inner[0], html, pageUrl } : null;
}

// Several servers are only wrappers: the real player sits in a query parameter.
// hyperwatching's "Uqload" entry, for instance, is
//   https://strema.top/embed2/?id=https%3A%2F%2Fuqload.vc%2Fembed-xxxx.html
// and the wrapper's own chain (a form POST plus a redirect) is exactly what used to
// fail, while the player behind it answers straight away. So unwrap first.
const WRAPPER_PARAMS = ['id', 'url', 'u', 'file', 'v', 'link', 'link_id'];
function unwrapEmbed(u) {
  try {
    const url = new URL(u);
    for (const k of WRAPPER_PARAMS) {
      const v = url.searchParams.get(k);
      if (v && /^https?:\/\//i.test(v)) return v;
    }
  } catch (e) { /* not a parseable URL */ }
  return u;
}

// Resolve a host embed URL to a playable stream.
// Returns { url, type: 'hls'|'mp4', referer } or null.
async function resolveHost(embedUrl, depth = 0) {
  if (!embedUrl || depth > 2) return null;
  const inner = depth === 0 ? unwrapEmbed(embedUrl) : embedUrl;
  const playerUrl = normalizeLulustreamPlayerUrl(inner);
  const r = await resolveHostInner(playerUrl, depth);
  if (r) return r;
  // Some mirrors still serve the original hostname; use it only after trying the
  // player alias, then fall back to the outer wrapper as before.
  if (playerUrl !== inner) {
    const original = await resolveHostInner(inner, depth);
    if (original) return original;
  }
  // a wrapper that gave us a dead inner link may still work the long way round
  return inner !== embedUrl ? resolveHostInner(embedUrl, depth) : null;
}

async function resolveHostInner(embedUrl, depth) {
  if (!embedUrl || depth > 2) return null;
  const userAgent = userAgentFor(embedUrl);
  let html, effective = embedUrl;
  try {
    // Fetch each provider's player as a same-origin embed. Some (notably
    // Uqload and Lulustream) return a different media asset when Referer/Origin
    // are missing or belong to the aggregator rather than the player host.
    const pageHeaders = mediaRequestHeaders(embedUrl, {
      'User-Agent': userAgent,
      'Accept-Language': 'en-US,en;q=0.9',
      Accept: 'text/html,application/xhtml+xml',
    });
    const fetched = await fetchAllowed(embedUrl, { headers: pageHeaders }, 12000);
    if (fetched.forbidden || fetched.tooManyRedirects || !fetched.response.ok) return null;
    html = await readResponseText(fetched.response, { maxBytes: 2 * 1024 * 1024, deadline: fetched.deadline });
    effective = fetched.url;
  } catch (e) { return null; }

  // 1) straight extraction (includes unpacking any packer)
  let r = scan(html, effective);
  if (r && r.url) return r;

  // 2) "validating" interstitial: POST the form, then extract from the player page
  if (/<form/i.test(html)) {
    const sub = await submitForm(effective, html, 15000, userAgent);
    if (sub) {
      const r2 = scan(sub.html, sub.url);
      if (r2 && r2.url) return r2;
      if (r2 && r2.inner) return resolveHost(r2.inner, depth + 1);
      // player page may itself be a wrapper
      if (/<iframe|embed[^"']*\.html/i.test(sub.html)) {
        const m = sub.html.match(/(?:src|action)=["']([^"']*(?:embed|player)[^"']*)["']/i);
        if (m) return resolveHost(normalizeUrl(new URL(m[1], sub.url).href), depth + 1);
      }
    }
  }

  // 3) one level of inner-embed following
  if (r && r.inner && r.inner !== embedUrl) return resolveHost(r.inner, depth + 1);
  return null;
}

module.exports = {
  resolveHost, unwrapEmbed, extractCandidates, normalizeUrl, UA, UQLOAD_UA, userAgentFor,
  isUqloadHost, isLulustreamHost, canonicalOrigin, canonicalReferer, mediaRequestHeaders,
  normalizeLulustreamPlayerUrl,
};
