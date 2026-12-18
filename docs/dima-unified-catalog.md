# Dima source census and supplemental catalog/playback backup

## Scope and counts

The complete public REST scan of **dima-toon.com** (exact runner timestamp in
`docs/dima-census.json`) found:

| Unit | Count |
|---|---:|
| Native taxonomy groups (often individual seasons/parts) | 190 |
| Episode posts | 7,018 |
| Posts containing an extracted direct MP4/HLS link | 6,961 |
| Posts without a direct link in their published content | 57 |
| Posts with unambiguous episode numbers within their group | 7,004 |
| Unambiguous numbered posts with a direct link | 6,948 |
| Groups with at least one such episode | 188 |
| Groups with duplicate episode numbers | 3 |
| Posts excluded for duplicate numbering | 14 |
| Public cartoon-movie posts | 0 |
| Source posters fetched | 179 |

57 missing-media posts and 14 numbering conflicts overlap by one post; therefore
70 source posts are excluded from native playable episode lists, not 71.
“Playable” counters in the machine report mean *a direct link exists*, not a
successful full playback test. The two groups without any usable episodes remain
in the census report but are not advertised as playable cards.

The old **118** is a count of normalized, multi-part groups in a filtered legacy
snapshot, **not** the site's total unique works. Comparing 190 parts directly to
118 grouped works would be misleading. This scan does not count Cartoonat.com,
private/unpublished posts, or content not exposed by these public REST endpoints.
It found zero public movie posts; that is not proof there are no films elsewhere.

## Catalog and identity rules

- The dedicated Dima series catalog is last in both ordinary and chunked
  manifests as an extra shelf; Stardima catalogs remain the default. The current
  Dima census has no public movie posts, so Stardima movie catalogs remain available.
- General series search and the unified Stardima catalog still include Dima
  works without creating duplicate cards for exact-coverage legacy mappings.
- For an existing audit-eligible exact-title mapping, the stream list appends
  Dima as a backup only when Stardima metadata explicitly supplies positive
  integer part/season and episode numbers and that exact coordinate exists in
  Dima. Missing season metadata is not assumed to mean part 1. Stardima direct
  and cloud options remain ahead of Dima; excluded mappings and missing
  coordinates never get promoted, and there is no fallback to another episode.
  No new title/edition mappings were approved. Exact titles and matching
  numbers do not certify an identical dub, edit, or episode content.
- 168 native groups have every episode URL **and number** covered by one legacy
  work. These use that existing card instead of duplicating it.
- 20 other native groups with usable episodes get source-native `dimanative-ID`
  cards. Some may overlap partially with legacy groups; they deliberately remain
  separate because full coverage was not proven. No title-only collapse.
- In the current snapshot, the unified catalog exposes the 50 legacy Dima groups
  without an eligible Stardima mapping plus those 20 native groups as standalone
  Dima cards. The 68 mapped legacy groups stay deduplicated under their Stardima
  cards, but their old Dima IDs and the complete dedicated Dima shelf remain
  available. These counts can change when either census is refreshed.
- All old `dimatoon-*` metadata and episode IDs remain resolvable even when their
  duplicate card is suppressed from the general catalog.
- Native groups retain the source's part/season boundary in their name. Within
  each card the API uses season 1 as a container, with the actual published
  episode numbers; it does not claim this is canonical franchise season numbering.
- No invented media filenames, inferred ownership, automatic season joining,
  or fallback to another episode on native routes.
- Genre/quality filters do not invent missing Dima classifications or resolutions.
  Unknown qualities are excluded when a quality floor is explicitly requested.

## Reproducibility and validation

`npm run census:dima` scans every page with bounded retries and concurrency,
checks source totals before/after each collection, rejects missing pagination,
changing totals, missing pages and duplicate IDs, and only then writes the source
snapshot and `docs/dima-census.json`. Image failures are reported separately.
The optional `refresh_dima` workflow runs this on a network-capable runner and
preserves the snapshot on the same non-main branch. A failed scan must not replace
an existing snapshot. One runner received HTTP 403; that attempt stopped without
writing data. A fresh runner completed the full scan.

Dima catalog paging, offline independence, legacy IDs, duplicate suppression,
invalid part/episode rejection, and audited mapping eligibility are covered by
`tools/unit-test.js`; playback ordering and non-promotion of excluded or missing
coordinates are covered by `tools/playback-integration-test.js`. For this branch,
`npm run build`, `npm test` (55/55), `npm run check`, and `npm run audit:dima`
pass. Live bytes, Range seeking and next-source hints are technical samples, not
full decoding/TV autoplay guarantees.

## Final live evidence

Workflow [46311337963](https://github.com/Albrall/stardima-addon/actions/runs/46311337963)
passed at commit `555138c`: build, 26 tests, syntax, isolated Worker deployment,
and **all five** media/Range/next-source samples. Primary cloud media bytes also
passed. The isolated Worker's `/health` returned `ok: true`, version `3.12.0`.

| Sample | Episodes in metadata | Cold/warm stream API (ms) | Bytes / Range / next-source hints |
|---|---:|---:|---|
| Dima Digimon (legacy ID) | 155 | 31 / 13 | pass |
| Dima Football (legacy ID) | 174 | 28 / 15 | pass |
| Dima Captain Tsubasa (`dimanative-22`) | 52 | 27 / 40 | pass |
| Dima Ninja Turtles part 2 (`dimanative-196`) | 26 | 26 / 48 | pass |
| Stardima Football (`video-98`) | 225 | 1614 / 14 | pass |

This table records a historical run at commit `555138c`, before the current
Stardima-direct-first/Dima-backup ordering. It shows sampled media/Range behavior
at that commit; it does not verify the current source order, a matching dub, or
current availability.

A direct request to the deployed **general catalog search**, not the Dima shelf,
for كابتن تسوباسا returned both `tt7784442` (Stardima's 2018 entry) and
`dimanative-22`. Keeping these separate is intentional: an identical title is
not proof that the source is the 2018 edition. The result includes Dima's source
poster and source-specific description.

These samples do not test every one of the 6,948 extracted episode links, decode
whole episodes, or exercise TV remote controls/autoplay. Production is unchanged
until this change is merged and its production deployment succeeds.
