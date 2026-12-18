# Private media relay

The private Relay handles Uqload and Lulustream media delivery when Cloudflare egress or the provider CDN blocks direct playback. Deno Deploy is the previously configured host; a Vercel Serverless adapter is prepared as an isolated alternative below. Catalog and metadata requests remain on the Cloudflare Worker. The relay reuses the same embed parser and public-URL guard as the Worker.

## Routes and trust model

- `GET /relay/v1/resolve?u=<base64url-embed>` is server-to-server only and requires `Authorization: Bearer <STARDIMA_PROXY_SECRET>`. It currently resolves Uqload/strema only, returns a validated `https` HLS/MP4 URL, and rejects Uqload's `/taunt/promo/` media.
- `GET /relay/v1/embed?t=<ticket>` requires a short-lived HMAC ticket scoped to an allowlisted Uqload/strema or Lulustream embed URL. It resolves the embed and returns an HLS playlist or a signed MP4 redirect. HLS resources use `/relay/v1/media` tickets and follow safe public HTTPS CDN redirects.
- `GET|HEAD /relay/v1/media?t=<ticket>` requires an HMAC ticket scoped to one HTTPS media URL and its source Referer. It forwards `Range`, preserves `206`/`Content-Range`, and rewrites nested HLS resources to new scoped tickets.
- The public media routes do not accept a raw target URL. Invalid, expired, wrong-kind, or modified tickets are rejected before an upstream fetch. The shared secret is never put in a playlist or URL.
- The Cloudflare add-on's `/health` response exposes only a no-store boolean `privateRelayConfigured`; it does not prove the Relay service is reachable or that the two secrets match, and it never returns the configured URL or secret.
- Uqload always gets an explicit signed Relay stream when configured, regardless of a successful Cloudflare edge probe. The separate `/proxy/embed[.m3u8]?cf=1` row skips the Relay redirect and tests the Cloudflare proxy independently.
- Tickets expire after one hour. Redirects and every HLS media URI are checked; credentials, custom ports, non-HTTPS media, private/local IPs, and promo paths are rejected. Diagnostics log hostnames and error classes only, never complete URLs or tokens.

## Vercel Serverless preview (isolated; not yet deployed)

`api/relay/v1/[...path].js` adapts the same `src/lib/relay-handler.js` implementation to Vercel's Node.js Serverless Functions. `vercel.json` rewrites the public `/relay/v1/*` routes and `/health`; the adapter preserves signed-ticket URL paths, `Range` forwarding, partial-content responses, and streamed media bytes. This Vercel app hosts **only the private Relay**; the add-on itself remains on the Cloudflare Worker.

This repository now contains the Vercel adapter and deterministic tests, but **no Vercel project has been created or deployed**. Do not reuse `medical-qbank`, do not switch production off Deno, and do not change production Worker bindings as part of this code-only preparation. Vercel's Relay function is configured for a 60-second maximum duration; the selected Vercel plan must permit it.

When an isolated Stardima Relay project is available:

1. Use a separate Vercel project for this repository, rooted at the repository root, with Node.js 20 or newer. Select the working branch for a preview deployment; let Vercel build its `api/` functions from the checked-in source.
2. In that project's Vercel environment settings, set `STARDIMA_PROXY_SECRET` as a sensitive secret (at least 32 characters) and `STARDIMA_RELAY_URL` as the project's actual public HTTPS origin (scheme and host only). The Relay health route at `/health` reports only `{ "ok": true, "relayConfigured": <boolean> }`; it never returns the secret.
3. Configure the **isolated test Cloudflare Worker** with the exact same secret and with the same Vercel origin as `STARDIMA_RELAY_URL`. Set these values in the provider dashboards; never paste the secret into chat, source, or a command line. `privateRelayConfigured` on the Worker is only a configuration boolean, not a reachability test.
4. Run the existing live acceptance check against the isolated Worker and the Vercel origin: `RELAY_PLAYBACK_ONLY=1 ADDON_URL=<isolated-worker-origin> STARDIMA_RELAY_URL=<vercel-origin> npm run smoke:playback`. It must prove GT1/Uqload `/relay/v1/embed` plus a signed `/relay/v1/media` segment returns recognized media bytes, and that Lulustream returns a full VOD manifest with `#EXT-X-ENDLIST` plus recognized media bytes. This does not prove that Nuvio decodes or plays the episode.
5. Do not switch any production Relay origin or bindings until these live acceptance checks pass; failure to configure the Worker, a successful Vercel deployment, or a mocked test alone is not proof of playback.

## Required configuration

Use one high-entropy value of at least 32 characters for both services. Generate it outside the repository (for example, with a secure password manager or `openssl rand -hex 32`) and never commit it or paste it into chat.

1. For the production deployment workflow, add `DENO_DEPLOY_TOKEN` as a GitHub repository Actions secret (Settings → Secrets and variables → Actions). After this workflow is merged to `main`, open Actions → **Deploy Deno Relay & verify playback**, select `main`, and set `confirm_production` to `true`. It runs the test suite, deploys the combined entry point to the existing `krtoon-zaman` app, then runs the focused Uqload/Lulustream live checks and saves a report artifact plus a compact redacted job summary. Never paste the deploy token into chat, commit it, or print it in workflow logs. For a local deployment instead, use `DENO_DEPLOY_TOKEN=… sh deploy/deno/deploy.sh`; the script rebuilds `worker-addon.js`, assembles the private `relay-addon.js` and `src/main.js` in a fresh temporary directory outside the repository (so `.gitignore` cannot hide the files), and deploys the combined Deno app. Verify the project's actual public HTTPS origin in Deno Deploy; do not assume its hostname from the project slug.
2. In Deno Deploy, set secret `STARDIMA_PROXY_SECRET` to the shared value and set non-secret variable `STARDIMA_RELAY_URL` to the service's own public HTTPS origin (scheme and host only; no path, query or fragment).
3. On the Cloudflare add-on Worker, set secret `STARDIMA_PROXY_SECRET` to exactly the same value and set the same non-secret `STARDIMA_RELAY_URL` origin.
4. Configure the isolated test Worker separately before live validation. Do not put the secret in `wrangler.toml`, source code, workflow logs, request URLs, or reports.
5. Test the private Uqload resolve route from the Worker, then verify `/relay/v1/embed` plus its first `/relay/v1/media` segment for Uqload and Lulustream. Each provider also retains a `cf=1` Cloudflare-only fallback, which does not redirect back to the Relay. An absent/short secret disables Relay use; the private Relay endpoints return 503 until configured.

The deployment token and service secret are not required to run the local deterministic test suite. This repository change does **not** prove the Deno service is configured or that the Vercel adapter has been deployed; either host still needs a live Worker↔Relay connection and real playback check.

## Local checks

```sh
npm run build
node src/build-relay.js deno-upload/relay-addon.js
node --check deno-upload/relay-addon.js
npm run check
npm test
```

`tools/unit-test.js` and `tools/playback-integration-test.js` mock the Worker↔Relay contract, Uqload/Lulustream HMAC tickets, safe CDN redirects, an HLS manifest, and segment bytes. `tools/vercel-relay-test.js` checks Vercel path normalization, configuration redaction, and streamed Range responses. These tests do not establish that a provider currently permits live playback or that Nuvio can decode it.
