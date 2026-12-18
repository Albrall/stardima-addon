// Adapt the shared Web-API Relay handler to Vercel's Node.js Serverless Functions.
// The public URLs remain /relay/v1/*; Vercel rewrites them to /api/relay/v1/*.
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';

const require = createRequire(import.meta.url);
const { handleRelayRequest } = require('../../src/lib/relay-handler.js');
const { isSafePublicHttpsUrl } = require('../../src/lib/safe-fetch.js');

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Range, Content-Type',
  'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Length, Content-Range, Content-Type',
};
const FORWARDED_HEADERS = ['authorization', 'range', 'accept'];
const OMIT_RESPONSE_HEADERS = new Set(['content-encoding', 'content-length']);

function relayConfig(env = process.env) {
  const secret = String((env && env.STARDIMA_PROXY_SECRET) || '');
  const configuredUrl = String((env && env.STARDIMA_RELAY_URL) || '');
  if (secret.length < 32 || !configuredUrl || configuredUrl.trim() !== configuredUrl) return null;
  try {
    const parsed = new URL(configuredUrl);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port
        || parsed.pathname !== '/' || parsed.search || parsed.hash
        || !isSafePublicHttpsUrl(parsed.origin)) return null;
    return { secret, origin: parsed.origin };
  } catch (error) { return null; }
}

function textResponse(body, status) {
  return new Response(body, { status, headers: {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...CORS_HEADERS,
  } });
}

function internalRelayRequest(req, config) {
  const method = String((req && req.method) || 'GET').toUpperCase();
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) return { error: textResponse('method not allowed', 405) };

  let incoming;
  try { incoming = new URL(String((req && req.url) || '/'), config.origin); }
  catch (error) { return { error: textResponse('not found', 404) }; }

  // Rewrites can leave either the public path or Vercel's internal /api path in
  // IncomingMessage.url. Normalize both to the canonical path signed into tickets.
  let pathname = incoming.pathname;
  if (pathname === '/api/relay/v1') pathname = '/relay/v1';
  else if (pathname.startsWith('/api/relay/v1/')) pathname = pathname.slice('/api'.length);
  if (pathname !== '/relay/v1' && !pathname.startsWith('/relay/v1/')) {
    return { error: textResponse('not found', 404) };
  }

  const target = new URL(pathname + incoming.search, config.origin);
  const headers = new Headers();
  for (const name of FORWARDED_HEADERS) {
    const value = req && req.headers && req.headers[name];
    if (typeof value === 'string' && value) headers.set(name, value);
    else if (Array.isArray(value) && value.length) headers.set(name, value.join(', '));
  }
  try {
    return { request: new Request(target.href, { method, headers }) };
  } catch (error) { return { error: textResponse('bad request', 400) }; }
}

function safeErrorName(error) {
  const name = error && typeof error.name === 'string' ? error.name : 'Error';
  return /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(name) ? name : 'Error';
}

function waitForResponse(res, start) {
  if (!res || typeof res.once !== 'function') {
    start();
    return Promise.resolve();
  }
  return new Promise(resolve => {
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      res.removeListener?.('finish', done);
      res.removeListener?.('close', done);
      res.removeListener?.('error', done);
      resolve();
    };
    res.once('finish', done);
    res.once('close', done);
    res.once('error', done);
    try { start(); } catch (error) { done(); }
  });
}

async function writeResponse(res, response, method = 'GET') {
  res.statusCode = response.status;
  for (const [name, value] of response.headers) {
    if (OMIT_RESPONSE_HEADERS.has(name.toLowerCase())) continue;
    try { res.setHeader(name, value); } catch (error) { /* Skip an invalid upstream header. */ }
  }

  if (method === 'HEAD') {
    await response.body?.cancel().catch(() => {});
    return waitForResponse(res, () => res.end());
  }
  if (!response.body) return waitForResponse(res, () => res.end());

  const body = Readable.fromWeb(response.body);
  body.once('error', error => {
    console.error('[vercel relay] response stream failed', { error: safeErrorName(error) });
    if (!res.headersSent) {
      res.statusCode = 502;
      res.end('relay stream failed');
    } else if (typeof res.destroy === 'function') res.destroy(error);
  });
  return waitForResponse(res, () => body.pipe(res));
}

export async function handleVercelRelay(req, res, env = process.env, relay = handleRelayRequest) {
  const config = relayConfig(env);
  const method = String((req && req.method) || 'GET').toUpperCase();
  if (!config) return writeResponse(res, textResponse('relay not configured', 503), method);

  const prepared = internalRelayRequest(req, config);
  if (prepared.error) return writeResponse(res, prepared.error, method);
  try {
    const response = await relay(prepared.request, config.secret, config.origin);
    return writeResponse(res, response, method);
  } catch (error) {
    console.error('[vercel relay] request failed', { error: safeErrorName(error) });
    return writeResponse(res, textResponse('request failed', 500), method);
  }
}

export async function handleRelayHealth(req, res, env = process.env) {
  const method = String((req && req.method) || 'GET').toUpperCase();
  let response;
  if (method === 'OPTIONS') {
    response = new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store', ...CORS_HEADERS } });
  } else if (!['GET', 'HEAD'].includes(method)) {
    response = textResponse('method not allowed', 405);
  } else {
    response = new Response(JSON.stringify({ ok: true, relayConfigured: !!relayConfig(env) }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...CORS_HEADERS,
      },
    });
  }
  return writeResponse(res, response, method);
}
