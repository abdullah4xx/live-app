#!/usr/bin/env bash
# One live session: install the app on the emulator, stream the screen to the web
# page through ws-scrcpy and a Cloudflare quick tunnel, then sit in a loop that
# reinstalls the app in place whenever the APK at the given URL changes.
#
# Nothing here knows which app it is. It is told at start:
#   LIVE_APP_NAME  what the page calls it
#   LIVE_PACKAGE   the package it installs as
#   LIVE_LAUNCH    launcher activity, or blank to let the device pick
#   LIVE_APK_URL   where the APK comes from
#
# Runs inside .github/workflows/session.yml, in the emulator step, so `adb` already
# talks to a booted device. `--mark-ended` is the cleanup call from the final step.
set -u

PKG=${LIVE_PACKAGE:?LIVE_PACKAGE is required}
APP_NAME=${LIVE_APP_NAME:-$PKG}
LAUNCH=${LIVE_LAUNCH:-}
APK_URL=${LIVE_APK_URL:?LIVE_APK_URL is required}
UDID=emulator-5554
SESSION_BRANCH=live-session
MINUTES=${SESSION_MINUTES:-60}
REPO=${GITHUB_REPOSITORY:?}
API=https://api.github.com/repos/$REPO
RAW=https://raw.githubusercontent.com/$REPO
START_URL=${LIVE_START_URL:-https://github.com/$REPO/actions/workflows/session.yml}
OUT=${RUNNER_TEMP:-/tmp}/live
mkdir -p "$OUT"
cp "$(dirname "$0")/live-control.js" "$OUT/scripts-control.js" 2>/dev/null || true

T0=$(date +%s)
say() { echo "[live +$(( $(date +%s) - T0 ))s] $*"; }

# The AOSP launcher (Quickstep) ANRs on this image under a software GPU and puts
# its "isn't responding" dialog straight over the app. Nothing in a session needs
# it while the app is up, so it is stopped; the rail's home button starts it again
# if it is asked for. Background-ANR dialogs are suppressed as well.
quiet_launcher() {
    local home
    home=$(adb shell cmd package resolve-activity --brief \
        -a android.intent.action.MAIN -c android.intent.category.HOME 2>/dev/null \
        | tail -n 1 | cut -d/ -f1 | tr -d '\r')
    adb shell settings put global anr_show_background 0 >/dev/null 2>&1 || true
    [ -n "$home" ] || return 0
    adb shell am force-stop "$home" >/dev/null 2>&1 || true
    say "launcher $home stopped"
}

api() {
    curl -sS -H "Authorization: Bearer ${GH_TOKEN:-}" \
        -H "Accept: application/vnd.github+json" "$@"
}

ensure_branch() {
    local b=$1
    if api "$API/git/ref/heads/$b" | grep -q '"ref"'; then
        return 0
    fi
    local base
    base=$(api "$API/git/ref/heads/main" | jq -r '.object.sha // empty')
    [ -n "$base" ] || return 1
    api -X POST "$API/git/refs" -d "{\"ref\":\"refs/heads/$b\",\"sha\":\"$base\"}" >/dev/null
}

# publish <json> - write session.json on the session branch, creating the branch once.
publish() {
    local json=$1 sha payload
    ensure_branch "$SESSION_BRANCH"
    sha=$(api "$API/contents/session.json?ref=$SESSION_BRANCH" | jq -r '.sha // empty')
    payload=$(jq -n \
        --arg c "$(printf '%s' "$json" | base64 -w0)" \
        --arg b "$SESSION_BRANCH" \
        --arg s "$sha" \
        '{message: "session state", content: $c, branch: $b} + (if $s == "" then {} else {sha: $s} end)')
    api -X PUT "$API/contents/session.json" -d "$payload" >/dev/null
}

now_iso() { date -u +%Y-%m-%dT%H:%M:%SZ; }

state() { # state <status>
    local status=$1
    jq -n \
        --arg status "$status" \
        --arg udid "$UDID" \
        --arg heartbeat "$(now_iso)" \
        --arg expires_at "$EXPIRES_ISO" \
        --argjson remaining_s "$REMAINING" \
        --arg build "${BUILD_SHA:-}" \
        --arg tunnel "${TUNNEL_URL:-}" \
        --arg note "${NOTE:-}" \
        --arg app_name "$APP_NAME" \
        --arg app_package "$PKG" \
        --arg started_at "${STARTED_ISO:-}" \
        --arg start_url "$START_URL" \
        '{status: $status, app_name: $app_name, app_package: $app_package, udid: $udid,
          started_at: $started_at, heartbeat: $heartbeat, expires_at: $expires_at,
          remaining_s: $remaining_s, build: $build, tunnel: $tunnel, note: $note,
          start_url: $start_url}'
}

if [ "${1:-}" = "--mark-ended" ]; then
    NOTE="the run finished"
    REMAINING=0
    EXPIRES_ISO=$(now_iso)
    publish "$(state ended)"
    say "published: ended"
    exit 0
fi

deadline=$(( $(date +%s) + MINUTES * 60 ))
EXPIRES_ISO=$(date -u -d "@$deadline" +%Y-%m-%dT%H:%M:%SZ)
BUILD_SHA=${GITHUB_SHA:0:7}
TUNNEL_URL=""
NOTE=""
REMAINING=$(( MINUTES * 60 ))

STARTED_ISO=$(now_iso)
say "session for ${MINUTES}m, app $APP_NAME ($PKG), build ${BUILD_SHA}"

publish "$(state starting)"

# ---------------------------------------------------------------- the APK
# A cache-busting query keeps branch URLs from handing back an edge-cached copy,
# which is what makes polling the same URL a usable change signal.
with_bust() {
    case "$1" in
        *\?*) printf '%s&cb=%s' "$1" "$(date +%s)" ;;
        *)    printf '%s?cb=%s' "$1" "$(date +%s)" ;;
    esac
}

apk_fingerprint() { # what the URL serves right now, without downloading it
    curl -sSI --max-time 20 "$(with_bust "$APK_URL")" 2>/dev/null \
        | tr -d '\r' \
        | awk 'BEGIN{IGNORECASE=1} /^etag:|^last-modified:|^content-length:/{printf "%s ", $0}'
}

fetch_apk() { # $1 = destination
    curl -sSL --fail -o "$1" "$(with_bust "$APK_URL")"
}

apksigner_bin() {
    command -v apksigner 2>/dev/null && return 0
    local found
    found=$(find "${ANDROID_HOME:-/usr/local/lib/android/sdk}" -name apksigner -type f 2>/dev/null | head -n 1)
    [ -n "$found" ] && echo "$found"
}

signer_of() { # SHA-256 of the certificate that signed this APK
    local signer
    signer=$(apksigner_bin)
    [ -n "$signer" ] || return 0
    "$signer" verify --print-certs "$1" 2>/dev/null | grep -m1 'SHA-256 digest' | awk '{print $NF}'
}

# ---------------------------------------------------------------- the device
say "waiting for the emulator"
adb wait-for-device
adb shell 'while [ "$(getprop sys.boot_completed)" != "1" ]; do sleep 1; done' >/dev/null 2>&1 || true
say "device booted"

APK="$OUT/app.apk"
say "installing the APK from $APK_URL"
# The result has to be kept: a rejected install (a signer mismatch, most often)
# leaves the old build running and every frame afterwards is of the old build.
adb install -r -d "$APK" >"$OUT/install.log" 2>&1 || true
say "install said: $(tail -n 1 "$OUT/install.log")"
INSTALLED_VERSION=$(adb shell dumpsys package "$PKG" 2>/dev/null | grep -m1 versionName | tr -d '\r' | cut -d= -f2)
say "version on the device after install: ${INSTALLED_VERSION:-unknown}"
SESSION_SIGNER=$(signer_of "$APK")
if [ -n "$SESSION_SIGNER" ]; then
    say "this session will only accept APKs signed by $SESSION_SIGNER"
else
    say "no apksigner here; reinstall signature checks are off for this session"
fi

launch_app() {
    if [ -n "$LAUNCH" ]; then
        adb shell am start -W -n "$LAUNCH" >/dev/null 2>&1
    else
        adb shell monkey -p "$PKG" -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1
    fi
}
launch_app || say "launch failed"
adb shell settings put global stay_on_while_plugged_in 3 >/dev/null 2>&1 || true
# Grant what an app asks for at first run, so a system dialog never sits over the
# screen he is trying to use.
adb shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS >/dev/null 2>&1 || true
# The rail carries back, home and recents, so the system navigation bar is only a
# strip under the app. The immersive policy that hides it on older releases is not
# honoured on API 35, so the system theme goes dark and the bar matches the app.
adb shell settings put secure immersive_mode_confirmations confirmed >/dev/null 2>&1 || true
adb shell settings put global policy_control immersive.navigation=* >/dev/null 2>&1 || true
adb shell cmd uimode night yes >/dev/null 2>&1 || true
adb shell am force-stop "$PKG" >/dev/null 2>&1 || true
launch_app || true
sleep 3
say "system bars set, app relaunched"
quiet_launcher

# adb cannot type non-ASCII and Android 15 blocks a background process from writing
# the clipboard, so Arabic rides a 17 KB helper IME that takes text over a
# broadcast. It is only switched in while a message is being sent.
DEFAULT_IME=$(adb shell settings get secure default_input_method 2>/dev/null | tr -d '\r')
say "keyboard in use: ${DEFAULT_IME:-unknown}"
curl -sSL -o "$OUT/adbkeyboard.apk" \
    https://raw.githubusercontent.com/senzhk/ADBKeyBoard/master/ADBKeyboard.apk 2>/dev/null || true
if [ -s "$OUT/adbkeyboard.apk" ] && adb install -r "$OUT/adbkeyboard.apk" >/dev/null 2>&1; then
    adb shell ime enable com.android.adbkeyboard/.AdbIME >/dev/null 2>&1 || true
    say "typing helper installed"
else
    say "typing helper did not install; non-ASCII typing stays off"
fi

# ---------------------------------------------------------------- the streamer
cd "$OUT" || exit 1
if [ -f ws-scrcpy/dist/index.js ]; then
    say "streamer came from the cache"
else
    say "fetching the streamer"
    rm -rf ws-scrcpy
    git clone -q --depth 1 https://github.com/NetrisTV/ws-scrcpy.git ws-scrcpy || { say "clone failed"; exit 1; }
    cd ws-scrcpy || exit 1
    # --ignore-scripts skips the iOS/appium postinstall, which is dead weight on
    # Linux; node-pty is the one native module the server needs, so build just that.
    # Deliberate stream settings rather than the player's defaults: the device's own
    # 1080x2400 at 12 Mbit/s and a 30 fps cap. Sharpness comes from not shrinking the
    # picture; the fps cap keeps a software-GPU emulator from turning into a slideshow.
    sed -i -E 's/bitrate: [0-9]+,/bitrate: 12582912,/; s/maxFps: [0-9]+,/maxFps: 30,/' \
        src/app/player/WebCodecsPlayer.ts || true
    npm install --ignore-scripts --no-audit --no-fund >"$OUT/npm-install.log" 2>&1 || say "npm install reported a problem, see npm-install.log"
    npm rebuild node-pty >>"$OUT/npm-install.log" 2>&1 || say "node-pty did not build, see npm-install.log"
    npm run dist >"$OUT/npm-build.log" 2>&1 || { say "streamer build failed, see npm-build.log"; exit 1; }
    cd "$OUT"
fi
cd "$OUT/ws-scrcpy" || exit 1
cat > config.yaml <<YAML
runGoogTracker: true
runApplTracker: false
server:
  - secure: false
    port: 8001
YAML
WS_SCRCPY_CONFIG="$OUT/ws-scrcpy/config.yaml" node dist/index.js >"$OUT/streamer.log" 2>&1 &
STREAMER_PID=$!
cd "$OUT"
# The control rail's buttons land here: real adb, then passed through to the stream.
LIVE_PKG="$PKG" LIVE_IME="$DEFAULT_IME" LIVE_LOG_DIR="$OUT" LIVE_PORT=8000 STREAM_PORT=8001 LIVE_KEY="${LIVE_KEY:-}" node scripts-control.js >"$OUT/control.log" 2>&1 &
CONTROL_PID=$!
say "streamer pid $STREAMER_PID, control pid $CONTROL_PID"

for _ in $(seq 1 40); do
    if curl -sf -o /dev/null http://127.0.0.1:8001/; then break; fi
    sleep 1
done
if ! curl -sf -o /dev/null http://127.0.0.1:8001/; then
    say "the streamer is not answering on :8001; its log follows"
    tail -20 "$OUT/streamer.log"
fi

# ---------------------------------------------------------------- the tunnel
if [ -s "$OUT/tunnel.url" ]; then
    TUNNEL_URL=$(cat "$OUT/tunnel.url")
    TUNNEL_PID=""
    say "reusing the tunnel the workflow opened before boot: $TUNNEL_URL"
else
    say "opening the tunnel"
    curl -sSL -o "$OUT/cloudflared" \
        https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64
    chmod +x "$OUT/cloudflared"
    "$OUT/cloudflared" tunnel --url http://127.0.0.1:8000 --no-autoupdate >"$OUT/tunnel.log" 2>&1 &
    TUNNEL_PID=$!

    for _ in $(seq 1 60); do
        TUNNEL_URL=$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$OUT/tunnel.log" | head -n 1)
        [ -n "$TUNNEL_URL" ] && break
        sleep 1
    done
fi
if [ -z "$TUNNEL_URL" ]; then
    say "no tunnel URL after 60s"
    tail -20 "$OUT/tunnel.log"
    exit 1
fi
say "live at $TUNNEL_URL"

# A quick tunnel prints its hostname before DNS knows it, and for that minute the
# page would show Cloudflare's error page instead of the phone. Hold the session in
# "starting" until the tunnel actually answers, so "live" means reachable.
for _ in $(seq 1 60); do
    if curl -sf -o /dev/null --max-time 5 "$TUNNEL_URL/"; then
        say "tunnel answers"
        break
    fi
    sleep 2
done

REMAINING=$(( deadline - $(date +%s) ))
publish "$(state live)"

# ---------------------------------------------------------------- screen capture
# Every screen the session shows, kept once: a frame is written only when the screen
# actually changes, so the folder holds one picture per distinct screen instead of a
# hundred identical ones. That is what makes a still of each screen possible without
# anyone having to catch the moment live.
mkdir -p "$OUT/frames"
rm -f "$OUT/frames.stop"
( last=""
  n=0
  while [ ! -f "$OUT/frames.stop" ]; do
      if adb exec-out screencap -p > "$OUT/.cur.png" 2>/dev/null && [ -s "$OUT/.cur.png" ]; then
          h=$(md5sum "$OUT/.cur.png" 2>/dev/null | cut -d' ' -f1)
          if [ -n "$h" ] && [ "$h" != "$last" ]; then
              last=$h
              n=$((n+1))
              cp "$OUT/.cur.png" "$OUT/frames/s$(printf %03d "$n")-$(date -u +%H%M%S).png"
          fi
      fi
      sleep 1
  done
  rm -f "$OUT/.cur.png" ) &
CAPTURE_PID=$!
say "keeping a frame each time the screen changes"

# ---------------------------------------------------------------- smoke test
# An optional instrumentation run inside this same emulator. The test APK is
# installed, the login goes where the test looks for it (the app's own private
# cache, written through run-as because nothing else on the device can write
# there), and one test class is run. A skip is not a pass and is said as a skip.
if [ -n "${TEST_APK_URL:-}" ]; then
    say "test apk: downloading"
    if ! curl -sSL --fail -o "$OUT/test.apk" "$(with_bust "$TEST_APK_URL")"; then
        say "could not download the test apk"
        NOTE="test apk: download failed"; publish "$(state live)"
    elif ! adb install -r "$OUT/test.apk" >>"$OUT/test.log" 2>&1; then
        say "could not install the test apk"
        tail -5 "$OUT/test.log"
        NOTE="test apk: install failed"; publish "$(state live)"
    else
        say "test apk installed"
        if [ -n "${TEST_LOGIN_FILE:-}" ] && [ -s "${LOGIN_JSON:-}" ]; then
            if adb shell -T "run-as $PKG sh -c 'umask 077; mkdir -p cache; cat > cache/$TEST_LOGIN_FILE'" < "$LOGIN_JSON"; then
                say "login written into the app's private cache"
            else
                say "could not write the login into the app's cache; the test will skip"
            fi
        fi
        if [ -n "${TEST_CLASS:-}" ] && [ -n "${TEST_PACKAGE:-}" ]; then
            NOTE="running the smoke test"
            publish "$(state live)"
            say "running $TEST_CLASS"
            # The states the test passes through last seconds, so the session
            # photographs the screen itself while the test runs rather than
            # leaving it to whoever happens to be watching the stream.
            adb shell am instrument -w -e class "$TEST_CLASS" \
                "$TEST_PACKAGE/${TEST_RUNNER:-androidx.test.runner.AndroidJUnitRunner}" \
                >"$OUT/instrument.log" 2>&1
            sed 's/^/  | /' "$OUT/instrument.log" | tail -40
            if grep -qiE 'assumption|skipped' "$OUT/instrument.log"; then
                NOTE="smoke test SKIPPED - not a pass"
            elif grep -qE '^OK \(1 test\)' "$OUT/instrument.log"; then
                NOTE="smoke test passed: 1 test"
            else
                NOTE="smoke test FAILED"
            fi
            say "$NOTE"
            publish "$(state live)"
        else
            say "no test selector given; the test apk was installed and not run"
        fi
    fi
fi

# ---------------------------------------------------------------- reinstall loop
install_live_apk() { # the APK at the URL changed; fetch it and swap it in
    say "the APK at that URL changed, fetching it"
    if ! fetch_apk "$OUT/live.apk"; then
        say "download failed"
        return 1
    fi
    local cert
    cert=$(signer_of "$OUT/live.apk")
    if [ -n "$SESSION_SIGNER" ] && [ "$cert" != "$SESSION_SIGNER" ]; then
        say "REFUSED: that APK is signed by ${cert:-nobody}, not by this session's key"
        NOTE="the last APK was refused: signed by a different key"
        publish "$(state live)"
        return 1
    fi
    if adb install -r -d "$OUT/live.apk" >"$OUT/install.log" 2>&1; then
        # A fresh install makes the launcher come forward while the app is being
        # optimised, and a single am start often loses that race on a software-GPU
        # emulator. Start it until its process is actually alive.
        local i
        for i in 1 2 3 4 5; do
            sleep 2
            adb shell input keyevent KEYCODE_WAKEUP >/dev/null 2>&1 || true
            launch_app || true
            sleep 4
            if [ -n "$(adb shell pidof "$PKG" 2>/dev/null | tr -d '\r')" ]; then
                quiet_launcher
                say "installed and relaunched (attempt $i)"
                NOTE="installed a new build $(date -u +%H:%M:%SZ)"
                break
            fi
            say "app not running after attempt $i, retrying"
            NOTE="installed a new build $(date -u +%H:%M:%SZ), relaunch retried"
        done
    else
        say "install failed"
        NOTE="the last install failed"
    fi
    publish "$(state live)"
}

# The URL's own headers are the change signal: no branch, no repository, no build
# system assumed. A cache-busting query on every probe keeps the answer honest.
last_print=$(apk_fingerprint)
say "watching that URL for a new APK"
last_beat=0
while :; do
    now=$(date +%s)
    if [ "$now" -ge "$deadline" ]; then say "time is up"; break; fi

    print=$(apk_fingerprint)
    if [ -n "$print" ] && [ "$print" != "$last_print" ]; then
        install_live_apk || true
        last_print=$(apk_fingerprint)
    fi

    if [ $(( now - last_beat )) -ge 60 ]; then
        REMAINING=$(( deadline - now ))
        publish "$(state live)"
        last_beat=$now
    fi
    sleep 12
done

touch "$OUT/frames.stop"
sleep 2
say "frames kept: $(ls "$OUT/frames" 2>/dev/null | wc -l)"
NOTE="the session ended"
REMAINING=0
publish "$(state ended)"
kill "$STREAMER_PID" "$CONTROL_PID" 2>/dev/null || true
[ -n "${TUNNEL_PID:-}" ] && kill "$TUNNEL_PID" 2>/dev/null || true
say "done"
