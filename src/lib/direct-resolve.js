'use strict';
// Direct-row resolution for Uqload embeds.
//
// Uqload throttles datacenter egress by embed-fetch volume, so resolving
// synchronously inside every stream request both slowed the response and
// deepened the block (direct row fell to 1/18 in a broad live sample).
// Instead: the stream response waits at most FRONT_BUDGET for a direct URL,
// the resolution itself continues in the background (ctx.waitUntil), and a
// success is cached for 10 minutes (memory + Cache API via the injected
// store) so the next request for the same episode leads with the direct row.
// Failures cool down per embed, escalating 90s -> 105s -> 120s, so a blocked
// egress is not hammered. Concurrent requests share one flight.

const FRONT_BUDGET_MS = 1200;
const DIRECT_TTL_MS = 10 * 60 * 1000;
const COOLDOWN_BASE_MS = 90 * 1000;
const COOLDOWN_STEP_MS = 15 * 1000;
const COOLDOWN_MAX_MS = 120 * 1000;

function validDirect(direct) {
  return !!(direct && direct.url && ['hls', 'mp4'].includes(direct.type)
    && !/\/taunt\/promo\//i.test(direct.url));
}

function createDirectResolver(opts = {}) {
  const resolveViaRelay = opts.resolveViaRelay || (async () => null);
  const resolveHost = opts.resolveHost || (async () => null);
  const store = opts.store || null; // { get(key), put(key, direct, ttlMs) } async, best-effort
  const now = opts.now || Date.now;
  const frontBudgetMs = opts.frontBudgetMs ?? FRONT_BUDGET_MS;
  const ttlMs = opts.ttlMs ?? DIRECT_TTL_MS;
  const relayTimeoutMs = opts.relayTimeoutMs ?? 8000;
  const hostTimeoutMs = opts.hostTimeoutMs ?? 6000;

  const mem = new Map(); // key -> { t, v }
  const flights = new Map(); // key -> Promise<direct|null> (single-flight)
  const cooldown = new Map(); // key -> { until, fails }

  const withTimeout = (promise, ms) => Promise.race([
    Promise.resolve(promise).catch(() => null),
    new Promise((resolve) => setTimeout(() => resolve(null), ms)),
  ]);

  async function resolveBackground(embedUrl, env) {
    const key = String(embedUrl || '');
    if (!key) return null;
    const hit = mem.get(key);
    if (hit && now() - hit.t < ttlMs) return hit.v;
    if (store) {
      try {
        const cached = await store.get(key);
        if (validDirect(cached)) {
          mem.set(key, { t: now(), v: cached });
          return cached;
        }
      } catch (e) { /* cache is best-effort */ }
    }
    const cool = cooldown.get(key);
    if (cool && now() < cool.until) return null;
    // Sequential, Relay egress first, Worker egress only on failure. Racing
    // both doubles embed fetches and deepens Uqload's throttling.
    let direct = await withTimeout(
      Promise.resolve().then(() => resolveViaRelay(embedUrl, env)), relayTimeoutMs);
    if (!validDirect(direct)) {
      direct = await withTimeout(
        Promise.resolve().then(() => resolveHost(embedUrl)), hostTimeoutMs);
    }
    if (validDirect(direct)) {
      cooldown.delete(key);
      mem.set(key, { t: now(), v: direct });
      if (mem.size > 500) mem.delete(mem.keys().next().value);
      if (store) {
        try { await store.put(key, direct, ttlMs); } catch (e) { /* best-effort */ }
      }
      return direct;
    }
    const fails = (cool ? cool.fails : 0) + 1;
    const wait = Math.min(COOLDOWN_MAX_MS, COOLDOWN_BASE_MS + (fails - 1) * COOLDOWN_STEP_MS);
    cooldown.set(key, { until: now() + wait, fails });
    if (cooldown.size > 500) cooldown.delete(cooldown.keys().next().value);
    return null;
  }

  function flight(embedUrl, env) {
    const key = String(embedUrl || '');
    let job = flights.get(key);
    if (!job) {
      job = resolveBackground(embedUrl, env)
        .catch(() => null)
        .finally(() => flights.delete(key));
      flights.set(key, job);
    }
    return job;
  }

  // Wait at most the front budget; the flight keeps running in the
  // background under ctx.waitUntil and fills the cache for next time.
  async function resolveFront(embedUrl, env, ctx) {
    const job = flight(embedUrl, env);
    try { if (ctx && ctx.waitUntil) ctx.waitUntil(job); } catch (e) { /* no ctx */ }
    return withTimeout(job, frontBudgetMs);
  }

  return { resolveFront, resolveBackground: flight, _mem: mem, _cooldown: cooldown, _flights: flights };
}

module.exports = {
  createDirectResolver, validDirect,
  FRONT_BUDGET_MS, DIRECT_TTL_MS, COOLDOWN_BASE_MS, COOLDOWN_MAX_MS,
};
