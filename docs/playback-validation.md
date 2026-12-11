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
- acceptance of the exact iimag → Lulustream → luplaylu redirect chain, preserving canonical headers and rewriting the HLS segment URI through the addon proxy.

The source build, syntax check and offline Dima audit also pass.

## Target episode: «أسرار ليلى», season 1 episode 1 (Stardima ID 2268)

- The live Stardima episode page maps to `video-78`, episode `2268`, and Hyperwatching item `bKfNogP4vPJM`.
- Hyperwatching lists Uqload and Lulustream among the stream and download sources. The Lulustream file page identifies `www.stardima.com Akubi Girl 01`, duration `22:39`, size `79.8 MB`.
- The addon previously sent only `Referer` to the Lulustream CDN during verification and proxy playback. A current ResolveURL report for the same `*.tnmr.org` service uses canonical `Referer: https://lulustream.com/` and `Origin: https://lulustream.com`; its maintainer reports playback with Inputstream Adaptive ([issue #1583](https://github.com/Gujal00/ResolveURL/issues/1583)). The addon now canonicalizes the `luplaylu.com` redirect to the service origin, sends both headers for probes and every proxied HLS request, and puts an in-app HLS proxy URL first to avoid relying on a signed token being usable from Nuvio's IP.
- The Uqload embed is still discovered and was inspected live; the local resolver rejects the tested `/taunt/promo/` HLS asset rather than passing its short promo as the episode. No Premium purchase is assumed.
- Deterministic tests prove that the exact Lulustream embed ID follows the redirect, yields an HLS response through the addon route, rewrites the segment to an in-app `url`, and forwards canonical headers. This is a mocked upstream exchange, **not** a live extraction of this episode's signed playlist and **not** an actual Nuvio-device playback test.
- `tools/playback-smoke.js` now checks this exact episode ID, requires a 20–25 minute media playlist, and verifies the first TS/MP4 media segment plus an AES-128 key/decryption when present. It is not yet a live pass and cannot decode the full episode or run the Nuvio TV client.

## Current live blocker (2026-11-28)

- The public test Worker currently reports version `3.13.0`; its stream response still emits `/proxy/embed` for Lulustream rather than the new `.m3u8` route. Opening that Lulustream URL returned `403 forbidden embed domain`.
- The source snapshot corresponding to that deployed route does not allow `lulustream.com` or its `luplaylu.com` redirect in the safe-fetch domain list. The request is rejected by the add-on's own hostname guard before the provider player or CDN is fetched. This is **not** evidence that Lulustream or its CDN rejects the episode.
- The current working tree allows both provider hosts and the iimag wrapper, uses canonical `Referer`/`Origin`, and passes the mocked end-to-end route test. It has **not** been deployed; there is still no live HLS manifest, segment/Range, or Nuvio playback result for episode 2268.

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
