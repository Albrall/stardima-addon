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

function isPermittedHost(targetUrlOrHostname, extraAllowedDomains = []) {
  if (!targetUrlOrHostname || typeof targetUrlOrHostname !== 'string') return false;
  let hostname = targetUrlOrHostname.toLowerCase().trim();
  try {
    if (hostname.includes('://')) {
      const parsed = new URL(hostname);
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.port) return false;
      hostname = parsed.hostname.toLowerCase();
    }
  } catch (e) { return false; }
  const domains = ALLOWED_TARGET_DOMAINS.concat(extraAllowedDomains || []);
  return domains.some(apex => hostname === apex || hostname.endsWith('.' + apex));
}

function isAllowedProxyUrl(value, extraAllowedDomains = []) {
  try {
    const parsed = new URL(String(value || ''));
    return ['http:', 'https:'].includes(parsed.protocol)
      && !parsed.username && !parsed.password && !parsed.port
      && isPermittedHost(parsed.hostname, extraAllowedDomains);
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

async function fetchAllowed(target, opts = {}, ms = 15000, fetchImpl = fetch, extraAllowedDomains = []) {
  let current;
  try {
    const parsed = new URL(String(target || ''));
    parsed.hash = '';
    current = parsed.href;
  } catch (e) { return { forbidden: true, url: String(target || '') }; }
  if (!isAllowedProxyUrl(current, extraAllowedDomains)) return { forbidden: true, url: current };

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
      if (!isAllowedProxyUrl(current, extraAllowedDomains)) return { forbidden: true, url: current };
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
      if (!isAllowedProxyUrl(finalUrl, extraAllowedDomains)) {
        await response.body?.cancel().catch(() => {});
        return { forbidden: true, url: finalUrl };
      }

      const location = response.headers.get('location');
      if (response.status >= 300 && response.status < 400 && location) {
        let next;
        try {
          const parsed = new URL(location, current);
          parsed.hash = '';
          next = parsed.href;
        } catch (e) {
          await response.body?.cancel().catch(() => {});
          return { forbidden: true, url: location };
        }
        await response.body?.cancel().catch(() => {});
        if (!isAllowedProxyUrl(next, extraAllowedDomains)) return { forbidden: true, url: next };
        if (hop === 5) return { tooManyRedirects: true, url: next };

        const previousOrigin = new URL(current).origin;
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
  ALLOWED_TARGET_DOMAINS, isPermittedHost, isAllowedProxyUrl, fetchAllowed,
  readResponseText, readResponseJson, DEFAULT_BODY_MAX_BYTES,
};
