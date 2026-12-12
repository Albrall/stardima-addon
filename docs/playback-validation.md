# Playback reliability validation — in progress

Date: 2026-11-28. This is sampled technical validation, not certification of the whole library or TV playback.

## Deterministic checks

`npm test` runs 55 unit/integration tests, including:

- media signatures vs HTML/error pages; HLS playlist-to-segment traversal;
- Lulustream redirect handling and canonical Referer/Origin on probe, playlist and segment requests;
- Lulustream's HLS proxy URL ordering and MIME-recognizable `.m3u8` route;
- rejection of the known Uqload promotional HLS path;
- per-episode health isolation and expiration of resolved URLs;
- first-success response budgets and shared concurrent probes;
- bounded parallel server discovery and upload-pending handling;
- parallel edition lookup, shared raw metadata and discovery across viewers;
- unmodified season/episode coordinates and separate presentation aliases;
- Dima-first ordering only for an audit-eligible exact-title mapping with explicit positive-integer part/season and episode coordinates; a missing season is not defaulted to part 1, Stardima alternatives remain, excluded/missing mappings are not promoted, and outage/login/pending scenarios stay honest;
- shared direct/cloud source groups and per-episode filenames;
- forwarding Range and retaining 206/Content-Range;
- empty metadata retry instead of poisoning the detail cache;
- rejection of a permitted wrapper with a forbidden inner URL;
- acceptance of the exact iimag wrapper, normalization to the Lulustream `luplaylu.com` player alias, canonical headers, and HLS segment rewriting through the addon proxy.

The source build, syntax check and offline Dima audit also pass.

## Target episode: «أسرار ليلى», season 1 episode 1 (Stardima ID 2268)

- The current Stardima page for ID `2268` identifies it as episode 1 of season 1 under `اسرار ليلى`; its episode list labels the source row `www.stardima.com Akubi Girl 01` ([episode page](https://www.stardima.com/tvshow/video-78/play/2268)). The test Worker metadata independently reports series `اسرار ليلى`, season 1, episode 1. Thus `Akubi Girl 01` is the provider/source label, not evidence that the target episode ID is mismatched.
- Hyperwatching lists Uqload and Lulustream among the stream and download sources. The Lulustream file page identifies `www.stardima.com Akubi Girl 01`, duration `22:39`, size `79.8 MB`.
- The addon previously sent only `Referer` to the Lulustream CDN during verification and proxy playback. A current ResolveURL report for the same `*.tnmr.org` service uses canonical `Referer: https://lulustream.com/` and `Origin: https://lulustream.com`; its maintainer reports playback with Inputstream Adaptive ([issue #1583](https://github.com/Gujal00/ResolveURL/issues/1583)). The addon now canonicalizes the `luplaylu.com` redirect to the service origin, sends both headers for probes and every proxied HLS request, and puts an in-app HLS proxy URL first to avoid relying on a signed token being usable from Nuvio's IP.
- The Uqload embed is still discovered and was inspected live; the local resolver rejects the tested `/taunt/promo/` HLS asset rather than passing its short promo as the episode. No Premium purchase is assumed.
- Deterministic tests prove that the exact Lulustream embed ID is normalized to the player alias, yields an HLS response through the addon route, rewrites the segment to an in-app `url`, and forwards canonical headers. This is a mocked upstream exchange, **not** a live extraction of this episode's signed playlist and **not** an actual Nuvio-device playback test.
- `tools/playback-smoke.js` checks this exact episode ID and asserts the series title plus season/episode numbers before checking media. It requires a 20–25 minute playlist and verifies the first TS/MP4 segment plus an AES-128 key/decryption when present. It cannot decode the full episode or prove the audio/dub identity, and it does not run the Nuvio TV client.

## Current live blocker (2026-11-28)

- The isolated deployment cleared the add-on's old hostname gate: the stream response now emits `/proxy/embed.m3u8`, and direct `/resolve` of the `luplaylu.com` player returns `type: hls`. The decoded `iimag` wrapper itself still does not resolve, so the addon now normalizes `lulustream.com/e/...` to that player alias first.
- After that alias fix, the add-on proxy reached the manifest request but returned HTTP 403 with `could not resolve a working stream edge (last status 403)`. This differs from the former `forbidden embed domain` response: the worker allowlist passed and the resolver found an HLS URL.
- The latest non-main branch run [GitHub Actions 48726193676](https://github.com/Albrall/stardima-addon/actions/runs/48726193676) deployed to `krtoonzaman-dima-test` only. Build, tests, syntax, and deployment passed; the live metadata guard reported `metadataIdentityOk: true` for season 1, episode 1. The run fetched a fresh signed HLS URL in memory and tried four header sets from the runner: canonical Lulustream Origin/Referer, luplaylu Origin/Referer, the luplaylu player-page Referer, and no Origin/Referer. All four returned an Nginx `403 Forbidden` page. The signed URL was not stored or logged.
- The direct runner request got an Nginx `403 Forbidden` page for the fresh HLS URL under all four tested header sets; the Worker path also reports upstream edge status 403. Since `/resolve/` returns `type: hls`, the evidence points past the add-on's host allowlist to the upstream HLS endpoint/edge or its token/network policy. The exact rejection rule is not exposed by the 403 response. No manifest, segment, Range, or Nuvio playback was verified; this does not prove that every viewer device or a provider-authorized route is blocked.
- Episode identity is confirmed at the catalog-metadata level: the current Stardima episode page and the test Worker both identify `video-78:2268` as season 1, episode 1 of `اسرار ليلى`. `www.stardima.com Akubi Girl 01` is the source label, not an identity mismatch. This still does not establish the actual media's audio/dub. The same run's unrelated `stardima:video-98` sample also failed to produce recognizable media bytes.

## Live validation

The successful workflow results below are historical and predate the Dima-first
policy in this branch. The current commit `0338724` was deployed to the isolated
test Worker in [run 48939274429](https://github.com/Albrall/stardima-addon/actions/runs/48939274429): build, unit tests, syntax checks, and test deployment passed, but the live-playback step failed. Its report artifact was produced, but this session could not download it (the artifact endpoint closed the connection), so the exact failing sample is unconfirmed. Production was not deployed.

Historical successful verification run (before the final /resolve forbidden-inner-target guard):
https://github.com/Albrall/stardima-addon/actions/runs/46309431564

Environment: deployed isolated Cloudflare Worker, requested by a GitHub Actions runner. Main/production was not updated by this run. The workflow retains a JSON report without signed video URLs or playback request headers.

| Sample | First stream-list request | Repeated request | Recognized video bytes | MP4 Range/206 | Next-episode source hints |
| --- | ---: | ---: | --- | --- | --- |
| Dima: Digimon | 32 ms | 16 ms | pass | pass | pass |
| Dima: Football Heroes | 15 ms | 35 ms | pass | pass | pass |
| Stardima: Football Heroes / Mixdrop | 1712 ms | 17 ms | pass, direct and cloud | pass | pass |

These timings are stream-list response times **after fetching the work's metadata**, not video start times or a before/after benchmark. Results depend on region, cache, and upstream availability. They are not promises for every title or network.

Initial failed live checks were retained in GitHub Actions. They exposed the old source hostname returning unusable metadata and inconsistent direct/cloud source groups. Those live runs predate the Dima-first policy and validate the historical Stardima path only; the new priority is covered by deterministic checks here, not by those older live samples.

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
2. Deploy the branch to the isolated validation Worker and run `live_checks`.
3. Inspect any failed sample; never substitute success of the catalog endpoint for media validation.
4. Review and merge the current branch to publish the intended package version to the main Worker.
5. On the TV, verify video start, seeking both directions, and next-episode behavior for one Dima-first eligible match and one Stardima-only/unmatched work; playback auto-failover is not guaranteed.
