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
# The tablet is a second emulator in the same session, booted the first time the
# page asks for it. Both stay up; the session shows one at a time.
TABLET_UDID=emulator-5556
CUR_UDID=$UDID
CUR_DEVICE=phone
WANTED=phone
TABLET_STATE=off
SCREEN_W=1080
SCREEN_H=2400
SESSION_BRANCH=live-session
MINUTES=${SESSION_MINUTES:-60}
REPO=${GITHUB_REPOSITORY:?}
API=https://api.github.com/repos/$REPO
RAW=https://raw.githubusercontent.com/$REPO
START_URL=${LIVE_START_URL:-https://github.com/$REPO/actions/workflows/session.yml}
OUT=${RUNNER_TEMP:-/tmp}/live
mkdir -p "$OUT"
DEVICE_FILE="$OUT/device.json"
REQUEST_FILE="$OUT/device.request"
rm -f "$REQUEST_FILE"
cp "$(dirname "$0")/live-control.js" "$OUT/scripts-control.js" 2>/dev/null || true

T0=$(date +%s)
say() { echo "[live +$(( $(date +%s) - T0 ))s] $*"; }

# The AOSP launcher (Quickstep) ANRs on this image under a software GPU and puts
# its "isn't responding" dialog straight over the app. Nothing in a session needs
# it while the app is up, so it is stopped; the rail's home button starts it again
# if it is asked for. Background-ANR dialogs are suppressed as well.
quiet_launcher() { # $1 = serial
    local d=$1 home
    home=$(adb -s "$d" shell cmd package resolve-activity --brief \
        -a android.intent.action.MAIN -c android.intent.category.HOME 2>/dev/null \
        | tail -n 1 | cut -d/ -f1 | tr -d '\r')
    adb -s "$d" shell settings put global anr_show_background 0 >/dev/null 2>&1 || true
    [ -n "$home" ] || return 0
    adb -s "$d" shell am force-stop "$home" >/dev/null 2>&1 || true
    say "launcher $home stopped on $d"
}

screen_of() { # $1 = serial; sets SCREEN_W and SCREEN_H from the device itself
    local size
    # An override wins: wm size prints "Physical size: 320x640, Override size:
    # 1280x800" once the session has set a tablet resolution.
    size=$(adb -s "$1" shell wm size 2>/dev/null | tr -d '\r' \
        | awk -F': *' '/Override size/ {print $2; exit} /Physical size/ {print $2}')
    case "$size" in
        [0-9]*x[0-9]*) SCREEN_W=${size%x*}; SCREEN_H=${size#*x}; return 0 ;;
    esac
    return 1
}

write_device_state() { # one file both the page and the control server read
    # The temp file is per process: the tablet's boot writes this file from its own
    # process while the session loop writes it too, and a shared temp name makes one
    # of the two writes lose its file between the redirect and the move.
    local tmp="$DEVICE_FILE.$$.tmp"
    if jq -n --arg current "$CUR_DEVICE" --arg udid "$CUR_UDID" \
        --argjson w "${SCREEN_W:-1080}" --argjson h "${SCREEN_H:-2400}" \
        --arg tablet "$TABLET_STATE" --arg tablet_udid "$TABLET_UDID" \
        --arg wanted "${WANTED:-phone}" \
        '{current: $current, udid: $udid, screen: {width: $w, height: $h},
          tablet: $tablet, tablet_udid: $tablet_udid, wanted: $wanted}' \
        > "$tmp" 2>/dev/null; then
        mv "$tmp" "$DEVICE_FILE" 2>/dev/null || { rm -f "$tmp"; say "device: could not move the state file into place"; }
    else
        rm -f "$tmp"
        say "device: could not write the state file"
    fi
}

read_device_state() {
    [ -s "$DEVICE_FILE" ] || return 0
    CUR_DEVICE=$(jq -r '.current // "phone"' "$DEVICE_FILE" 2>/dev/null || echo phone)
    CUR_UDID=$(jq -r '.udid // "emulator-5554"' "$DEVICE_FILE" 2>/dev/null || echo "$UDID")
    TABLET_STATE=$(jq -r '.tablet // "off"' "$DEVICE_FILE" 2>/dev/null || echo off)
    SCREEN_W=$(jq -r '.screen.width // 1080' "$DEVICE_FILE" 2>/dev/null || echo 1080)
    SCREEN_H=$(jq -r '.screen.height // 2400' "$DEVICE_FILE" 2>/dev/null || echo 2400)
}

sdk_root() {
    printf '%s' "${ANDROID_HOME:-${ANDROID_SDK_ROOT:-/usr/local/lib/android/sdk}}"
}

avdmanager_bin() {
    command -v avdmanager 2>/dev/null && return 0
    local f
    f=$(ls "$(sdk_root)"/cmdline-tools/*/bin/avdmanager 2>/dev/null | head -n 1)
    [ -n "$f" ] && printf '%s' "$f"
}

emulator_bin() {
    command -v emulator 2>/dev/null && return 0
    [ -x "$(sdk_root)/emulator/emulator" ] && printf '%s' "$(sdk_root)/emulator/emulator"
}

tablet_image() { # a system image already on this runner, tablet or not
    local root d rest api tag abi
    root=$(sdk_root)
    d=$(ls -d "$root"/system-images/android-35/*/x86_64 2>/dev/null | head -n 1)
    [ -n "$d" ] || d=$(ls -d "$root"/system-images/*/*/x86_64 2>/dev/null | head -n 1)
    [ -n "$d" ] || return 1
    rest=${d#"$root"/system-images/}
    api=${rest%%/*}; rest=${rest#*/}
    tag=${rest%%/*}; abi=${rest##*/}
    printf 'system-images;%s;%s;%s' "$api" "$tag" "$abi"
}

tablet_profile() { # the first tablet hardware profile this SDK knows
    local list want
    list=$(avdmanager_bin list device -c 2>/dev/null | tr -d '\r')
    [ -n "$list" ] || return 1
    for want in pixel_tablet "Medium Tablet" "Nexus 10" "Nexus 9" "Small Tablet"; do
        if printf '%s\n' "$list" | grep -Fxq "$want"; then printf '%s' "$want"; return 0; fi
    done
    return 1
}

api() {
    # Bounded: a publish that hangs must not stop the session's own loop.
    curl -sS --max-time 25 --retry 2 --retry-delay 1 \
        -H "Authorization: Bearer ${GH_TOKEN:-}" \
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
    local out
    out=$(api -X PUT "$API/contents/session.json" -d "$payload" 2>&1) || true
    case "$out" in
        *'"content"'*) return 0 ;;
        *) say "publish: the contents API did not take the state${out:+ (${out:0:120})}" ;;
    esac
}

now_iso() { date -u +%Y-%m-%dT%H:%M:%SZ; }

state() { # state <status>
    local status=$1
    read_device_state
    jq -n \
        --arg status "$status" \
        --arg udid "$CUR_UDID" \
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
        --arg device "$CUR_DEVICE" \
        --argjson width "${SCREEN_W:-1080}" \
        --argjson height "${SCREEN_H:-2400}" \
        --arg tablet "$TABLET_STATE" \
        '{status: $status, app_name: $app_name, app_package: $app_package, udid: $udid,
          device: $device, screen: {width: $width, height: $height},
          devices: {phone: "ready", tablet: $tablet},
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
    curl -sSL --fail --max-time 180 -o "$1" "$(with_bust "$APK_URL")"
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
adb -s "$UDID" wait-for-device
adb -s "$UDID" shell 'while [ "$(getprop sys.boot_completed)" != "1" ]; do sleep 1; done' >/dev/null 2>&1 || true
say "device booted"

APK="$OUT/app.apk"
say "installing the APK from $APK_URL"
adb -s "$UDID" install -r -d "$APK" >"$OUT/install.log" 2>&1 || true
say "install said: $(tail -n 1 "$OUT/install.log")"
INSTALLED_VERSION=$(adb -s "$UDID" shell dumpsys package "$PKG" 2>/dev/null | grep -m1 versionName | tr -d '\r' | cut -d= -f2)
say "version on the device after install: ${INSTALLED_VERSION:-unknown}"
SESSION_SIGNER=$(signer_of "$APK")
if [ -n "$SESSION_SIGNER" ]; then
    say "this session will only accept APKs signed by $SESSION_SIGNER"
else
    say "no apksigner here; reinstall signature checks are off for this session"
fi

launch_on() { # $1 = serial
    if [ -n "$LAUNCH" ]; then
        adb -s "$1" shell am start -W -n "$LAUNCH" >/dev/null 2>&1
    else
        adb -s "$1" shell monkey -p "$PKG" -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1
    fi
}
launch_app() { launch_on "$CUR_UDID"; }

# Everything a device needs before it can be looked at: the build, the dark system
# bars, the permissions the app asks for at first run, and the launcher out of the
# way so its dialog cannot sit over the app.
prepare_device() { # $1 = serial
    local d=$1
    adb -s "$d" install -r -d "$APK" >"$OUT/install-$d.log" 2>&1 || true
    say "$d install said: $(tail -n 1 "$OUT/install-$d.log")"
    adb -s "$d" shell settings put global stay_on_while_plugged_in 3 >/dev/null 2>&1 || true
    adb -s "$d" shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS >/dev/null 2>&1 || true
    adb -s "$d" shell settings put secure immersive_mode_confirmations confirmed >/dev/null 2>&1 || true
    adb -s "$d" shell settings put global policy_control immersive.navigation=* >/dev/null 2>&1 || true
    adb -s "$d" shell cmd uimode night yes >/dev/null 2>&1 || true
    if [ -s "$OUT/adbkeyboard.apk" ]; then
        adb -s "$d" install -r "$OUT/adbkeyboard.apk" >/dev/null 2>&1 || true
        adb -s "$d" shell ime enable com.android.adbkeyboard/.AdbIME >/dev/null 2>&1 || true
    fi
    adb -s "$d" shell am force-stop "$PKG" >/dev/null 2>&1 || true
    launch_on "$d" || true
    sleep 3
    launch_on "$d" || true
    sleep 2
    quiet_launcher "$d"
    apk_fingerprint > "$OUT/fp-$d" 2>/dev/null || true
}

# The build the URL serves right now, onto a device that is about to be shown, so a
# switch never shows an older build than the one being pushed.
sync_device() { # $1 = serial
    local fp last cert
    fp=$(apk_fingerprint)
    last=$(cat "$OUT/fp-$1" 2>/dev/null || true)
    [ -n "$fp" ] && [ "$fp" = "$last" ] && return 0
    fetch_apk "$OUT/switch.apk" 2>/dev/null || return 0
    cert=$(signer_of "$OUT/switch.apk")
    if [ -n "$SESSION_SIGNER" ] && [ "$cert" != "$SESSION_SIGNER" ]; then
        say "switch: that APK is signed by ${cert:-nobody}, not this session's key; keeping what is installed"
        return 0
    fi
    if adb -s "$1" install -r -d "$OUT/switch.apk" >"$OUT/switch-install.log" 2>&1; then
        say "switch: installed the current build on $1"
        printf '%s' "$fp" > "$OUT/fp-$1"
        launch_on "$1" || true
    else
        say "switch: install failed on $1"
    fi
}

prepare_device "$UDID"
say "system bars set, app relaunched"

# Save a quickboot snapshot of the prepared device, so the next session starts from
# a phone that is already booted with the app on it instead of cold-booting Android.
# Only when there is none yet: the emulator keeps the one it loaded, and the AVD is
# restored from the cache as it was, so re-saving would only freeze the screen for
# nothing. Best effort, in the background, and it can never fail the session.
if ! adb -s "$UDID" emu avd snapshot list 2>/dev/null | grep -q 'default_boot'; then
    ( adb -s "$UDID" emu avd snapshot save default_boot >"$OUT/snapshot.log" 2>&1 \
        && say "quickboot snapshot saved" \
        || say "quickboot snapshot not saved" ) &
fi
screen_of "$UDID" || true
write_device_state

# adb cannot type non-ASCII and Android 15 blocks a background process from writing
# the clipboard, so Arabic rides a 17 KB helper IME that takes text over a
# broadcast. It is only switched in while a message is being sent.
DEFAULT_IME=$(adb -s "$UDID" shell settings get secure default_input_method 2>/dev/null | tr -d '\r')
say "keyboard in use: ${DEFAULT_IME:-unknown}"
curl -sSL -o "$OUT/adbkeyboard.apk" \
    https://raw.githubusercontent.com/senzhk/ADBKeyBoard/master/ADBKeyboard.apk 2>/dev/null || true
if [ -s "$OUT/adbkeyboard.apk" ] && adb install -r "$OUT/adbkeyboard.apk" >/dev/null 2>&1; then
    adb -s "$UDID" shell ime enable com.android.adbkeyboard/.AdbIME >/dev/null 2>&1 || true
    say "typing helper installed"
else
    say "typing helper did not install; non-ASCII typing stays off"
fi

# ---------------------------------------------------------------- the tablet
# A second emulator, booted the first time the page asks for one and then left
# running for the rest of the session. The phone is untouched while it boots.
boot_tablet() {
    local img prof avd=live_tablet avdman emu i booted=""
    TABLET_STATE=starting
    write_device_state
    say "tablet: starting"
    avdman=$(avdmanager_bin)
    emu=$(emulator_bin)
    if [ -z "$avdman" ] || [ -z "$emu" ]; then
        say "tablet: this runner has no avdmanager or emulator"
        TABLET_STATE=failed; write_device_state
        NOTE="the tablet is not available on this runner"; publish "$(state live)"
        return 1
    fi
    img=$(tablet_image)
    if [ -z "$img" ]; then
        say "tablet: no system image on this runner to build it from"
        TABLET_STATE=failed; write_device_state
        NOTE="the tablet has no system image on this runner"; publish "$(state live)"
        return 1
    fi
    prof=$(tablet_profile) || prof=""
    if "$avdman" list avd 2>/dev/null | grep -q "Name: $avd$"; then
        say "tablet: reusing the AVD this runner already has"
    else
        say "tablet: making $avd from $img${prof:+ on $prof}"
        if ! echo no | "$avdman" create avd -n "$avd" -k "$img" ${prof:+-d "$prof"} --force \
                >>"$OUT/tablet-avd.log" 2>&1; then
            say "tablet: avdmanager refused; its last lines follow"
            tail -n 8 "$OUT/tablet-avd.log"
            TABLET_STATE=failed; write_device_state
            NOTE="the tablet could not be made on this runner"; publish "$(state live)"
            return 1
        fi
    fi
    nohup "$emu" -avd "$avd" -port 5556 -no-window -no-audio -no-boot-anim -no-snapshot \
        -gpu swiftshader_indirect -cores 2 -memory 3072 >>"$OUT/tablet-emulator.log" 2>&1 &
    say "tablet: booting as $TABLET_UDID"
    timeout 240 adb -s "$TABLET_UDID" wait-for-device >/dev/null 2>&1 || true
    for i in $(seq 1 150); do
        booted=$(adb -s "$TABLET_UDID" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')
        [ "$booted" = "1" ] && break
        sleep 2
    done
    if [ "$booted" != "1" ]; then
        say "tablet: it did not finish booting in five minutes"
        tail -n 12 "$OUT/tablet-emulator.log"
        TABLET_STATE=failed; write_device_state
        NOTE="the tablet did not boot"; publish "$(state live)"
        return 1
    fi
    say "tablet: booted"
    # A real tablet bucket: 1280x800 at 160 dpi is 800dp wide, the classic 10-inch
    # tablet layout, and it stays light enough to run on a software GPU. An AVD the
    # SDK makes without a device profile comes up 320x640, which is a phone.
    adb -s "$TABLET_UDID" shell wm size 1280x800 >/dev/null 2>&1 || true
    adb -s "$TABLET_UDID" shell wm density 160 >/dev/null 2>&1 || true
    say "tablet: screen set to 1280x800 at 160 dpi"
    if fetch_apk "$OUT/tablet.apk" 2>/dev/null; then APK="$OUT/tablet.apk"; fi
    prepare_device "$TABLET_UDID"
    TABLET_STATE=ready
    write_device_state
    NOTE="the tablet is ready"
    publish "$(state live)"
    say "tablet: ready to show"
    # If the page is still asking for the tablet, move the stream onto it here: the
    # boot's own process does the flip, so it does not wait behind the session loop
    # (which can be busy installing a build for minutes).
    if [ "$(jq -r '.wanted // "phone"' "$DEVICE_FILE" 2>/dev/null)" = "tablet" ]; then
        CUR_DEVICE=tablet
        CUR_UDID=$TABLET_UDID
        screen_of "$TABLET_UDID" || true
        write_device_state
        say "tablet: showing it"
        NOTE="now showing the tablet"
        publish "$(state live)"
    fi
}

# What the page asked for, read from the request the control server leaves behind.
apply_device_choice() {
    [ -s "$REQUEST_FILE" ] || return 0
    local want
    want=$(tr -d '\r\n' < "$REQUEST_FILE" 2>/dev/null || true)
    rm -f "$REQUEST_FILE"
    case "$want" in phone|tablet) ;; *) return 0 ;; esac
    [ "$want" = "$WANTED" ] && return 0
    WANTED=$want
    say "device: the page asked for the $want"
    if [ "$want" = "tablet" ] && [ "$TABLET_STATE" = "off" ]; then
        TABLET_STATE=starting
        write_device_state
        # The boot goes first: it writes the device state itself, so the page learns
        # what is happening even if the publish below is slow.
        ( boot_tablet >>"$OUT/tablet.log" 2>&1 ) &
        NOTE="booting the tablet"
        publish "$(state live)"
    fi
}

# Move the stream to the device that was asked for, once it can actually be shown.
switch_if_ready() {
    [ "$WANTED" = "$CUR_DEVICE" ] && return 0
    case "$WANTED" in
      tablet)
        [ "$TABLET_STATE" = "ready" ] || return 0
        say "device: showing the tablet"
        CUR_DEVICE=tablet
        CUR_UDID=$TABLET_UDID
        screen_of "$TABLET_UDID" || true
        sync_device "$TABLET_UDID"
        write_device_state
        NOTE="now showing the tablet"
        publish "$(state live)"
        ;;
      phone)
        say "device: showing the phone"
        CUR_DEVICE=phone
        CUR_UDID=$UDID
        screen_of "$UDID" || true
        sync_device "$UDID"
        write_device_state
        NOTE="now showing the phone"
        publish "$(state live)"
        ;;
    esac
}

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
LIVE_PKG="$PKG" LIVE_IME="$DEFAULT_IME" LIVE_LOG_DIR="$OUT" LIVE_PORT=8000 STREAM_PORT=8001 LIVE_KEY="${LIVE_KEY:-}" \
    LIVE_UDID="$UDID" LIVE_DEVICE_FILE="$DEVICE_FILE" LIVE_DEVICE_REQUEST="$REQUEST_FILE" \
    node scripts-control.js >"$OUT/control.log" 2>&1 &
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
      read_device_state
      if adb -s "$CUR_UDID" exec-out screencap -p > "$OUT/.cur.png" 2>/dev/null && [ -s "$OUT/.cur.png" ]; then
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
    elif ! adb -s "$CUR_UDID" install -r "$OUT/test.apk" >>"$OUT/test.log" 2>&1; then
        say "could not install the test apk"
        tail -5 "$OUT/test.log"
        NOTE="test apk: install failed"; publish "$(state live)"
    else
        say "test apk installed"
        if [ -n "${TEST_LOGIN_FILE:-}" ] && [ -s "${LOGIN_JSON:-}" ]; then
            if adb -s "$CUR_UDID" shell -T "run-as $PKG sh -c 'umask 077; mkdir -p cache; cat > cache/$TEST_LOGIN_FILE'" < "$LOGIN_JSON"; then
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
            adb -s "$CUR_UDID" shell am instrument -w -e class "$TEST_CLASS" \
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
    if adb -s "$CUR_UDID" install -r -d "$OUT/live.apk" >"$OUT/install.log" 2>&1; then
        # A fresh install makes the launcher come forward while the app is being
        # optimised, and a single am start often loses that race on a software-GPU
        # emulator. Start it until its process is actually alive.
        local i
        for i in 1 2 3 4 5; do
            sleep 2
            adb -s "$CUR_UDID" shell input keyevent KEYCODE_WAKEUP >/dev/null 2>&1 || true
            launch_app || true
            sleep 4
            if [ -n "$(adb -s "$CUR_UDID" shell pidof "$PKG" 2>/dev/null | tr -d '\r')" ]; then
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

    # The device file is the truth: the tablet's boot writes it from a subshell,
    # so the loop has to re-read it before deciding anything.
    read_device_state
    apply_device_choice
    switch_if_ready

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
