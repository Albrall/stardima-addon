# Zaman TV: read-only feasibility experiment

Goal: play the original site's own scheduled channels in the add-on, not replace
its channels with broadcaster feeds or build our own schedule.

## Results

- Direct sandbox TLS connection was unavailable.
- An isolated GitHub Actions Chromium browser did reach the original page in run
  47971195942. After pressing the site's TV power button and waiting 20 seconds,
  all nine video elements had empty media sources, readyState 0 and time 0.
  A hidden channel button could not be clicked. This attempt did not establish
  video playback or identify a usable stream. It does not prove playback is
  unavailable in an ordinary user's browser.
- A subsequent browser run, 47971357960, received an anti-automation verification
  page: title `One moment, please...`, visible text `Please wait while your request
  is being verified...`. No video elements or media requests were observed.
  After the wait, repeated verification XHRs had status 404.
- The successful *diagnostic workflow* status means the inspection completed,
  **not** that a channel played successfully.
- No verification bypass, credential extraction, protected media URL guessing,
  or production deployment was attempted. No usable original-site media URL was
  established, and integration feasibility remains unresolved.

## Next useful evidence

An authorized provider API/feed or a normal-browser network capture of successful
playback (with cookies, authorization, pairing codes and signed tokens redacted)
could establish whether the site uses a continuous HLS/DASH feed or scheduled
individual files. Do not send account credentials or session tokens in chat.
An ordinary external link can open the site, but is not equivalent to native
playback inside Stremio/Nuvio.

The optional `inspect_zamantv` manual workflow runs only diagnostics and skips the
existing deployment job. Its script logs sanitized URL origins/paths, not query
strings, cookies or headers. These diagnostic changes are on the working branch,
not merged into production.

## Unsigned server-access gate after source-code inspection

The user-supplied player source established the actual local-mode architecture:
server-timed slots from live.php, source lists in data/local-CHANNEL.json,
matching by video number, seeking to (server time - slot start)/1000, periodic
resynchronization and preloaded next-file transitions. This is not a single
continuous live URL. No uploaded tokens/session values were used or committed.

A fresh Node server probe on the external runner, without cookies or browser
session data, tested the known public endpoints independently. Evidence:
https://github.com/Albrall/stardima-addon/actions/runs/47977872764

| Endpoint | HTTP | Body type | Usable source data |
|---|---:|---|---|
| live.php | 403 | HTML | no |
| data/local-spacetoon.json | 403 | JSON | no |
| data/local-spacepower.json | 403 | JSON | no |

`accessPassed` is false. The green diagnostic job only indicates the report was
successfully collected, not that access/playback passed. Report contains no media
URLs or credentials. Media-byte, seeking, URL-renewal, synchronized packaging and
client-transition gates were **not reached**. It would be misleading to build a
working-channel claim using the user's temporary signed URLs instead.

This establishes denial from the tested GitHub runner, not denial from every
hosting provider or proof of the underlying authorization rule. In particular,
Cloudflare Worker egress and an authorized normal-browser session initialization
have not been tested by this Node probe. The reported 403s are not enough to
assert a subscription requirement or impossibility of integration. Original site
access from the user's browser works. No production change or new playable
channel has been deployed.
