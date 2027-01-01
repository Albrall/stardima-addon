// Full stream-resolution chain:
//   Stardima episode -> watch_url (hyperwatching embed)
//   -> hyperwatching data-page: video.hashid + servers[{id,name}]
//   -> GET hyperwatching /embed/{hashid}/server/{link_id}/url  => host embed url
//   -> fetch host embed, unpack Dean Edwards packer => m3u8 / mp4
// Returns a list of playable streams (one per working server).

const stardima = require('./stardima');
const { probeMedia } = require('./media-probe');
const { withTimeout, mapLimit } = require('./async-tools');
const { fetchAllowed, isAllowedProxyUrl, isSafePublicHttpsUrl, readResponseText, readResponseJson } = require('./safe-fetch');
const { resolveHost, unwrapEmbed, UA, mediaRequestHeaders } = require('./hosts');

function decodeEntities(s) {
  return (s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/\\\//g, '/').trim();
}

// Parse the Inertia data-page JSON out of an HTML page.
function extractInertiaProps(html) {
  const m = html.match(/data-page="([^"]*)"/) || html.match(/data-page='([^']*)'/);
  if (!m) return null;
  try {
    const decoded = m[1]
      .replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&#039;/g, "'")
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>');
    return JSON.parse(decoded);
  } catch (e) {
    return null;
  }
}

// Given a hyperwatching watch URL, return { servers: [{name, host embed url}], pending }.
// A server the source is still "processing" has no link at all — every id 404s — so it
// is reported as pending instead of costing a request that can only fail.
async function getHyperwatchingServers(watchUrl) {
  if (!isAllowedProxyUrl(watchUrl)) return { servers: [], pending: 0 };
  let html, baseUrl;
  try {
    const fetched = await fetchAllowed(watchUrl, {
      headers: { 'User-Agent': UA, 'Referer': stardima.BASE + '/', 'Accept-Language': 'en-US,en;q=0.9' },
    }, 6000);
    if (fetched.forbidden || fetched.tooManyRedirects || !fetched.response.ok) return { servers: [], pending: 0 };
    html = await readResponseText(fetched.response, { maxBytes: 2 * 1024 * 1024, deadline: fetched.deadline });
    baseUrl = fetched.url;
  } catch (e) { return { servers: [], pending: 0 }; }
  const props = extractInertiaProps(html);
  const video = props && props.props && props.props.video;
  if (!video || !video.hashid || !Array.isArray(video.servers)) return { servers: [], pending: 0 };
  const hashid = String(video.hashid);
  const base = new URL(baseUrl).origin; // https://v2.hyperwatching.com
  let pending = 0;
  const completed = video.servers.filter((s) => {
    if (s.status && s.status !== 'completed') { pending++; return false; }
    return true;
  });
  // Bounded concurrency, stable order: one slow host no longer blocks each next host.
  const results = await mapLimit(completed.slice(0, 12), 4, async (s) => {
    try {
      const apiUrl = `${base}/embed/${encodeURIComponent(hashid)}/server/${encodeURIComponent(String(s.id))}/url`;
      const fetched = await fetchAllowed(apiUrl, {
        headers: { 'User-Agent': UA, 'Accept': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'Referer': baseUrl },
      }, 4000);
      if (fetched.forbidden || fetched.tooManyRedirects || !fetched.response.ok) return null;
      const data = await readResponseJson(fetched.response, { maxBytes: 256 * 1024, deadline: fetched.deadline });
      const embedUrl = data && data.watch_url ? decodeEntities(data.watch_url) : '';
      return isAllowedProxyUrl(embedUrl)
        ? { name: s.name || ('server ' + s.server_id), embedUrl, is_vip: !!s.is_vip }
        : null;
    } catch (e) { return null; }
  });
  const servers = results.filter(Boolean);
  return { servers, pending };
}

// Resolve all playable streams for a Stardima episode id (eager: resolves m3u8 now).
// Kept for testing/direct use. The server uses getServers() + lazy proxy instead,
// because the upstream m3u8 token must be fetched fresh at playback time.
async function resolveEpisode(episodeId) {
  const link = await stardima.getEpisodeLink(episodeId);
  if (!link.can_watch) {
    return { blocked: true, reason: link.reason, streams: [] };
  }
  if (!link.watch_url) return { blocked: false, streams: [] };

  const { servers } = await getHyperwatchingServers(link.watch_url);
  const streams = [];
  for (const srv of servers) {
    try {
      const r = await resolveHost(srv.embedUrl);
      if (r && r.url) {
        streams.push({ name: srv.name, url: r.url, type: r.type, referer: r.referer });
      }
    } catch (e) { /* keep trying other servers */ }
  }
  return { blocked: false, streams, title: link.title, series: link.series };
}

// Lazy variant: return the server list (name + host embed url) WITHOUT resolving
// the m3u8. The addon hands each embed url to the proxy, which resolves the
// stream fresh at playback time (the upstream token is short-lived).
async function getServers(episodeId) {
  const link = await stardima.getEpisodeLink(episodeId);
  if (!link.can_watch) return { blocked: true, reason: link.reason, servers: [] };
  if (!link.watch_url) return { blocked: false, servers: [] };
  const { servers, pending } = await getHyperwatchingServers(link.watch_url);
  return { blocked: false, servers, pending, watch_url: link.watch_url, title: link.title, series: link.series };
}


// ---- MOVIE servers: /play/<slug> embeds the hyperwatching iframe directly ----
async function getMovieServers(slug) {
  const html = await stardima.getHtml('/play/' + slug, stardima.BASE + '/movie/' + slug);
  const m = html.match(/https?:\/\/v\d+\.hyperwatching\.com\/watch\/[A-Za-z0-9_-]+/i)
    || html.match(/<iframe[^>]+src="(https?:\/\/[^"]+\/watch\/[A-Za-z0-9_-]+)"/i);
  const watchUrl = m ? (m[1] || m[0]) : null;
  if (!watchUrl) return { blocked: false, servers: [], watch_url: null };
  const { servers, pending } = await getHyperwatchingServers(watchUrl);
  return { blocked: false, servers, pending, watch_url: watchUrl };
}

// No provider gets a static win from the old October edge sample. Until the new
// post-Relay live report is available, preserve Stardima's own source order; live
// per-episode media verification below promotes hosts that actually return bytes.
const HOST_PRIORITY = [];
function hostRank(srv) {
  const s = (srv && ((srv.name || '') + ' ' + (srv.embedUrl || ''))) || '';
  for (const [re, r] of HOST_PRIORITY) if (re.test(s)) return r;
  return 0;
}
// Per-episode health memory. Static host priority is only an initial preference;
// verification never leaks success or signed media URLs between episodes.
const _health = new Map(); // episode embed URL -> { ok, t, resolved }
function freshHealth(srv) {
  const key = hostKeyOf(srv), h = _health.get(key);
  if (h && Date.now() - h.t <= (h.ok ? HEALTH_OK_TTL : HEALTH_FAIL_TTL)) return h;
  _health.delete(key);
  return null;
}
const HEALTH_OK_TTL = 5 * 60 * 1000;
const HEALTH_FAIL_TTL = 2 * 60 * 1000; // short: these hosts come and go by the minute

function hostKeyOf(srv) {
  // A successful episode must never validate a different file on the same host.
  try { return new URL(unwrapEmbed(srv.embedUrl)).href; } catch (e) { return ''; }
}
function healthPenalty(srv) {
  const h = freshHealth(srv);
  if (!h) return 0;
  if (Date.now() - h.t > (h.ok ? HEALTH_OK_TTL : HEALTH_FAIL_TTL)) return 0;
  return h.ok ? -0.5 : 20; // known-good floats up, known-dead sinks (no exceptions)
}
// An episode counts as healthy only when the whole chain answers: embed -> resolved
// file -> recognized media bytes (including an HLS segment). Resolving alone is not enough — several hosts hand out
// a link and then refuse it (403) the moment the player actually opens it.
async function verifyServer(srv, ms = 9000) {
  // Hosts refuse in bursts: Mixdrop answers seven requests out of ten, so one unlucky
  // probe must not hide a working server for the next two minutes. Try twice.
  // Uqload is the exception: it throttles datacenter egress by embed-fetch volume,
  // and the router reuses this probe's resolved URL as the direct row, so a second
  // probe fetch only deepens the block. One attempt; Relay is the second egress.
  const isUqload = /uqload|strema\.top/i.test((srv.name || '') + ' ' + (srv.embedUrl || ''));
  for (let attempt = 0; attempt < (isUqload ? 1 : 2); attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 600));
    let r = null;
    try { r = await resolveHost(srv.embedUrl); } catch (e) { r = null; }
    if (!r || !r.url || !isSafePublicHttpsUrl(r.url)) continue;
    // Uqload can resolve to a short taunt/promo HLS asset rather than the upload.
    // Never treat that teaser as the requested episode.
    if (/uqload|strema\.top/i.test((srv.name || '') + ' ' + (srv.embedUrl || ''))
        && /\/taunt\/promo\//i.test(r.url)) return false;
    try {
      const headers = mediaRequestHeaders(r.referer, { 'User-Agent': UA, Accept: '*/*' });
      if (await probeMedia(r.url, { headers, timeout: ms })) return r;
    } catch (e) { /* try once more */ }
  }
  return false;
}
const _pendingProbes = new Map();
function probeServers(servers, slots) {
  const jobs = [];
  for (const srv of servers.slice(0, slots || 3)) {
    const key = hostKeyOf(srv);
    if (!key || !/^https?:/i.test(srv.embedUrl || '')) continue;
    if (freshHealth(srv)) continue;
    let job = _pendingProbes.get(key);
    if (!job) {
      if (_pendingProbes.size >= 100) continue;
      // Do not keep pending entries forever if a host resolver stalls.
      job = withTimeout(verifyServer(srv), 20000, false).catch(() => false).then((resolved) => {
        if (_health.size >= 500 && !_health.has(key)) _health.delete(_health.keys().next().value);
        _health.set(key, { ok: !!resolved, t: Date.now(), resolved: resolved || null });
        return !!resolved;
      }).finally(() => _pendingProbes.delete(key));
      _pendingProbes.set(key, job);
    }
    jobs.push(job);
  }
  return jobs;
}
async function orderServers(servers, opts = {}) {
  const list = (servers || []).slice();
  if (opts.probe === false) return list.sort((a, b) => hostRank(a) - hostRank(b));
  const ranked = list
    .map((s, i) => ({ s, i, rank: hostRank(s) + healthPenalty(s) }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i);
  const out = ranked.map((x) => x.s);
  const jobs = probeServers(out, opts.maxProbe || 4);
  if (opts.waitUntil) { try { opts.waitUntil(Promise.all(jobs)); } catch (e) { /* no ctx */ } }
  if (opts.verifyBudget && jobs.length && !out.some(s => serverHealth(s) === 'ok')) {
    // Return as soon as one source is verified, not after the slowest probe.
    const firstWorking = new Promise(resolve => {
      let remaining = jobs.length;
      for (const job of jobs) job.then(ok => { if (ok || --remaining === 0) resolve(); });
    });
    // When Uqload is in the list, wait for its probe to settle (bounded): the
    // router reuses the probe's resolved URL as the direct row, so returning
    // early would trigger a second embed fetch from another egress and deepen
    // Uqload's throttling of both. A fast failure still returns immediately.
    const hasUqload = out.some(s => /uqload|strema\.top/i.test((s.name || '') + ' ' + (s.embedUrl || '')));
    await withTimeout(firstWorking, hasUqload ? Math.max(opts.verifyBudget, 6000) : opts.verifyBudget, undefined);
  }
  const rank = srv => serverHealth(srv) === 'ok' ? 0 : serverHealth(srv) === 'bad' ? 2 : 1;
  return out.map((s, i) => ({ s, i, r: rank(s) }))
    .sort((a, b) => a.r - b.r || a.i - b.i).map(x => x.s);
}

function serverHealth(srv) {
  const h = freshHealth(srv);
  if (!h) return 'unknown';
  if (!h.ok) return 'bad';
  return 'ok';
}
function serverResolved(srv) {
  const h = freshHealth(srv);
  return h && h.ok && h.resolved && h.resolved.url ? h.resolved : null;
}

module.exports = { resolveEpisode, getServers, getMovieServers, orderServers, hostRank, getHyperwatchingServers, extractInertiaProps, serverHealth, serverResolved };
