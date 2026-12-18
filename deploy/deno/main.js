// كرتون زمان — same addon plus a private Uqload resolver/media relay.
// Catalog and normal metadata remain on Cloudflare. Relay tickets are scoped and
// short-lived; the shared secret is only read from the Deno Deploy environment.
import worker from '../worker-addon.js';
import relay from '../relay-addon.js';

const PORT = Number(Deno.env.get('PORT') || 8000);

Deno.serve({ port: PORT, onListen: ({ port }) => {
  console.log(`كرتون زمان relay on http://0.0.0.0:${port}`);
  console.log('Private routes: /relay/v1/resolve, /relay/v1/embed, /relay/v1/media');
} }, async (req) => {
  try {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/relay/v1/')) {
      const secret = Deno.env.get('STARDIMA_PROXY_SECRET') || '';
      const relayOrigin = Deno.env.get('STARDIMA_RELAY_URL') || '';
      if (!relayOrigin) return new Response('relay not configured', { status: 503, headers: { 'access-control-allow-origin': '*' } });
      return await relay(req, secret, relayOrigin);
    }
    const res = await worker.fetch(req);
    const headers = new Headers(res.headers);
    headers.set('access-control-allow-origin', '*');
    headers.set('cache-control', 'no-store');
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  } catch (e) {
    console.error('[deno] request failed', { error: e && e.name ? String(e.name).slice(0, 32) : 'Error' });
    return new Response('request failed', { status: 500, headers: { 'access-control-allow-origin': '*' } });
  }
});
