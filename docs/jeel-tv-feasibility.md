# Jeel TV public preview inspection

Scope: original channels on https://jeeltayibeentv.live/, not replacement feeds.
Read-only browser run: https://github.com/Albrall/stardima-addon/actions/runs/47973383559
Commit tested: 74e3362.

Observed:
- Public page presents account login, activation key price and a free-preview button.
- Its session endpoint returned HTTP 401 to the unsigned-in browser.
- Clicked the public free-preview button, then the visible SpacePower preview button.
- The preview fetched `https://media.jeeltayibeentv.live/spacepower.mp4`, HTTP 206,
  content-type video/mp4. The video reached readyState 4, paused false, currentTime
  approximately 19.53 seconds, duration approximately 117.28 seconds.
- Full channel video elements remained empty. No continuous original channel feed
  was established. Preview playback is a short MP4, not evidence of live playback
  or full access. Standalone native-player playback was not tested.
- No login, account creation, payment, protected-content enumeration, access-control
  bypass or production deployment was attempted. Public preview availability is
  not permission to redistribute the subscription service.

Conclusion: successfully verified the site's publicly offered preview in Chromium.
Full original-channel integration remains unverified and would need an authorized
account/integration mechanism; do not advertise the preview as a live channel.
