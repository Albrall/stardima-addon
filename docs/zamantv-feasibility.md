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
