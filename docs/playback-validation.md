# Playback reliability validation — in progress

Date: 2026-11-28. This is sampled technical validation, not certification of the whole library or TV playback.

## Deterministic checks

`npm test` runs 66 unit/integration tests, including:

- media signatures vs HTML/error pages; HLS playlist-to-segment traversal;
- Lulustream redirect handling and canonical Referer/Origin on probe, playlist and segment requests;
- Lulustream's HLS proxy URL ordering and MIME-recognizable `.m3u8` route;
- rejection of the known Uqload promotional HLS path;
- per-episode health isolation and expiration of resolved URLs;
- first-success response budgets and shared concurrent probes;
- bounded parallel server discovery and upload-pending handling;
- parallel edition lookup, shared raw metadata and discovery across viewers;
- unmodified season/episode coordinates and separate presentation aliases;
- Stardima direct rows precede their cloud/Relay alternatives; Dima is appended as a backup only for an audit-eligible exact-title mapping with explicit positive-integer part/season and episode coordinates. A missing season is not defaulted to part 1, excluded/missing mappings are not promoted, and outage/login/pending scenarios stay honest;
- shared direct/cloud source groups and per-episode filenames;
- forwarding Range and retaining 206/Content-Range;
- empty metadata retry instead of poisoning the detail cache;
- rejection of a permitted wrapper with a forbidden inner URL;
- acceptance of the exact iimag wrapper, normalization to the Lulustream `luplaylu.com` player alias, canonical headers, and HLS segment rewriting through the addon proxy;
- dynamic HTTPS media-CDN extraction from an allowed embed, blocked credentials/ports/private IPs, revalidation across public redirects, and HMAC-scoped `/proxy` URLs for unlisted CDNs;
- authenticated Relay `/resolve`, signed Relay embed/media tickets, HLS segment rewriting, Range forwarding, and Worker↔Relay ticket compatibility under mocked upstream responses;
- boolean-only Worker-side Relay configuration diagnostics with no secret exposure; explicit Uqload Relay rows even when edge health is `ok`; and a `cf=1` Cloudflare-only fallback that does not redirect back to Relay;
- direct stream rows carrying both `Referer` and `Origin` in `behaviorHints.proxyHeaders.request`, with direct rows ordered before cloud alternatives and Dima appended as an eligible backup.

Latest local validation on 2026-11-28: `npm test` passed **66/66**; `npm run build`, `npm run check`, smoke/test syntax checks, Deno upload-tree preparation and bundle checks, and `npm run audit:dima` passed. The offline audit found 118 source series, 6,845 episode entries, 116 mappings (75 eligible, 41 excluded), and `indexIssues: 0`. These checks use local fixtures/snapshots; they are not live source/Nuvio validation.

## Target episode: «أسرار ليلى», season 1 episode 1 (Stardima ID 2268)

- The current Stardima page for ID `2268` identifies it as episode 1 of season 1 under `اسرار ليلى`; its episode list labels the source row `www.stardima.com Akubi Girl 01` ([episode page](https://www.stardima.com/tvshow/video-78/play/2268)). The test Worker metadata independently reports series `اسرار ليلى`, season 1, episode 1. Thus `Akubi Girl 01` is the provider/source label, not evidence that the target episode ID is mismatched.
- Hyperwatching lists Uqload and Lulustream among the stream and download sources. The Lulustream file page identifies `www.stardima.com Akubi Girl 01`, duration `22:39`, size `79.8 MB`.
- The addon previously sent only `Referer` to the Lulustream CDN during verification and proxy playback. A current ResolveURL report for the same `*.tnmr.org` service uses canonical `Referer: https://lulustream.com/` and `Origin: https://lulustream.com`; its maintainer reports playback with Inputstream Adaptive ([issue #1583](https://github.com/Gujal00/ResolveURL/issues/1583)). The addon canonicalizes the `luplaylu.com` redirect and emits both headers on direct HLS rows and upstream playlist/segment requests. The direct row now precedes its in-app cloud fallback. Deterministic tests prove what the add-on sends; they do **not** show whether Nuvio applies `proxyHeaders.request` to every segment request.
- The Uqload embed is still discovered and was inspected live; the local resolver rejects the tested `/taunt/promo/` HLS asset rather than passing its short promo as the episode. No Premium purchase is assumed.
- Deterministic tests prove that the exact Lulustream embed ID is normalized to the player alias, yields an HLS response through the addon route, rewrites the segment to an in-app `url`, and forwards canonical headers. This is a mocked upstream exchange, **not** a live extraction of this episode's signed playlist and **not** an actual Nuvio-device playback test.
- `tools/playback-smoke.js` checks this episode's metadata and media, and separately checks GT1 loop `stardima:6b1d761cd81c5:107729` through the private Relay: it selects Uqload's `/relay/v1/embed` row, requires HTTP 200 and an HLS body, follows signed `/relay/v1/media` playlist URIs, and requires the first segment to return bytes. `RELAY_PLAYBACK_ONLY=1` runs only these Relay/Lulustream acceptance checks. Lulustream acceptance additionally requires a full 20–25 minute VOD manifest ending in `#EXT-X-ENDLIST` and a first media segment with recognized MPEG-TS or ISO-BMFF bytes (including AES-128 key/decryption where applicable). It cannot decode the full episode or prove the audio/dub identity, and it does not run the Nuvio TV client.

## Previous live blocker (historical; before the dynamic-CDN and Deno Relay changes)

- The isolated deployment cleared the add-on's old hostname gate: the stream response now emits `/proxy/embed.m3u8`, and direct `/resolve` of the `luplaylu.com` player returns `type: hls`. The decoded `iimag` wrapper itself still does not resolve, so the addon now normalizes `lulustream.com/e/...` to that player alias first.
- After that alias fix, the add-on proxy reached the manifest request but returned HTTP 403 with `could not resolve a working stream edge (last status 403)`. This differs from the former `forbidden embed domain` response: the worker allowlist passed and the resolver found an HLS URL.
- The latest non-main branch run [GitHub Actions 48726193676](https://github.com/Albrall/stardima-addon/actions/runs/48726193676) deployed to `krtoonzaman-dima-test` only. Build, tests, syntax, and deployment passed; the live metadata guard reported `metadataIdentityOk: true` for season 1, episode 1. The run fetched a fresh signed HLS URL in memory and tried four header sets from the runner: canonical Lulustream Origin/Referer, luplaylu Origin/Referer, the luplaylu player-page Referer, and no Origin/Referer. All four returned an Nginx `403 Forbidden` page. The signed URL was not stored or logged.
- The direct runner request got an Nginx `403 Forbidden` page for the fresh HLS URL under all four tested header sets; the Worker path also reports upstream edge status 403. Since `/resolve/` returns `type: hls`, the evidence points past the add-on's host allowlist to the upstream HLS endpoint/edge or its token/network policy. The exact rejection rule is not exposed by the 403 response. No manifest, segment, Range, or Nuvio playback was verified; this does not prove that every viewer device or a provider-authorized route is blocked.
- Episode identity is confirmed at the catalog-metadata level: the current Stardima episode page and the test Worker both identify `video-78:2268` as season 1, episode 1 of `اسرار ليلى`. `www.stardima.com Akubi Girl 01` is the source label, not an identity mismatch. This still does not establish the actual media's audio/dub. The same run's unrelated `stardima:video-98` sample also failed to produce recognizable media bytes.

## Current branch implementation and remaining live checks (2026-11-28)

- Dynamic CDN support is implemented only for HTTPS media extracted from an allowlisted embed. The current branch update records each safe public-HTTPS redirect hop for a scoped media request and handles edge runtimes that report a rotated CDN in `response.url`; credentials, custom ports, local/private IP ranges, promo paths, unsafe redirects, and unsafe playlist URIs remain rejected. Dynamic `/proxy` targets use HMAC tickets scoped to one URL; this is not a general public proxy.
- The Deno Relay exposes authenticated `/relay/v1/resolve` and signed `/relay/v1/embed` and `/relay/v1/media` routes. With valid `STARDIMA_RELAY_URL` and shared `STARDIMA_PROXY_SECRET`, the Worker emits explicit signed Relay rows for Uqload and Lulustream; Uqload no longer depends on a failed edge probe. A `cf=1` URL preserves an independent Cloudflare-only fallback. `/health` reports only whether the Worker-side values are syntactically configured, not Relay reachability or secret equality. See [`private-media-relay.md`](private-media-relay.md).
- PR #17 was merged to `main`; workflow [50351672820](https://github.com/Albrall/stardima-addon/actions/runs/50351672820) passed tests/build/syntax, deployed the Cloudflare Worker, and created a release. Its live-playback and host-measurement steps were skipped.
- Older production feedback for `stardima:6b1d761cd81c5:107729`: Uqload cloud returned 404 and Lulustream cloud returned 403. These errors did not establish whether Worker-side Relay settings were absent.
- The follow-up redirect fix adds regression coverage for signed media crossing multiple safe dynamic CDN hops in the Worker and Relay paths. The manual `.github/workflows/deploy-deno.yml` workflow is merged to `main` and consumes the repository Actions secret `DENO_DEPLOY_TOKEN`. Runs 50358852227 and 50361842746 passed tests, bundle checks, Deno setup, and the non-empty secret check, but Deno still reported the configured entrypoint `/tmp/build/src/main.js` as missing. The packager builds and verifies `src/main.js` plus both sibling bundles in a fresh temporary directory outside the repository, avoiding `.gitignore` filtering. This packaging fix was later deployed; the latest live result is recorded below.
- After PR #21, Deno run [50368461582](https://github.com/Albrall/stardima-addon/actions/runs/50368461582) deployed successfully but failed live verification; Cloudflare run [50368456246](https://github.com/Albrall/stardima-addon/actions/runs/50368456246) succeeded for the same revision. GT1 returned only a Worker `/proxy/embed` candidate and HTTP 404; Lulustream header trials returned HTTP 403 via Cloudflare. The old report did not record whether the Worker redirected to Deno, so these results do **not** prove Relay configuration is absent or that Deno was bypassed. The current diagnostic reports a no-store Worker-side configuration boolean, GT1 candidate/redirect route and response class, and Lulustream response origin/path. The current routing also exposes signed Relay candidates regardless of edge health and an explicit `cf=1` Cloudflare-only fallback. These changes still require a new live run.
- Direct rows carry `behaviorHints.proxyHeaders.request` with `Referer` and `Origin` and precede cloud/Relay fallbacks when resolution succeeds. Integration tests inspect the emitted object and simulate requests, not the Nuvio client.
- Old static host priorities and `DEAD_FROM_EDGE` flags were cleared because they came from pre-Relay measurements. Until a new live report exists, unknown providers keep their source order and successful episode-level media probes move verified hosts up. This is intentionally **not** a new measured ranking.
- Run `ADDON_URL=<isolated-test-worker> HOST_SAMPLE_IDS='stardima:6b1d761cd81c5:107729,stardima:video-78:2268' npm run measure:hosts` after deployment to create `host-measurement-report.json`. Ensure all four providers have actual samples before changing the measured ranking again. The report records statuses, host labels and byte counts only, not signed URLs/tokens.
- Nuvio's application of `proxyHeaders` to **all** HLS requests remains untested. Validate direct playback and capture requests for both master/variant playlists and several segments on the target Nuvio version/device. Do not infer it from deterministic tests.

## Live validation

The successful workflow results below are historical and do not validate this branch's direct-before-cloud ordering, Dima-backup ordering, dynamic-CDN scope, or private Deno Relay. The earlier commit `0338724` was deployed to the isolated test Worker in [run 48939274429](https://github.com/Albrall/stardima-addon/actions/runs/48939274429): build, unit tests, syntax checks, and test deployment passed, but its live-playback step failed. The report artifact was produced but could not be downloaded (the artifact endpoint closed the connection), so the exact failing sample is unconfirmed. Production was not deployed.

Historical successful verification run (before the final /resolve forbidden-inner-target guard):
https://github.com/Albrall/stardima-addon/actions/runs/46309431564

Environment: deployed isolated Cloudflare Worker, requested by a GitHub Actions runner. Main/production was not updated by this run. The workflow retains a JSON report without signed video URLs or playback request headers.

| Sample | First stream-list request | Repeated request | Recognized video bytes | MP4 Range/206 | Next-episode source hints |
| --- | ---: | ---: | --- | --- | --- |
| Dima: Digimon | 32 ms | 16 ms | pass | pass | pass |
| Dima: Football Heroes | 15 ms | 35 ms | pass | pass | pass |
| Stardima: Football Heroes / Mixdrop | 1712 ms | 17 ms | pass, direct and cloud | pass | pass |

These timings are stream-list response times **after fetching the work's metadata**, not video start times or a before/after benchmark. Results depend on region, cache, and upstream availability. They are not promises for every title or network.

Initial failed live checks were retained in GitHub Actions. They exposed the old source hostname returning unusable metadata and inconsistent direct/cloud source groups. Those runs predate the current direct-before-cloud and Dima-backup ordering; they validate only the historical Stardima path.

## Coverage and limits

- Offline Dima index: 118 works / 6,845 episode entries. Title audit: 116 legacy mappings, 75 eligible mappings representing 68 Dima works, 41 excluded for review. Exact-title eligibility is not proof of matching audio/edit.
- Artwork: 89 cards have cached external poster URLs, 29 retain the generic logo. Availability of every external image has not been checked.
- Playback bytes and Range do **not** prove decoding, A/V sync, full-episode integrity, or the semantic correctness of a dub/season.
- Next-episode metadata/hints were checked; actual Nuvio autoplay requires the TV client.
- The player does not have guaranteed automatic failover during a video.
- The generic byte probe does not follow AES keys. The target smoke test can validate an AES-128 key and decrypt its first segment; it does not cover SAMPLE-AES, DRM, every segment, or full-episode decoding.
- Media probing still depends on external sources; its response budget does not replace their independent discovery/metadata timeouts.

## Release checklist

1. Build and run all tests and the offline audit.
2. Deploy/configure the private Deno Relay and the shared Worker/Deno secret as documented; validate `/relay/v1/resolve` is authenticated and returns a real HLS URL, not promo media.
3. Deploy the branch to the isolated validation Worker only. Run `npm run smoke:playback` and `npm run measure:hosts`; verify the GT1 `/proxy/embed.m3u8` response and first `/proxy` segment, plus measured samples for Uqload, Lulustream, Mixdrop and Streamhg.
4. Inspect failures and update weights/`DEAD_FROM_EDGE` only from those reports. Never substitute success of the catalog endpoint or mocked responses for media validation.
5. On the actual Nuvio device, verify video start, seeking both directions, direct `Referer`/`Origin` on playlist and segment requests, and next-episode behavior for a mapped Dima-backup match and a Stardima-only/unmatched work. Playback auto-failover is not guaranteed.
6. Do not merge to `main` until the live source, media, Range, and Nuvio checks above have been reviewed.
