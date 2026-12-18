import test from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { createRequire } from 'node:module';
import { handleRelayHealth, handleVercelRelay } from '../deploy/vercel/relay-adapter.js';

const require = createRequire(import.meta.url);
const relayHandler = require('../src/lib/relay-handler.js');
const secret = 'vercel-relay-adapter-test-secret-over-32-bytes';
const origin = 'https://stardima-relay.vercel.app';
const env = { STARDIMA_PROXY_SECRET: secret, STARDIMA_RELAY_URL: origin };

class MockResponse extends Writable {
  constructor() {
    super();
    this.statusCode = 200;
    this.headers = new Map();
    this.chunks = [];
    this.headersSent = false;
  }
  setHeader(name, value) { this.headers.set(String(name).toLowerCase(), String(value)); return this; }
  getHeader(name) { return this.headers.get(String(name).toLowerCase()); }
  _write(chunk, encoding, callback) {
    this.headersSent = true;
    this.chunks.push(Buffer.from(chunk));
    callback();
  }
  get bytes() { return Buffer.concat(this.chunks); }
  get body() { return this.bytes.toString('utf8'); }
}

async function invoke(handler, req, settings, ...extra) {
  const res = new MockResponse();
  await handler(req, res, settings, ...extra);
  return res;
}

test('Vercel Relay health reports only a boolean configuration status', async () => {
  const configured = await invoke(handleRelayHealth, { method: 'GET', url: '/health' }, env);
  assert.equal(configured.statusCode, 200);
  assert.equal(configured.getHeader('cache-control'), 'no-store');
  assert.equal(configured.getHeader('access-control-allow-origin'), '*');
  assert.deepEqual(JSON.parse(configured.body), { ok: true, relayConfigured: true });
  assert.ok(!configured.body.includes(secret));

  const missing = await invoke(handleRelayHealth, { method: 'GET', url: '/health' }, {
    STARDIMA_RELAY_URL: origin,
  });
  assert.deepEqual(JSON.parse(missing.body), { ok: true, relayConfigured: false });

  const invalidOrigin = await invoke(handleRelayHealth, { method: 'GET', url: '/health' }, {
    STARDIMA_PROXY_SECRET: secret,
    STARDIMA_RELAY_URL: origin + '/prefix',
  });
  assert.deepEqual(JSON.parse(invalidOrigin.body), { ok: true, relayConfigured: false });
});

test('Vercel rewrite path is normalized to the canonical Relay URL and streams Range bytes', async () => {
  let calls = 0;
  const response = await invoke(handleVercelRelay, {
    method: 'GET',
    url: '/api/relay/v1/media?t=signed%2Fticket',
    headers: {
      authorization: 'Bearer ' + secret,
      range: 'bytes=10-11',
      host: 'untrusted.invalid',
    },
  }, env, async (request, passedSecret, passedOrigin) => {
    calls++;
    assert.equal(request.url, origin + '/relay/v1/media?t=signed%2Fticket');
    assert.equal(request.method, 'GET');
    assert.equal(request.headers.get('authorization'), 'Bearer ' + secret);
    assert.equal(request.headers.get('range'), 'bytes=10-11');
    assert.equal(request.headers.get('host'), null, 'Untrusted Host is not copied into the canonical Relay request');
    assert.equal(passedSecret, secret);
    assert.equal(passedOrigin, origin);
    return new Response(new Uint8Array([0x47, 0x01]), { status: 206, headers: {
      'Content-Type': 'video/mp2t',
      'Content-Range': 'bytes 10-11/100',
      'Accept-Ranges': 'bytes',
      'Content-Length': '2',
    } });
  });

  assert.equal(calls, 1);
  assert.equal(response.statusCode, 206);
  assert.equal(response.getHeader('content-range'), 'bytes 10-11/100');
  assert.equal(response.getHeader('accept-ranges'), 'bytes');
  assert.equal(response.getHeader('content-length'), undefined, 'Avoid a potentially stale length after Web Fetch decompression');
  assert.deepEqual(Array.from(response.bytes), [0x47, 0x01]);
});

test('Vercel Relay rejects missing configuration, non-Relay paths, and unsupported methods', async () => {
  let relayCalls = 0;
  const fakeRelay = async () => { relayCalls++; return new Response('unexpected'); };

  const noConfig = await invoke(handleVercelRelay, {
    method: 'GET', url: '/api/relay/v1/resolve?u=fixture', headers: {},
  }, {}, fakeRelay);
  assert.equal(noConfig.statusCode, 503);
  assert.ok(!noConfig.body.includes(secret));

  const wrongPath = await invoke(handleVercelRelay, {
    method: 'GET', url: '/api/not-relay', headers: {},
  }, env, fakeRelay);
  assert.equal(wrongPath.statusCode, 404);

  const unsupported = await invoke(handleVercelRelay, {
    method: 'POST', url: '/api/relay/v1/resolve', headers: {},
  }, env, fakeRelay);
  assert.equal(unsupported.statusCode, 405);
  assert.equal(relayCalls, 0);
});

test('Vercel API adapter runs the real authenticated Uqload and signed HLS Relay routes', async () => {
  const originalFetch = globalThis.fetch;
  const embed = 'https://uqload.vc/embed-22hj3yn68pjn.html';
  const master = 'https://edge.asset-example.net/hls/master.m3u8?signature=fixture';
  const segment = 'https://segments.asset-example.org/hls/segment-01.ts?signature=fixture';
  const upstream = [];
  globalThis.fetch = async (input, options = {}) => {
    const url = String(input);
    upstream.push({ url, headers: options.headers, redirect: options.redirect });
    if (url === embed) return new Response(`<script>file="${master}"</script>`);
    if (url === master) return new Response(`#EXTM3U\n#EXTINF:6,\n${segment}\n#EXT-X-ENDLIST\n`, {
      headers: { 'content-type': 'application/vnd.apple.mpegurl' },
    });
    if (url === segment) return new Response(new Uint8Array([0x47, 0x21, 0x22, 0x23]), { status: 206, headers: {
      'content-type': 'video/mp2t', 'content-range': 'bytes 0-3/100', 'accept-ranges': 'bytes',
    } });
    throw new Error('unexpected Vercel Relay upstream ' + new URL(url).hostname);
  };

  try {
    const encodedEmbed = Buffer.from(embed).toString('base64url');
    const resolved = await invoke(handleVercelRelay, {
      method: 'GET',
      url: `/api/relay/v1/resolve?u=${encodedEmbed}`,
      headers: { authorization: 'Bearer ' + secret },
    }, env);
    assert.equal(resolved.statusCode, 200, resolved.body);
    assert.equal(JSON.parse(resolved.body).url, master);

    const ticket = await relayHandler.issueTicket({ kind: 'relay-embed', embed }, secret);
    const playlistResponse = await invoke(handleVercelRelay, {
      method: 'GET',
      url: `/api/relay/v1/embed?t=${encodeURIComponent(ticket)}`,
      headers: {},
    }, env);
    assert.equal(playlistResponse.statusCode, 200, playlistResponse.body);
    assert.match(playlistResponse.getHeader('content-type'), /mpegurl/i);
    assert.match(playlistResponse.body, /#EXT-X-ENDLIST/);
    const mediaUrl = playlistResponse.body.split(/\r?\n/)
      .find(line => line.startsWith(`${origin}/relay/v1/media?t=`));
    assert.ok(mediaUrl, 'Vercel playlist references a canonical, signed Relay media URL');

    const mediaRoute = new URL(mediaUrl);
    const mediaResponse = await invoke(handleVercelRelay, {
      method: 'GET',
      url: `/api${mediaRoute.pathname}${mediaRoute.search}`,
      headers: { range: 'bytes=0-3' },
    }, env);
    assert.equal(mediaResponse.statusCode, 206);
    assert.equal(mediaResponse.getHeader('content-range'), 'bytes 0-3/100');
    assert.deepEqual(Array.from(mediaResponse.bytes), [0x47, 0x21, 0x22, 0x23]);
    assert.ok(upstream.every(row => row.redirect === 'manual'));
    assert.equal(upstream.find(row => row.url === segment).headers.get('range'), 'bytes=0-3');
    assert.ok(!mediaUrl.includes(secret));
  } finally { globalThis.fetch = originalFetch; }
});
