// Deployed by .github/workflows/release.yml on every push that touches this file.
// Live App: the phone frame page, and nothing else.
//
// It shows whichever app a session is running. Nothing here names an app: the page
// chrome says Live App, and the state it reads is generic (which app, which build,
// when it started, when it ends). The one thing it must be told is where sessions
// publish their state, which is a Worker variable, not a hardcoded repository:
//   STATE_REPO   owner/name of the repository that publishes session.json
//   STATE_BRANCH branch its session workflow writes that file to
// A second app is another publisher of the same shape, not a rewrite.

const START_HINT = 'the repository that publishes sessions';

// A session is a whole machine behind a public tunnel: a screen, a keyboard,
// an adb shell. Nothing here answers without LIVE_KEY. The key arrives once, in
// the query string or the unlock form, and stays in an HttpOnly cookie from then
// on. Every proxied request carries it on to the tunnel as x-live-key, so the
// tunnel itself refuses anything that did not come through this worker.
const COOKIE = 'live_key';
const COOKIE_MAX_AGE = 30 * 24 * 60 * 60;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const key = keyOf(env);
    if (!key) {
      return new Response('LIVE_KEY is not set on this worker', {
        status: 503,
        headers: { 'cache-control': 'no-store' },
      });
    }

    if (url.pathname === '/' || url.pathname === '/index.html') {
      if (request.method === 'POST') {
        const form = await request.formData().catch(() => null);
        const given = form ? String(form.get('key') || '') : '';
        if (!same(given, key)) return unlock();
        return new Response(null, {
          status: 303,
          headers: { location: '/', 'set-cookie': cookieHeader(key, COOKIE_MAX_AGE), 'cache-control': 'no-store' },
        });
      }
      if (!allowed(request, url, key)) return unlock();
      // A key that arrived in the query string moves into the cookie and out of
      // the address bar, so it stops travelling in URLs and browser history.
      if (url.searchParams.has('key')) {
        return new Response(null, {
          status: 303,
          headers: { location: '/', 'set-cookie': cookieHeader(key, COOKIE_MAX_AGE), 'cache-control': 'no-store' },
        });
      }
      const startUrl = (env && env.START_URL) || '';
      return new Response(PAGE.replace('__START_URL__', startUrl.replace(/"/g, '%22')), {
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
      });
    }

    if (url.pathname === '/lock') {
      return new Response(null, {
        status: 303,
        headers: { location: '/', 'set-cookie': cookieHeader('', 0), 'cache-control': 'no-store' },
      });
    }

    if (!allowed(request, url, key)) {
      return new Response(JSON.stringify({ error: 'locked' }), {
        status: 401,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      });
    }

    if (url.pathname === '/state') {
      // The page builds the stream address from the tunnel's host, so the host has
      // to reach it. Nothing here answers without LIVE_KEY, so the address only
      // ever reaches a browser that already opened the page.
      const s = await state(env);
      return new Response(JSON.stringify(s), {
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      });
    }

    return proxy(request, url, env, key);
  },
};

function keyOf(env) {
  const key = env && env.LIVE_KEY;
  return typeof key === 'string' && key.length >= 16 ? key : '';
}

function same(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function cookieHeader(value, maxAge) {
  return `${COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;
}

function allowed(request, url, key) {
  if (same(url.searchParams.get('key') || '', key)) return true;
  const cookie = (request.headers.get('cookie') || '')
    .split(/;\s*/)
    .find((part) => part.startsWith(COOKIE + '='));
  if (cookie && same(cookie.slice(COOKIE.length + 1), key)) return true;
  return same(request.headers.get('x-live-key') || '', key);
}

function unlock() {
  return new Response(UNLOCK, {
    status: 401,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    },
  });
}

const UNLOCK = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>Live App</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #1a1a1b; color: #e9e9ea; font: 14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  form { display: grid; gap: 12px; width: min(86vw, 320px); }
  h1 { margin: 0 0 4px; font-size: 16px; font-weight: 600; }
  p { margin: 0; color: #8c8c90; font-size: 12.5px; }
  input { padding: 12px 14px; border-radius: 10px; border: 1px solid #34343a; background: #1f1f22; color: #eee; font-size: 14px; }
  button { padding: 12px 14px; border-radius: 10px; border: 0; background: #f2f2f3; color: #101011; font-weight: 600; font-size: 14px; cursor: pointer; }
</style>
</head>
<body>
<form method="post" action="/">
  <h1>Live App</h1>
  <p>Enter the control key to open the session.</p>
  <input type="password" name="key" autocomplete="current-password" autofocus required>
  <button type="submit">Open</button>
</form>
</body>
</html>`;

function source(env) {
  const repo = (env && env.STATE_REPO) || '';
  const branch = (env && env.STATE_BRANCH) || 'live-session';
  return { repo, branch };
}

// The state file is rewritten every minute, so it cannot be read through the plain
// branch URL: raw.githubusercontent serves a branch file from cache for minutes, and
// that cache is what a page watching a boot would be stuck behind. So read the
// branch's newest commit from its public atom feed (fresh, no token) and then the
// file at that commit's sha, a URL nobody has cached. If GitHub throttles the feed,
// fall back to the branch file and keep the last state that read cleanly.
let lastGood = { at: 0, value: null };
let memo = { at: 0, value: null };

async function newestCommit(repo, branch) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const feed = await fetch(`https://github.com/${repo}/commits/${branch}.atom`, {
      headers: {
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
        'cache-control': 'no-cache',
        accept: 'application/atom+xml,application/xml,text/xml',
      },
    });
    // No session branch yet is a normal state for a repo that has never run one.
    if (feed.status === 404) return { none: true };
    if (feed.ok) {
      const xml = await feed.text();
      // The feed is cached for a minute and edge nodes disagree, so pick the newest
      // entry by its own timestamp rather than trusting the first one in the document.
      let newest = null;
      for (const block of xml.split('<entry>').slice(1)) {
        const sha = block.match(/Grit::Commit\/([0-9a-f]{40})/);
        const when = block.match(/<updated>([^<]+)<\/updated>/);
        if (!sha) continue;
        const at = when ? Date.parse(when[1]) : 0;
        if (!newest || at > newest.at) newest = { sha: sha[1], at };
      }
      return newest ? { sha: newest.sha } : { none: true };
    }
    if (attempt === 0) await new Promise((r) => setTimeout(r, 250));
    else return { failed: `atom ${feed.status}` };
  }
  return { failed: 'atom' };
}

async function readState(env) {
  const { repo, branch } = source(env);
  if (!repo) return { status: 'idle' };
  let failure = null;

  const head = await newestCommit(repo, branch);
  if (head.none) return { status: 'idle' };
  if (head.sha) {
    const res = await fetch(`https://raw.githubusercontent.com/${repo}/${head.sha}/session.json`, {
      headers: { 'user-agent': 'live-app', 'cache-control': 'no-cache' },
    });
    if (res.ok) return await res.json();
    if (res.status === 404) return { status: 'idle' };
    failure = new Error(`raw ${res.status}`);
  } else {
    failure = new Error(head.failed || 'feed');
  }

  // Feed unavailable: the branch file may be a few minutes old, but it is the only
  // read left, and a few minutes of lag beats a page that says nothing is running.
  const res = await fetch(`https://raw.githubusercontent.com/${repo}/${branch}/session.json?cb=${Date.now()}`, {
    headers: { 'user-agent': 'live-app', 'cache-control': 'no-cache' },
  });
  if (res.ok) {
    const s = await res.json();
    return { ...s, lagging: true };
  }
  if (res.status === 404) return { status: 'idle' };
  throw failure || new Error(`raw ${res.status}`);
}

async function state(env) {
  // One read per few seconds per isolate: the page polls faster than the state changes,
  // and the feed is what GitHub throttles.
  if (memo.value && Date.now() - memo.at < 4000) return memo.value;
  let value;
  try {
    value = await readState(env);
    lastGood = { at: Date.now(), value };
  } catch (e) {
    const age = Date.now() - lastGood.at;
    value = lastGood.value && age < 120000
      ? { ...lastGood.value, stale: Math.round(age / 1000) }
      : { status: 'unknown', error: String(e && e.message ? e.message : e) };
  }
  memo = { at: Date.now(), value };
  return value;
}

async function proxy(request, url, env, key) {
  const s = await state(env);
  const live = s.status === 'live' && s.tunnel && s.tunnel.startsWith('https://');
  if (!live) return new Response('no session is running', { status: 503 });

  // The app's own HTML links its assets relatively, so the /live prefix has to come
  // off every path it asks for, not only the document.
  let path = url.pathname;
  if (path === '/live' || path === '/live/') path = '/';
  else if (path.startsWith('/live/')) path = path.slice(5);

  const dest = s.tunnel.replace(/\/$/, '') + path + url.search;
  // The control layer behind the tunnel checks this header, so a request that
  // reaches the tunnel directly, without coming through here, is refused.
  const proxied = new Request(dest, request);
  proxied.headers.set('x-live-key', key);
  const res = await fetch(proxied);

  const type = res.headers.get('content-type') || '';
  if (type.includes('text/html')) {
    const html = await res.text();
    return new Response(html.replace('</head>', TUNNEL_HTML_FIX + '</head>'), {
      status: res.status,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  // A websocket upgrade has to go back untouched.
  if (res.status === 101 || res.webSocket) return res;
  // Nothing here may be cached at the edge: a 404 from before the session started
  // must not stick around once it is running.
  const out = new Response(res.body, res);
  out.headers.set('cache-control', 'no-store');
  return out;
}

const TUNNEL_HTML_FIX =
  '<style>.control-buttons-list,.control-wrapper{display:none!important}</style>';

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#1a1a1b">
<title>Live App</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  html, body { height: 100%; }
  body {
    margin: 0;
    background: #1a1a1b;
    color: #e9e9ea;
    font: 14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 14px;
    padding: 20px;
    -webkit-font-smoothing: antialiased;
  }
  .phone {
    width: min(92vw, 430px);
    height: min(88vh, 900px);
    border-radius: 40px;
    background: #050506;
    padding: 9px;
    box-shadow: 0 34px 90px rgba(0,0,0,.62), 0 0 0 1px #343436 inset, 0 0 0 1px rgba(255,255,255,.04);
    flex: none;
  }
  .screen {
    position: relative;
    width: 100%;
    height: 100%;
    border-radius: 32px;
    overflow: hidden;
    background: #000;
  }
  /* The tablet: same frame, its own proportions. Width follows the height it has
     room for, so a wide device never pushes the rail off the page. */
  .phone.wide {
    width: min(88vw, calc(84vh * var(--ar, 1.6)), 1180px);
    height: auto;
    aspect-ratio: var(--ar, 1.6);
    border-radius: 26px;
    padding: 11px;
  }
  .phone.wide .screen { border-radius: 17px; }
  iframe { display: block; width: 100%; height: 100%; border: 0; background: #000; }
  .idle {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 14px;
    padding: 34px;
    text-align: center;
  }
  .idle h1 { margin: 0; font-size: 16px; font-weight: 600; letter-spacing: .01em; }
  .idle p { margin: 0; color: #8c8c90; font-size: 13px; max-width: 22ch; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: #6a6a6e; }
  .dot.live { background: #35c759; box-shadow: 0 0 0 4px rgba(53,199,89,.16); }
  .dot.wait { background: #d9a441; animation: pulse 1.4s ease-in-out infinite; }
  @keyframes pulse { 50% { opacity: .35; } }
  a.start {
    display: inline-block;
    margin-top: 4px;
    padding: 11px 20px;
    border-radius: 999px;
    background: #f2f2f3;
    color: #101011;
    font-weight: 600;
    text-decoration: none;
    font-size: 13px;
  }
  a.start:active { background: #d6d6d8; }
  .caption {
    display: flex;
    align-items: center;
    gap: 9px;
    color: #8c8c90;
    font-size: 12.5px;
    letter-spacing: .01em;
    min-height: 20px;
  }
  .caption a { color: #b9b9bd; }
  .caption .sep { color: #4a4a4e; }

  .devices {
    display: none;
    gap: 4px;
    padding: 4px;
    border-radius: 999px;
    border: 1px solid #2f2f31;
    background: #1f1f22;
  }
  .devices.on { display: flex; }
  .devices button {
    padding: 7px 15px;
    border: 0;
    border-radius: 999px;
    background: transparent;
    color: #8c8c90;
    font: inherit;
    font-size: 12.5px;
    font-weight: 600;
    cursor: pointer;
    transition: background .12s ease, color .12s ease;
  }
  .devices button:hover { color: #d7d7da; }
  .devices button[aria-pressed="true"] { background: #2c2c2f; color: #fff; }
  .devices button.waiting { color: #d9a441; }

  .stage { display: flex; align-items: center; gap: 22px; }
  .rail { display: none; flex-direction: column; gap: 10px; }
  .rail.on { display: flex; }
  .rail button {
    width: 44px; height: 44px; border-radius: 50%;
    border: 1px solid #2f2f31; background: #232325; color: #d7d7da;
    display: grid; place-items: center; cursor: pointer; padding: 0;
    transition: background .12s ease, transform .08s ease;
  }
  .rail button:hover { background: #2c2c2f; color: #fff; }
  .rail button:active { transform: scale(.94); }
  .rail svg { width: 18px; height: 18px; stroke: currentColor; fill: none;
    stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
  .typing { display: none; align-items: center; gap: 8px; }
  .typing.on { display: flex; }
  .typing input {
    width: min(70vw, 420px); padding: 10px 14px; border-radius: 999px;
    border: 1px solid #34343a; background: #1f1f22; color: #eee; font-size: 13px;
  }
  @media (max-width: 720px) {
    .stage { flex-direction: column; }
    .rail { flex-direction: row; }
  }
  @media (max-width: 560px) {
    body { padding: 0; gap: 0; justify-content: flex-start; }
    .phone {
      width: 100vw;
      height: 100dvh;
      border-radius: 0;
      padding: 0;
      box-shadow: none;
    }
    .screen { border-radius: 0; }
    .caption {
      position: fixed;
      left: 0; right: 0; bottom: 0;
      justify-content: center;
      padding: 7px 10px calc(7px + env(safe-area-inset-bottom));
      background: linear-gradient(to top, rgba(10,10,11,.92), rgba(10,10,11,0));
      font-size: 11.5px;
      pointer-events: none;
    }
    .caption a { pointer-events: auto; }
  }
</style>
</head>
<body>
  <div class="devices" id="devices">
    <button data-device="phone" aria-pressed="true">Phone</button>
    <button data-device="tablet" aria-pressed="false">Tablet</button>
  </div>
  <div class="stage">
  <div class="phone" id="frame">
    <div class="screen" id="screen">
      <div class="idle" id="idle">
        <span class="dot" id="dot"></span>
        <h1 id="title">Checking…</h1>
        <p id="text"></p>
        <a class="start" id="start" href="#" target="_blank" rel="noopener">Start a session</a>
      </div>
    </div>
  </div>
  <div class="rail" id="rail">
    <button data-key="back" title="Back"><svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg></button>
    <button data-key="home" title="Home"><svg viewBox="0 0 24 24"><path d="M4 11l8-7 8 7"/><path d="M6 10v9h12v-9"/></svg></button>
    <button data-key="recents" title="Recent apps"><svg viewBox="0 0 24 24"><rect x="5" y="6" width="14" height="12" rx="2"/></svg></button>
    <button data-key="rotate" title="Rotate"><svg viewBox="0 0 24 24"><path d="M4 12a8 8 0 1 1 2.6 5.9"/><path d="M4 19v-5h5"/></svg></button>
    <button data-key="volumedown" title="Volume down"><svg viewBox="0 0 24 24"><path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M17 9v6"/></svg></button>
    <button data-key="volumeup" title="Volume up"><svg viewBox="0 0 24 24"><path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M17 9v6"/><path d="M14.5 12h5"/></svg></button>
    <button id="shot" title="Save a screenshot"><svg viewBox="0 0 24 24"><path d="M4 8h3l1.5-2h7L17 8h3v11H4z"/><circle cx="12" cy="13" r="3.2"/></svg></button>
    <button id="kbd" title="Type into the phone"><svg viewBox="0 0 24 24"><rect x="3" y="7" width="18" height="11" rx="2"/><path d="M7 11h.01M11 11h.01M15 11h.01M7 14h10"/></svg></button>
  </div>
  </div>
  <div class="typing" id="typing">
    <input id="typingInput" type="text" placeholder="Type and press Enter" autocomplete="off">
  </div>
  <div class="caption" id="caption"></div>

<script>
(function () {
  var screen = document.getElementById('screen');
  var idle = document.getElementById('idle');
  var dot = document.getElementById('dot');
  var title = document.getElementById('title');
  var text = document.getElementById('text');
  var start = document.getElementById('start');
  var caption = document.getElementById('caption');
  var frame = null;
  var frameSrc = '';
  var startUrl = '__START_URL__' || null;


  var rail = document.getElementById('rail');
  var typing = document.getElementById('typing');
  var typingInput = document.getElementById('typingInput');
  var liveTunnel = '';
  var liveDevice = null;
  var frameEl = document.getElementById('frame');
  var devices = document.getElementById('devices');
  var wanted = null;

  // The device switch. It only asks: the session boots the tablet and moves the
  // stream itself, so the page follows the session rather than guessing.
  devices.addEventListener('click', function (e) {
    var btn = e.target.closest('button');
    if (!btn) return;
    var want = btn.getAttribute('data-device');
    if (!want) return;
    wanted = want;
    paintDevices(want, null);
    ctl('/ctl/device', { device: want }).catch(function () {});
  });

  function paintDevices(showing, tablet) {
    var btns = devices.querySelectorAll('button');
    for (var i = 0; i < btns.length; i++) {
      var name = btns[i].getAttribute('data-device');
      btns[i].setAttribute('aria-pressed', name === showing ? 'true' : 'false');
      btns[i].classList.toggle('waiting', name === 'tablet' && tablet === 'starting' && name !== showing);
    }
  }

  function shapeFor(s) {
    var dev = s.device === 'tablet' ? 'tablet' : 'phone';
    var w = s.screen && Number(s.screen.width);
    var h = s.screen && Number(s.screen.height);
    if (!w || !h) {
      if (dev === 'tablet') { w = 2560; h = 1600; } else { w = 1080; h = 2400; }
    }
    return { dev: dev, ar: w / h };
  }

  function showShape(s) {
    var shape = shapeFor(s);
    frameEl.style.setProperty('--ar', String(shape.ar));
    frameEl.classList.toggle('wide', shape.ar > 1);
    return shape;
  }

  function ctl(path, body) {
    return fetch(path, {
      method: 'POST',
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined
    });
  }

  rail.addEventListener('click', function (e) {
    var btn = e.target.closest('button');
    if (!btn) return;
    var key = btn.getAttribute('data-key');
    if (key) ctl('/ctl/key?name=' + encodeURIComponent(key)).catch(function () {});
  });

  document.getElementById('shot').addEventListener('click', function () {
    fetch('/ctl/shot', { method: 'POST' })
      .then(function (r) { if (!r.ok) throw new Error('shot'); return r.blob(); })
      .then(function (blob) {
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'live-app-' + new Date().toISOString().replace(/[:.]/g, '-') + '.png';
        a.click();
        setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
      })
      .catch(function () {});
  });

  document.getElementById('kbd').addEventListener('click', function () {
    typing.classList.toggle('on');
    if (typing.classList.contains('on')) typingInput.focus();
  });

  // Typing goes through the streamer's own panel inside the frame. Its text
  // channel types straight into the app but silently drops anything outside
  // ASCII, so Arabic (or anything else non-ASCII) rides the device clipboard
  // and a paste key instead. adb's text input is the last resort, and it only
  // ever takes ASCII.
  function streamerPanel() {
    try {
      var d = frame && frame.contentDocument;
      if (!d) return null;
      var ta = d.querySelector('.more-box textarea.text-area');
      if (!ta) return null;
      var byName = {};
      var btns = d.querySelectorAll('.more-box button');
      for (var i = 0; i < btns.length; i++) byName[btns[i].textContent.trim()] = btns[i];
      return { ta: ta, byName: byName };
    } catch (e) { return null; }
  }

  function sendText(text) {
    var panel = streamerPanel();
    if (panel) {
      if (!/[^\x20-\x7E]/.test(text) && panel.byName['Send as keys']) {
        panel.ta.value = text;
        panel.byName['Send as keys'].click();
        return Promise.resolve();
      }
    }
    return ctl('/ctl/text', { text: text });
  }

  typingInput.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter') return;
    var text = typingInput.value;
    if (!text) return;
    sendText(text).then(function () { typingInput.value = ''; }).catch(function () {});
  });

  function showIdle(kind, heading, body, linkText) {
    if (frame) { frame.remove(); frame = null; frameSrc = ''; }
    idle.style.display = 'flex';
    dot.className = 'dot' + (kind === 'live' ? ' live' : kind === 'wait' ? ' wait' : '');
    title.textContent = heading;
    text.textContent = body || '';
    if (startUrl) {
      start.style.display = '';
      start.textContent = linkText;
      start.href = startUrl;
    } else {
      start.style.display = 'none';
    }
  }

  function streamUrl(s) {
    var udid = s.udid || 'emulator-5554';
    // The stream socket goes back through this worker, not straight to the tunnel:
    // the session's control layer refuses a connection that did not come through
    // here, and only this worker can add the key it checks.
    var wsProto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    var ws = wsProto + location.host + '/live/?action=proxy-adb&remote=tcp%3A8886&udid=' + udid;
    var q = new URLSearchParams({
      action: 'stream',
      udid: udid,
      player: 'webcodecs',
      ws: ws,
      fitToScreen: 'true'
    });
    return '/live/#!' + q.toString();
  }

  function showStream(src) {
    idle.style.display = 'none';
    if (frameSrc === src && frame) return;
    if (frame) frame.remove();
    frame = document.createElement('iframe');
    frame.src = src;
    frame.setAttribute('allow', 'fullscreen; clipboard-write');
    frame.setAttribute('title', 'Live screen');
    screen.appendChild(frame);
    frameSrc = src;
  }

  function mins(seconds) {
    if (!seconds || seconds <= 0) return '0 min left';
    var m = Math.round(seconds / 60);
    return m <= 1 ? 'less than a minute left' : m + ' min left';
  }

  function ageOf(iso) {
    var t = Date.parse(iso);
    if (isNaN(t)) return Infinity;
    return (Date.now() - t) / 1000;
  }

  function render(s) {
    var status = s.status || 'idle';
    var fresh = ageOf(s.heartbeat) < 90;
    if (s.start_url) startUrl = s.start_url;
    var shape = showShape(s);
    var tablet = (s.devices && s.devices.tablet) || 'off';
    if (wanted && wanted === shape.dev) wanted = null;
    devices.classList.toggle('on', status === 'live' && fresh);
    paintDevices(wanted || shape.dev, tablet);

    if (status === 'live' && s.tunnel && fresh) {
      liveTunnel = s.tunnel;
      rail.classList.add('on');
      showStream(streamUrl(s));
      caption.innerHTML = '<span class="dot live"></span><span>live</span>' +
        (s.build ? '<span class="sep">·</span><span>build ' + s.build + '</span>' : '') +
        '<span class="sep">·</span><span>' + mins(s.remaining_s) + '</span>' +
        (tablet === 'starting' ? '<span class="sep">·</span><span>tablet starting</span>' : '') +
        (tablet === 'failed' ? '<span class="sep">·</span><span>tablet failed</span>' : '') +
        (startUrl ? '<span class="sep">·</span><a href="' + startUrl + '" target="_blank" rel="noopener">stop</a>' : '');
      return;
    }

    if (status === 'starting' && fresh) {
      rail.classList.remove('on');
      typing.classList.remove('on');
      showIdle('wait', 'Starting the emulator', 'It boots in about three minutes. This page follows it on its own.', 'Open the run');
      caption.innerHTML = '<span class="dot wait"></span><span>starting…</span>';
      return;
    }

    if (status === 'live' && !fresh) {
      rail.classList.remove('on');
      typing.classList.remove('on');
      showIdle('', 'Nothing is running', 'The last session stopped without saying goodbye. Start a new one.', 'Start a session');
      caption.innerHTML = '<span class="dot"></span><span>session ended</span>';
      return;
    }

    rail.classList.remove('on');
    typing.classList.remove('on');
    showIdle('', 'Nothing is running', 'Start a session when you want to use the phone.', 'Start a session');
    caption.innerHTML = '<span class="dot"></span><span>nothing running</span>';
  }

  // The session's own control server knows which device is on screen right now.
  // Reading it directly makes the switch immediate and independent of the state
  // file the session publishes to GitHub.
  function devicePoll() {
    if (!frameSrc) return;
    fetch('/ctl/device?t=' + Date.now(), { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d || !d.current) return;
        var s = {
          device: d.current,
          screen: d.screen,
          devices: { phone: 'ready', tablet: d.tablet || 'off' }
        };
        liveDevice = s;
        showShape(s);
        paintDevices(wanted || (s.device === 'tablet' ? 'tablet' : 'phone'), s.devices.tablet);
        if (s.device === 'tablet' && frameSrc.indexOf('udid=emulator-5554') !== -1) {
          showStream(streamUrl({ udid: d.udid, tunnel: liveTunnel }));
        } else if (s.device === 'phone' && frameSrc.indexOf('udid=emulator-5554') === -1) {
          showStream(streamUrl({ udid: d.udid, tunnel: liveTunnel }));
        }
      })
      .catch(function () {});
  }

  function poll() {
    fetch('/state?t=' + Date.now(), { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(render)
      .catch(function () {
        showIdle('', 'Nothing is running', 'Could not reach the session list. Try again in a moment.', 'Start a session');
        caption.innerHTML = '<span class="dot"></span><span>unknown</span>';
      });
  }

  poll();
  setInterval(poll, 5000);
  setInterval(devicePoll, 3000);
})();
</script>
</body>
</html>`;
