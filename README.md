# Live App

A page that shows a real Android phone or tablet in its frame, started on demand,
with your taps reaching it. Nothing runs between sessions.

- Page: <https://live-app.abdullah684u.workers.dev>
- Start a session: the page's **Start a session** button starts this repo's
  *Live session* workflow itself, through the worker, so nothing sends you to
  github.com. The Phone | Tablet switch sits on the page before a session exists,
  and the choice is applied as soon as the session is up. If the worker has no
  start token, the button falls back to opening the workflow page.

## Getting in

The page is one door, and it covers everything behind it: the page itself, the
state, the stream, and every control call. Two ways through:

- **A passkey on the phone.** Fingerprint or face, nothing to type. The credential
  is made on the device and stays there; the worker keeps only its public key, in
  a Workers KV namespace bound as `PASSKEYS`. The browser is asked for it with the
  site's own hostname as the relying party, so it is tied to this domain.
- **The control key.** Still works, and it is the fallback: a lost or wiped phone
  never locks the page. It is the `LIVE_KEY` secret on the worker, and the repo's
  `LIVE_KEY` Actions secret is what puts it there on every deploy, so the two stay
  in step.

Adding a passkey needs the key once: unlock with the key, and the first unlock on
a worker with no passkey lands on `/passkeys`, which adds one. That page also
lists what is registered and can remove them. Nothing can be added or removed
without the key, and signing in with a passkey only sets the same cookie the key
sets.

What a wrong or missing passkey gets you: the sign-in refuses and says why, the
key form stays on the page, and the rest of the site stays locked. A device with
no passkey simply sees the key form.

## The two devices

A session starts with the phone. The page carries a small switch beside the frame:

- **Phone** — the AOSP phone the session boots (Pixel 6 profile, 1080x2400).
- **Tablet** — tapping it boots a second AOSP emulator with the tablet profile
  inside the same session, installs the same APK, and turns the frame landscape.
  It takes about a minute the first time; the phone keeps running while it boots,
  and switching back is instant.

Both devices stay up for the rest of the session, and the rail's buttons, typing,
screenshots and the push-to-reinstall loop all act on whichever device is showing.

## What it does not know

Nothing about any particular app. A session is told what to install and launch:

| Input | Meaning |
| --- | --- |
| `apk_url` | Direct URL to a signed APK. Any host. |
| `app_package` | The package the APK installs as. |
| `app_launcher` | Launcher activity (`pkg/.Activity`). Blank lets the device pick. |
| `app_name` | What the page calls it. |
| `minutes` | How long the session may run. |

The defaults in the workflow form describe the app the page was built for. Change
them per run for anything else and nothing else needs touching.

## How a session runs

`.github/workflows/session.yml` boots one AOSP API 35 emulator on a GitHub runner,
then hands over to `scripts/live-session.sh`, which:

1. installs the APK and records the certificate that signed it,
2. launches the app, sets the system bars dark, and stops the AOSP launcher so its
   "isn't responding" dialog cannot sit over the app,
3. starts ws-scrcpy (12 Mbit/s, 30 fps cap, at each device's own resolution) and a
   small control server on port 8000 that does the rail's buttons as real adb calls,
4. opens a Cloudflare quick tunnel and publishes `session.json` to the
   `live-session` branch of this repo once that tunnel actually answers,
5. watches the APK URL and reinstalls in place whenever what it serves changes. A
   reinstall is refused unless the new APK is signed by the same key as the one the
   session started with,
6. boots the tablet emulator the first time the page asks for it, from the same
   system image, and keeps both devices running.

`session.json` is the page's only input: status, app name and package, when it
started, when it ends, the tunnel URL, the session's build, which device is showing
and its screen size, and whether the tablet is off, booting or ready.

## The worker

`worker/live-app.js` is the Cloudflare Worker behind the page. It serves the page,
proxies the stream through the tunnel, and answers `/state` by reading the newest
`session.json` from the `live-session` branch (atom feed for the commit, then the
file at that commit's sha, because raw.githubusercontent caches branch files for
minutes).

Deployed automatically. Any push to `main` that touches `worker/` or
`scripts/live-control.js` runs `.github/workflows/release.yml`, which checks the
files parse, runs the gate test, puts the control key on the worker, deploys it,
checks the live URL answers, and publishes a GitHub Release with the deployed
source (`live-app-<version>.zip`). The version is bumped from the newest `v*` tag.
Pushing a tag deploys that version as it is; pushing only docs or workflows
deploys nothing. The worker's name stays `live-app`, because the page's saved URL
depends on it.

## Known limits

- A Cloudflare quick tunnel takes up to about two minutes from start before it
  serves traffic, so a cold start is around five minutes from tapping Run to a
  usable screen. The tunnel is opened before the emulator boots so that wait
  overlaps the boot, but it does not disappear. A named tunnel with a fixed
  hostname would remove it and needs a Cloudflare token in this repo's secrets.
- The tablet's first boot inside a session takes about a minute, and two emulators
  share one runner, so the tablet is slower than the phone. It is there to look at
  a tablet layout, not to benchmark.
- The URL changes every session.
- Typing non-ASCII (Arabic) goes through a small helper IME installed at session
  start, because adb's text input is ASCII-only and Android 15 blocks a background
  process from writing the clipboard.
- The AOSP launcher is stopped once the app is up. Tapping the rail's home button
  starts it again, and if it ANRs then its dialog can appear.
