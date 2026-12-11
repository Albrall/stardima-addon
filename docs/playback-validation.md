# Playback reliability validation — in progress

Date: 2026-11-28. This is sampled technical validation, not certification of the whole library or TV playback.

## Deterministic checks

`npm test` runs 53 unit/integration tests, including:

- media signatures vs HTML/error pages; HLS playlist-to-segment traversal;
- Lulustream redirect handling and canonical Referer/Origin on probe, playlist and segment requests;
- Lulustream's HLS proxy URL ordering and MIME-recognizable `.m3u8` route;
- rejection of the known Uqload promotional HLS path;
- per-episode health isolation and expiration of resolved URLs;
- first-success response budgets and shared concurrent probes;
- bounded parallel server discovery and upload-pending handling;
- parallel edition lookup, shared raw metadata and discovery across viewers;
- unmodified season/episode coordinates and separate presentation aliases;
- primary sources before the Dima backup, including outage/login/pending scenarios;
- shared direct/cloud source groups and per-episode filenames;
- forwarding Range and retaining 206/Content-Range;
- empty metadata retry instead of poisoning the detail cache;
- rejection of a permitted wrapper with a forbidden inner URL;
- acceptance of the exact iimag wrapper, normalization to the Lulustream `luplaylu.com` player alias, canonical headers, and HLS segment rewriting through the addon proxy.

The source build, syntax check and offline Dima audit also pass.

## Target episode: «أسرار ليلى», season 1 episode 1 (Stardima ID 2268)

- The live Stardima episode page maps to `video-78`, episode `2268`, and Hyperwatching item `bKfNogP4vPJM`.
- Hyperwatching lists Uqload and Lulustream among the stream and download sources. The Lulustream file page identifies `www.stardima.com Akubi Girl 01`, duration `22:39`, size `79.8 MB`.
- The addon previously sent only `Referer` to the Lulustream CDN during verification and proxy playback. A current ResolveURL report for the same `*.tnmr.org` service uses canonical `Referer: https://lulustream.com/` and `Origin: https://lulustream.com`; its maintainer reports playback with Inputstream Adaptive ([issue #1583](https://github.com/Gujal00/ResolveURL/issues/1583)). The addon now canonicalizes the `luplaylu.com` redirect to the service origin, sends both headers for probes and every proxied HLS request, and puts an in-app HLS proxy URL first to avoid relying on a signed token being usable from Nuvio's IP.
- The Uqload embed is still discovered and was inspected live; the local resolver rejects the tested `/taunt/promo/` HLS asset rather than passing its short promo as the episode. No Premium purchase is assumed.
- Deterministic tests prove that the exact Lulustream embed ID is normalized to the player alias, yields an HLS response through the addon route, rewrites the segment to an in-app `url`, and forwards canonical headers. This is a mocked upstream exchange, **not** a live extraction of this episode's signed playlist and **not** an actual Nuvio-device playback test.
- `tools/playback-smoke.js` now checks this exact episode ID, requires a 20–25 minute media playlist, and verifies the first TS/MP4 media segment plus an AES-128 key/decryption when present. It is not yet a live pass and cannot decode the full episode or run the Nuvio TV client.

## Current live blocker (2026-11-28)

- The isolated deployment cleared the add-on's old hostname gate: the stream response now emits `/proxy/embed.m3u8`, and direct `/resolve` of the `luplaylu.com` player returns `type: hls`. The decoded `iimag` wrapper itself still does not resolve, so the addon now normalizes `lulustream.com/e/...` to that player alias first.
- After that alias fix, the add-on proxy reached the manifest request but returned HTTP 403 with `could not resolve a working stream edge (last status 403)`. This differs from the former `forbidden embed domain` response: the worker allowlist passed and the resolver found an HLS URL.
- The follow-up live check [GitHub Actions 48725731841](https://github.com/Albrall/stardima-addon/actions/runs/48725731841) fetched a fresh signed HLS URL in memory and tried it from the runner using four header sets: canonical Lulustream Origin/Referer, luplaylu Origin/Referer, the luplaylu player-page Referer, and no Origin/Referer. All four returned an Nginx `403 Forbidden` page. The signed URL was not stored or logged.
- Current evidence therefore localizes the remaining block to the Lulustream media/CDN edge (or its token/IP-access policy), not the add-on's host allowlist. No manifest, segment, Range, or Nuvio playback was verified. This proves the current Worker-proxy route cannot fetch this HLS response; it does not prove that every viewer device or a provider-authorized route is impossible.
- The metadata lookup does identify the series as `اسرار ليلى` and has two provider rows, but labels episode 2268 `www.stardima.com Akubi Girl 01` instead of the expected `اسرار ليلى - الحلقة 1`. Treat this as an episode-identity mismatch: the 22:39 expected duration is not enough to establish the file's identity, so this sample cannot be called a successful playback check. The same run's unrelated `stardima:video-98` sample also still failed to produce recognizable media bytes.

## Live validation

Successful verification run (before the final /resolve forbidden-inner-target guard):
https://github.com/Albrall/stardima-addon/actions/runs/46309431564

Environment: deployed isolated Cloudflare Worker, requested by a GitHub Actions runner. Main/production was not updated by this run. The workflow retains a JSON report without signed video URLs or playback request headers.

| Sample | First stream-list request | Repeated request | Recognized video bytes | MP4 Range/206 | Next-episode source hints |
| --- | ---: | ---: | --- | --- | --- |
| Dima: Digimon | 32 ms | 16 ms | pass | pass | pass |
| Dima: Football Heroes | 15 ms | 35 ms | pass | pass | pass |
| Stardima: Football Heroes / Mixdrop | 1712 ms | 17 ms | pass, direct and cloud | pass | pass |

These timings are stream-list response times **after fetching the work's metadata**, not video start times or a before/after benchmark. Results depend on region, cache, and upstream availability. They are not promises for every title or network.

Initial failed live checks were retained in GitHub Actions. They exposed the old source hostname returning unusable metadata and inconsistent direct/cloud source groups. The fixes were applied before recording the successful run; the test was not relaxed to accept a Dima backup as a primary-source success.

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
5. On the TV, verify video start, seeking in both directions, and automatic next episode for one primary and one backup work.
