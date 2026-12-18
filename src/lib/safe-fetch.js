// Restrict server-side upstream requests and validate every redirect hop.
// The domains cover Stardima pages, embed hosts, and known media/CDN endpoints.
const ALLOWED_TARGET_DOMAINS = [
  'stardima.com', 'stardima.net', 'cartoon.com.im', 'stardima.com.im',
  'hyperwatching.com', 'strema.top', 'iimag.top', 'savefiles.org', 'jcartoon.top',
  'themoviedb.org', 'tmdb.org', 'tnmr.org', 'lulustream.com', 'luplaylu.com', 'voe.sx', 'mp4upload.com',
  'uqload.to', 'uqload.co', 'uqload.io', 'uqload.ws', 'uqload.vc', 'uqload.is', 'uqload.com',
  'mixdrop.top', 'mxdrop.click', 'mxcontent.net', 'mixdrop.co', 'mixdrop.to', 'mixdrop.sx', 'mixdrop.is', 'mixdrop.bz', 'mixdrop.ch', 'mixdrop.ms', 'mixdrop.gl',
  'goodstream.one', 'goodstream.co', 'streamhg.com', 'hgcloud.to', 'streamwish.to', 'streamwish.com',
  'dood.to', 'dood.so', 'dood.ws', 'dood.re', 'dood.pm', 'doodstream.com',
  'vidmoly.to', 'vidmoly.me',
];

function normalizeHostname(value) {
  return String(value || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}
function isPermittedHost(targetUrlOrHostname, extraAllowedDomains = []) {
  if (!targetUrlOrHostname || typeof targetUrlOrHostname !== 'string') return false;
  let hostname = targetUrlOrHostname.trim();
  try {
    if (hostname.includes('://')) {
      const parsed = new URL(hostname);
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.port) return false;
      hostname = parsed.hostname;
    }
  } catch (e) { return false; }
  hostname = normalizeHostname(hostname);
  const domains = ALLOWED_TARGET_DOMAINS.concat(extraAllowedDomains || [])
    .map(normalizeHostname).filter(Boolean);
  return domains.some(apex => hostname === apex || hostname.endsWith('.' + apex));
}

function parseIpv4(hostname) {
  const parts = String(hostname || '').split('.');
  if (parts.length !== 4 || parts.some(part => !/^\d{1,3}$/.test(part))) return null;
  const octets = parts.map(Number);
  return octets.every(n => n >= 0 && n <= 255) ? octets : null;
}

function isUnsafeIpv4(octets) {
  if (!octets) return false;
  const [a, b, c, d] = octets;
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && (b === 168 || (b === 0 && c <= 2) || (b === 88 && c === 99)))
    || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
    || (a === 203 && b === 0 && c === 113)
    || (a === 255 && b === 255 && c === 255 && d === 255);
}

function parseIpv6(hostname) {
  let value = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!value.includes(':') || value.includes('%')) return null;
  const halves = value.split('::');
  if (halves.length > 2) return null;
  const parseHalf = half => half ? half.split(':') : [];
  let left = parseHalf(halves[0]);
  let right = parseHalf(halves[1] || '');
  const convertV4 = groups => {
    const last = groups[groups.length - 1];
    if (!last || !last.includes('.')) return groups;
    const octets = parseIpv4(last);
    if (!octets) return null;
    groups.splice(groups.length - 1, 1,
      ((octets[0] << 8) | octets[1]).toString(16),
      ((octets[2] << 8) | octets[3]).toString(16));
    return groups;
  };
  left = convertV4(left); right = convertV4(right);
  if (!left || !right) return null;
  if (halves.length === 1) {
    if (left.length !== 8) return null;
  } else {
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    left = [...left, ...Array(missing).fill('0'), ...right];
  }
  if (left.length !== 8 || left.some(part => !/^[0-9a-f]{1,4}$/.test(part))) return null;
  return left.map(part => parseInt(part, 16));
}

function isUnsafeIpv6(groups) {
  if (!groups) return true;
  // Only global-unicast 2000::/3 is considered, with special-purpose, transition,
  // benchmark and documentation ranges excluded as well.
  return (groups[0] & 0xe000) !== 0x2000
    || (groups[0] === 0x2001 && groups[1] <= 0x01ff) // IETF special-purpose / Teredo / ORCHID
    || (groups[0] === 0x2001 && groups[1] === 0x0db8) // documentation
    || groups[0] === 0x2002 // 6to4 can encode private IPv4 destinations
    || (groups[0] === 0x3fff && (groups[1] & 0xf000) === 0); // documentation 3fff::/20
}

function isUnsafePublicHostname(hostname) {
  const host = normalizeHostname(hostname);
  if (!host || host.includes('%')) return true;
  const localSuffixes = ['localhost', 'local', 'localdomain', 'internal', 'home', 'lan', 'test', 'invalid', 'example', 'onion'];
  if (localSuffixes.some(suffix => host === suffix || host.endsWith('.' + suffix))) return true;
  if (!host.includes('.')) return true;
  const ipv4 = parseIpv4(host);
  if (ipv4) return isUnsafeIpv4(ipv4);
  if (/^[0-9.]+$/.test(host)) return true; // malformed/legacy numeric IPv4 forms
  if (host.includes(':')) return isUnsafeIpv6(parseIpv6(host));
  return false;
}

function isSafePublicHttpsUrl(value) {
  try {
    const parsed = new URL(String(value || ''));
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.port
      && !isUnsafePublicHostname(parsed.hostname);
  } catch (e) { return false; }
}

function isAllowedProxyUrl(value, extraAllowedDomains = [], extraAllowedHosts = []) {
  try {
    const parsed = new URL(String(value || ''));
    if (!['http:', 'https:'].includes(parsed.protocol)
        || parsed.username || parsed.password || parsed.port) return false;
    if (isPermittedHost(parsed.hostname, extraAllowedDomains)) return true;
    const hostname = normalizeHostname(parsed.hostname);
    return parsed.protocol === 'https:' && !isUnsafePublicHostname(hostname)
      && (extraAllowedHosts || []).some(host => normalizeHostname(host) === hostname);
  } catch (e) { return false; }
}

function removeHeader(headers, name) {
  try { headers.delete(name); } catch (e) {
    for (const key of Object.keys(headers || {})) {
      if (key.toLowerCase() === name) delete headers[key];
    }
  }
}

const DEFAULT_BODY_MAX_BYTES = 2 * 1024 * 1024;

// Read bounded textual responses without buffering an untrusted body forever.
// `deadline` can be the end-to-end deadline returned by fetchAllowed(); callers
// using plain fetch can instead pass a body-only timeoutMs.
async function readResponseText(response, options = {}) {
  const maxBytes = Number.isSafeInteger(options.maxBytes) && options.maxBytes >= 0
    ? options.maxBytes : DEFAULT_BODY_MAX_BYTES;
  const timeoutMs = Number(options.timeoutMs);
  const deadline = Number.isFinite(options.deadline)
    ? options.deadline
    : Date.now() + Math.max(1, Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 10000);
  if (deadline <= Date.now()) {
    await response?.body?.cancel().catch(() => {});
    throw new Error('upstream response body deadline exceeded');
  }
  if (!response || !response.body) return '';

  const declaredLength = Number(response.headers && response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength >= 0 && declaredLength > maxBytes) {
    await response.body.cancel().catch(() => {});
    throw new Error('upstream response body too large');
  }

  const reader = response.body.getReader();
  let timer;
  const timeoutPromise = new Promise((resolve, reject) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      reader.cancel().catch(() => {});
      reject(new Error('upstream response body deadline exceeded'));
      return;
    }
    timer = setTimeout(() => {
      reader.cancel().catch(() => {});
      reject(new Error('upstream response body deadline exceeded'));
    }, remaining);
  });
  const readPromise = (async () => {
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('upstream response body too large');
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return new TextDecoder('utf-8').decode(bytes);
  })();

  try { return await Promise.race([readPromise, timeoutPromise]); }
  finally {
    clearTimeout(timer);
    try { reader.releaseLock(); } catch (e) { /* cancellation may still be settling */ }
  }
}

async function readResponseJson(response, options = {}) {
  const text = await readResponseText(response, options);
  try { return JSON.parse(text); }
  catch (e) { throw new Error('invalid upstream JSON'); }
}

async function fetchAllowed(target, opts = {}, ms = 15000, fetchImpl = fetch, extraAllowedDomains = [], extraAllowedHosts = [], allowSafePublicHttpsRedirects = false) {
  let current;
  try {
    const parsed = new URL(String(target || ''));
    parsed.hash = '';
    current = parsed.href;
  } catch (e) { return { forbidden: true, url: String(target || '') }; }
  if (!isAllowedProxyUrl(current, extraAllowedDomains, extraAllowedHosts)) return { forbidden: true, url: current };

  // Scoped dynamic media starts from a URL explicitly authorized by its caller
  // (a signed target on raw media routes). CDN rotation may cross several
  // previously unseen public HTTPS hosts. Record every safe redirect hop in this
  // request-local allowlist, including a runtime-reported response.url that differs
  // from the original target. The initial URL above remains strictly scope-checked;
  // no later hop may use HTTP, credentials, ports, or private/local addresses.
  const initialTarget = current;
  const dynamicRedirectHosts = new Set((extraAllowedHosts || []).map(normalizeHostname));
  const permittedHop = (value, hop) => {
    const initialRequest = hop === 0 && value === initialTarget;
    if (!allowSafePublicHttpsRedirects || initialRequest) {
      return isAllowedProxyUrl(value, extraAllowedDomains, [...dynamicRedirectHosts, ...(extraAllowedHosts || [])]);
    }
    if (!isSafePublicHttpsUrl(value)) return false;
    try { dynamicRedirectHosts.add(normalizeHostname(new URL(value).hostname)); }
    catch (e) { return false; }
    return isAllowedProxyUrl(value, extraAllowedDomains, [...dynamicRedirectHosts, ...(extraAllowedHosts || [])]);
  };
  const seen = new Set();
  const deadline = Date.now() + Math.max(1, Number(ms) || 15000);
  const { method: requestedMethod, body: initialBody, headers: requestHeaders, ...requestOptions } = opts;
  let method = String(requestedMethod || 'GET').toUpperCase();
  let body = initialBody;
  let headers = new Headers(requestHeaders || {});
  // Avoid relying on AbortSignal.any(), which is not present in every Workers
  // compatibility date. One controller covers the whole redirect chain.
  const controller = new AbortController();
  const callerSignal = opts.signal;
  const relayAbort = () => controller.abort();
  if (callerSignal && callerSignal.aborted) controller.abort();
  else callerSignal?.addEventListener('abort', relayAbort, { once: true });
  const timeout = setTimeout(() => controller.abort(), Math.max(1, deadline - Date.now()));

  try {
    for (let hop = 0; hop <= 5; hop++) {
      if (!permittedHop(current, hop)) return { forbidden: true, url: current };
      if (seen.has(current)) return { tooManyRedirects: true, url: current };
      seen.add(current);
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('upstream redirect deadline exceeded');

      const response = await fetchImpl(current, {
        ...requestOptions,
        method,
        headers,
        ...(body === undefined ? {} : { body }),
        redirect: 'manual',
        signal: controller.signal,
      });
      const finalUrl = response.url || current;
      // A few edge runtimes report a redirected response URL even for manual
      // redirects. Count and validate that implicit hop just like a Location hop.
      const finalHop = hop + (finalUrl === current ? 0 : 1);
      if (finalHop > 5 || !permittedHop(finalUrl, finalHop)) {
        await response.body?.cancel().catch(() => {});
        return finalHop > 5
          ? { tooManyRedirects: true, url: finalUrl }
          : { forbidden: true, url: finalUrl };
      }

      const location = response.headers.get('location');
      if (response.status >= 300 && response.status < 400 && location) {
        let next;
        try {
          const parsed = new URL(location, finalUrl);
          parsed.hash = '';
          next = parsed.href;
        } catch (e) {
          await response.body?.cancel().catch(() => {});
          return { forbidden: true, url: location };
        }
        await response.body?.cancel().catch(() => {});
        const nextHop = finalHop + 1;
        if (nextHop > 5) return { tooManyRedirects: true, url: next };
        if (!permittedHop(next, nextHop)) return { forbidden: true, url: next };

        const previousOrigin = new URL(finalUrl).origin;
        const nextOrigin = new URL(next).origin;
        if (nextOrigin !== previousOrigin) {
          for (const name of ['authorization', 'proxy-authorization', 'cookie']) removeHeader(headers, name);
        }
        if (((response.status === 301 || response.status === 302) && method === 'POST')
            || (response.status === 303 && method !== 'HEAD')) {
          method = 'GET';
          body = undefined;
          for (const name of ['content-encoding', 'content-language', 'content-length', 'content-location', 'content-type', 'transfer-encoding']) {
            removeHeader(headers, name);
          }
        }
        current = next;
        if (finalHop > hop) hop = finalHop;
        continue;
      }
      return { response, url: finalUrl, deadline };
    }
    return { tooManyRedirects: true, url: current };
  } finally {
    clearTimeout(timeout);
    callerSignal?.removeEventListener?.('abort', relayAbort);
  }
}

module.exports = {
  ALLOWED_TARGET_DOMAINS, isPermittedHost, isAllowedProxyUrl, isSafePublicHttpsUrl, fetchAllowed,
  readResponseText, readResponseJson, DEFAULT_BODY_MAX_BYTES,
};
