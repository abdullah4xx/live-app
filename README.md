# Live App

A page that shows a real Android phone in a phone frame, started on demand, with
your taps reaching it. Nothing runs between sessions.

- Page: <https://live-app.abdullah684u.workers.dev>
- Start a session: the page's **Start a session** button opens this repo's
  *Live session* workflow. Tap **Run workflow**.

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
3. starts ws-scrcpy (1080x2400, 12 Mbit/s, 30 fps cap) and a small control server on
   port 8000 that does the rail's buttons as real adb calls,
4. opens a Cloudflare quick tunnel and publishes `session.json` to the
   `live-session` branch of this repo once that tunnel actually answers,
5. watches the APK URL and reinstalls in place whenever what it serves changes. A
   reinstall is refused unless the new APK is signed by the same key as the one the
   session started with.

`session.json` is the page's only input: status, app name and package, when it
started, when it ends, the tunnel URL, and the session's build.

## The worker

`worker/live-app.js` is the Cloudflare Worker behind the page. It serves the page,
proxies the stream through the tunnel, and answers `/state` by reading the newest
`session.json` from the `live-session` branch (atom feed for the commit, then the
file at that commit's sha, because raw.githubusercontent caches branch files for
minutes).

Deploy with `wrangler deploy` from `worker/`, keeping the name `live-app`.

## Known limits

- A Cloudflare quick tunnel takes up to about two minutes from start before it
  serves traffic, so a cold start is around five minutes from tapping Run to a
  usable screen. The tunnel is opened before the emulator boots so that wait
  overlaps the boot, but it does not disappear. A named tunnel with a fixed
  hostname would remove it and needs a Cloudflare token in this repo's secrets.
- The URL changes every session.
- Typing non-ASCII (Arabic) goes through a small helper IME installed at session
  start, because adb's text input is ASCII-only and Android 15 blocks a background
  process from writing the clipboard.
- The AOSP launcher is stopped once the app is up. Tapping the rail's home button
  starts it again, and if it ANRs then its dialog can appear.
