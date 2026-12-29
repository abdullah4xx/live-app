// Sits in front of the screen streamer inside a live session.
//
// The tunnel points here, on port 8000. Anything that is not a control call is
// passed straight through to ws-scrcpy on 8001, including the WebSocket upgrade,
// so the stream keeps working exactly as before. The control calls are real adb
// commands against the running emulator, not a UI pretend.

const http = require('http');
const net = require('net');
const { execFile, execFileSync } = require('child_process');
const fs = require('fs');
const crypto = require('crypto');

const PORT = Number(process.env.LIVE_PORT || 8000);
const UPSTREAM = Number(process.env.STREAM_PORT || 8001);
const PKG = process.env.LIVE_PKG || '';

// A session can have more than one device up: the phone it started with and a
// tablet booted when the page asks for one. Every adb call below goes to whichever
// device is showing, which is what the session publishes in its device file.
const DEVICE_FILE = process.env.LIVE_DEVICE_FILE || '/tmp/live/device.json';
const DEVICE_REQUEST = process.env.LIVE_DEVICE_REQUEST || '/tmp/live/device.request';
const FALLBACK_UDID = process.env.LIVE_UDID || 'emulator-5554';

function currentUdid() {
  try {
    const s = JSON.parse(fs.readFileSync(DEVICE_FILE, 'utf8'));
    if (s && typeof s.udid === 'string' && s.udid) return s.udid;
  } catch (e) {
    // No state file yet: the session has not started publishing.
  }
  return FALLBACK_UDID;
}
const DEFAULT_IME = process.env.LIVE_IME || '';
const HELPER_IME = 'com.android.adbkeyboard/.AdbIME';
const LOGFILE = process.env.LIVE_LOG || '/tmp/live-logcat.txt';

// The tunnel is a public address in front of a device with adb on it, so every
// request has to carry the key the worker injects. Without LIVE_KEY there is
// nothing to check against, and the session refuses to start rather than run open.
const LIVE_KEY = process.env.LIVE_KEY || '';
if (LIVE_KEY.length < 16) {
  console.error('LIVE_KEY is required: refusing to start a session without it');
  process.exit(1);
}

function authorised(req) {
  const given = String(req.headers['x-live-key'] || '');
  if (given.length !== LIVE_KEY.length) return false;
  let diff = 0;
  for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ LIVE_KEY.charCodeAt(i);
  return diff === 0;
}

const KEYS = {
  back: 'KEYCODE_BACK',
  home: 'KEYCODE_HOME',
  recents: 'KEYCODE_APP_SWITCH',
  volumedown: 'KEYCODE_VOLUME_DOWN',
  volumeup: 'KEYCODE_VOLUME_UP',
  paste: 'KEYCODE_PASTE',
};

function adb(args, cb) {
  execFile('adb', ['-s', currentUdid()].concat(args), { maxBuffer: 32 * 1024 * 1024, encoding: 'buffer' }, cb);
}

// The phone's own serial, so a flip back does not have to guess it.
const PHONE_UDID = process.env.LIVE_UDID || 'emulator-5554';

function screenOfSync(udid) {
  try {
    const out = execFileSync('adb', ['-s', udid, 'shell', 'wm', 'size'], { encoding: 'utf8', timeout: 6000 });
    const m = /Override size:\s*(\d+)x(\d+)/.exec(out) || /Physical size:\s*(\d+)x(\d+)/.exec(out);
    if (m) return { width: Number(m[1]), height: Number(m[2]) };
  } catch (e) {
    // adb may be busy; the state keeps the size it already had.
  }
  return null;
}

function writeState(obj) {
  const tmp = DEVICE_FILE + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj));
    fs.renameSync(tmp, DEVICE_FILE);
    return true;
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) { /* nothing to clean */ }
    return false;
  }
}

function flipTo(state, udid, name) {
  const next = Object.assign({}, state, {
    current: name,
    udid: udid,
    screen: screenOfSync(udid) || state.screen,
  });
  writeState(next);
}

function json(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

let rotation = 0;

function handleControl(req, res, url) {
  const name = url.searchParams.get('name') || '';

  // What the session is showing right now, straight from the device file the
  // session keeps. The page reads this instead of waiting for the state file on
  // GitHub, so a switch shows up in a second rather than on the next publish.
  if (url.pathname === '/ctl/device' && req.method === 'GET') {
    let state;
    try {
      state = JSON.parse(fs.readFileSync(DEVICE_FILE, 'utf8'));
    } catch (e) {
      return json(res, 503, { ok: false, error: 'no device state yet' }), true;
    }
    // The flip happens here rather than in the session's shell loop. This server is
    // the one process the page talks to and it is never busy installing a build,
    // which is what kept the loop from moving the stream when it should have.
    if (state.wanted && state.wanted !== state.current) {
      if (state.wanted === 'tablet' && state.tablet === 'ready' && state.tablet_udid) {
        flipTo(state, state.tablet_udid, 'tablet');
      } else if (state.wanted === 'phone') {
        flipTo(state, PHONE_UDID, 'phone');
      }
      try {
        state = JSON.parse(fs.readFileSync(DEVICE_FILE, 'utf8'));
      } catch (e) { /* keep what we had */ }
    }
    return json(res, 200, state), true;
  }

  // The page's device switch. It only records what was asked for: the session
  // itself boots the tablet and moves the stream when it is actually ready, so a
  // tap here never leaves the page pointing at a device that is not up.
  if (url.pathname === '/ctl/device') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      let want = '';
      try { want = String(JSON.parse(body || '{}').device || ''); } catch (e) { want = ''; }
      if (want !== 'phone' && want !== 'tablet') {
        return json(res, 400, { ok: false, error: 'unknown device' });
      }
      try {
        fs.writeFileSync(DEVICE_REQUEST, want);
      } catch (e) {
        return json(res, 500, { ok: false, error: 'cannot ask the session for that device' });
      }
      json(res, 200, { ok: true, device: want, showing: currentUdid() });
    });
    return true;
  }

  if (url.pathname === '/ctl/shot') {
    adb(['exec-out', 'screencap', '-p'], (err, out) => {
      if (err || !out || !out.length) return json(res, 500, { ok: false, error: 'screencap failed' });
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      res.end(out);
    });
    return true;
  }

  if (url.pathname === '/ctl/text') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      let text = '';
      try { text = JSON.parse(body || '{}').text || ''; } catch (e) { text = ''; }
      if (!text) return json(res, 400, { ok: false, error: 'no text' });
      // adb's text input carries ASCII only. Arabic goes through a 17 KB helper
      // IME that takes the text over a broadcast: it has to be the active input
      // method to receive it, so it is switched in, used, and switched straight
      // back to the keyboard he was looking at.
      if (/[^\x20-\x7E]/.test(text)) {
        const b64 = Buffer.from(text, 'utf8').toString('base64');
        const restore = (err) => {
          const answer = () => json(res, err ? 500 : 200, { ok: !err, via: 'ime' });
          if (DEFAULT_IME) adb(['shell', 'ime', 'set', DEFAULT_IME], answer);
          else answer();
        };
        adb(['shell', 'ime', 'enable', HELPER_IME], () => {
          adb(['shell', 'ime', 'set', HELPER_IME], () => {
            setTimeout(() => {
              adb(['shell', 'am', 'broadcast', '-a', 'ADB_INPUT_B64', '--es', 'msg', b64], restore);
            }, 400);
          });
        });
        return true;
      }
      const escaped = text.replace(/ /g, '%s').replace(/(["'`$\\])/g, '\\$1');
      adb(['shell', 'input', 'text', escaped], (err) => json(res, err ? 500 : 200, { ok: !err }));
    });
    return true;
  }

  if (url.pathname === '/ctl/key') {
    if (name === 'rotate') {
      rotation = rotation === 0 ? 1 : 0;
      adb(['shell', 'settings', 'put', 'system', 'accelerometer_rotation', '0'], () => {
        adb(['shell', 'settings', 'put', 'system', 'user_rotation', String(rotation)], (err) =>
          json(res, err ? 500 : 200, { ok: !err, rotation }));
      });
      return true;
    }
    const code = KEYS[name];
    if (!code) return json(res, 400, { ok: false, error: 'unknown key' }), true;
    adb(['shell', 'input', 'keyevent', code], (err) => json(res, err ? 500 : 200, { ok: !err }));
    return true;
  }

  // A log on the runner's disk, started before anything goes wrong. The file
  // outlives adb: when the device stops answering, the last lines are still on
  // the box and can be pulled off it instead of guessed at.
  if (url.pathname === '/ctl/log/start') {
    execFile('sh', ['-c', 'command -v adb >/dev/null || { echo "no adb on this runner" >' + LOGFILE + '; exit 9; }; adb logcat -c; nohup adb logcat -v threadtime >' + LOGFILE + ' 2>&1 &'], (err) => {
      if (err) return json(res, 500, { ok: false, error: 'could not start logcat', file: LOGFILE });
      // Only say ok when bytes are actually arriving: an empty file is the failure worth catching here.
      setTimeout(() => {
        fs.stat(LOGFILE, (e, st) => json(res, e ? 500 : 200, { ok: !e && st.size > 0, file: LOGFILE, bytes: e ? 0 : st.size }));
      }, 1200);
    });
    return true;
  }

  if (url.pathname === '/ctl/log') {
    const want = Math.min(Number(url.searchParams.get('lines') || 300), 4000);
    fs.readFile(LOGFILE, 'utf8', (err, data) => {
      if (err) return json(res, 404, { ok: false, error: 'no log file yet' });
      const all = data.replace(/\n$/, '').split('\n');
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(all.slice(Math.max(0, all.length - want)).join('\n'));
    });
    return true;
  }

  // What actually landed on the device. An install that failed silently leaves the
  // old build running, and a screenshot cannot tell the two apart.
  if (url.pathname === '/ctl/version') {
    adb(['shell', 'dumpsys', 'package', PKG], (err, out) => {
      if (err) return json(res, 500, { ok: false, error: 'dumpsys failed' });
      const line = String(out).split('\n').find((l) => l.includes('versionName')) || '';
      json(res, 200, { ok: !!line, pkg: PKG, versionName: line.split('=').pop().trim() });
    });
    return true;
  }

  // Swap the build under test without a new session: fetch the APK, check its
  // SHA-256 if one is given, install it, and hand back what adb actually said.
  if (url.pathname === '/ctl/install') {
    // The build goes onto whichever device is showing; switching devices installs
    // it there too, so a swap never shows an older build.
    const src = url.searchParams.get('url') || '';
    const want = (url.searchParams.get('sha256') || '').toLowerCase();
    if (!src) return json(res, 400, { ok: false, error: 'no url' }), true;
    const target = '/tmp/over-the-top.apk';
    execFile('sh', ['-c', 'curl -sSL --max-time 180 -o ' + target + ' ' + JSON.stringify(src)], (dlErr) => {
      if (dlErr) return json(res, 500, { ok: false, error: 'download failed' });
      const got = crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex');
      if (want && got !== want) {
        return json(res, 400, { ok: false, error: 'sha256 mismatch', want, got });
      }
      execFile('adb', ['install', '-r', '-d', target], { encoding: 'utf8' }, (err, stdout, stderr) => {
        const said = String(stdout || '') + String(stderr || '');
        adb(['shell', 'dumpsys', 'package', PKG], (e2, out2) => {
          const line = e2 ? '' : (String(out2).split('\n').find((l) => l.includes('versionName')) || '');
          json(res, 200, {
            ok: said.includes('Success'),
            said: said.trim().split('\n').slice(-3).join(' | '),
            sha256: got,
            versionName: line.split('=').pop().trim(),
          });
        });
      });
    });
    return true;
  }

  // The reopen test: kill the app for real, then let the launcher start it again.
  // am force-stop is the same thing Android does when a user swipes the app away.
  if (url.pathname === '/ctl/stop' && PKG) {
    adb(['shell', 'am', 'force-stop', PKG], (err) => json(res, err ? 500 : 200, { ok: !err, pkg: PKG }));
    return true;
  }

  if (url.pathname === '/ctl/launch' && PKG) {
    adb(['shell', 'monkey', '-p', PKG, '-c', 'android.intent.category.LAUNCHER', '1'], (err) =>
      json(res, err ? 500 : 200, { ok: !err }));
    return true;
  }

  return false;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (!authorised(req)) return json(res, 401, { ok: false, error: 'locked' });
  if (url.pathname.startsWith('/ctl/')) {
    if (handleControl(req, res, url)) return;
    return json(res, 404, { ok: false, error: 'unknown control' });
  }

  const proxied = http.request(
    { host: '127.0.0.1', port: UPSTREAM, path: req.url, method: req.method, headers: req.headers },
    (up) => {
      res.writeHead(up.statusCode || 502, up.headers);
      up.pipe(res);
    },
  );
  proxied.on('error', () => {
    res.writeHead(502, { 'content-type': 'text/plain' });
    res.end('streamer is not answering');
  });
  req.pipe(proxied);
});

server.on('upgrade', (req, socket, head) => {
  if (!authorised(req)) return socket.destroy();
  const up = net.connect(UPSTREAM, '127.0.0.1', () => {
    const headers = Object.entries(req.headers)
      .map(([k, v]) => `${k}: ${v}`)
      .join('\r\n');
    up.write(`${req.method} ${req.url} HTTP/1.1\r\n${headers}\r\n\r\n`);
    if (head && head.length) up.write(head);
    socket.pipe(up).pipe(socket);
  });
  up.on('error', () => socket.destroy());
  socket.on('error', () => up.destroy());
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`live control on ${PORT}, streaming upstream on ${UPSTREAM}`);
});
