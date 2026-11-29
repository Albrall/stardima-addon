# Playback reliability validation — v3.11.0

Date: 2026-11-28. This is sampled technical validation, not certification of the whole library or TV playback.

## Deterministic checks

`npm test` runs 24 unit/integration tests, including:

- media signatures vs HTML/error pages; HLS playlist-to-segment traversal;
- per-episode health isolation and expiration of resolved URLs;
- first-success response budgets and shared concurrent probes;
- bounded parallel server discovery and upload-pending handling;
- parallel edition lookup, shared raw metadata and discovery across viewers;
- unmodified season/episode coordinates and separate presentation aliases;
- primary sources before the Dima backup, including outage/login/pending scenarios;
- shared direct/cloud source groups and per-episode filenames;
- forwarding Range and retaining 206/Content-Range;
- empty metadata retry instead of poisoning the detail cache;
- rejection of a permitted wrapper with a forbidden inner URL.

The source build, syntax check and offline Dima audit also pass.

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
- Encrypted HLS is not claimed verified by the media probe, since key acquisition/DRM is outside this probe.
- Media probing still depends on external sources; its response budget does not replace their independent discovery/metadata timeouts.

## Release checklist

1. Build and run all tests and the offline audit.
2. Deploy the branch to the isolated validation Worker and run `live_checks`.
3. Inspect any failed sample; never substitute success of the catalog endpoint for media validation.
4. Review and merge the current branch to publish v3.11.0 to the main Worker.
5. On the TV, verify video start, seeking in both directions, and automatic next episode for one primary and one backup work.
