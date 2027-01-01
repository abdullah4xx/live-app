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

    const ctx = {
      env,
      url,
      key,
      origin: url.origin,
      rpId: String((env && env.RP_ID) || url.hostname).toLowerCase(),
      kv: passkeyStore(env),
    };

    // Passkeys. The two sign-in endpoints are the door and answer without a key;
    // everything else under /passkey and /passkeys needs the control key first, so
    // a passkey can only ever be added by someone who already holds the key.
    if (url.pathname === '/passkeys' || url.pathname === '/passkeys/remove' || url.pathname.startsWith('/passkey/')) {
      return passkeyRoutes(request, ctx);
    }

    if (url.pathname === '/' || url.pathname === '/index.html') {
      if (request.method === 'POST') {
        const form = await request.formData().catch(() => null);
        const given = form ? String(form.get('key') || '') : '';
        if (!same(given, key)) return unlock(ctx);
        // First unlock with the key on a worker that has no passkey yet lands on
        // the page that adds one, so the key is only ever typed this once.
        const hasPasskey = await anyPasskey(ctx);
        return new Response(null, {
          status: 303,
          headers: {
            location: hasPasskey ? '/' : '/passkeys',
            'set-cookie': cookieHeader(key, COOKIE_MAX_AGE),
            'cache-control': 'no-store',
          },
        });
      }
      if (!allowed(request, url, key)) return unlock(ctx);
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

    // One tap on the page starts a session: the worker asks GitHub to run the
    // session workflow, so the page never has to hand the phone to github.com.
    if (url.pathname === '/start' && request.method === 'POST') {
      if (!allowed(request, url, key)) return json({ error: 'locked' }, 401);
      return startSession(request, env);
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

// Starting a session is one GitHub API call. It needs a token with Actions write
// on this repository, held as the worker secret START_TOKEN; without it the page
// falls back to opening the workflow page, which is what it used to do.
async function startSession(request, env) {
  const token = (env && env.START_TOKEN) || '';
  const { repo } = source(env);
  const workflow = (env && env.START_WORKFLOW) || 'session.yml';
  if (!token) return json({ error: 'starting from the page is not set up on this worker' }, 503);
  if (!repo) return json({ error: 'no repository is set' }, 503);
  const asked = await request.json().catch(() => null);
  const minutes = Math.max(5, Math.min(330, Number((asked && asked.minutes) || 60)));
  const res = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${workflow}/dispatches`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
      'user-agent': 'live-app-worker',
      'x-github-api-version': '2022-11-28',
    },
    body: JSON.stringify({ ref: 'main', inputs: { minutes: String(minutes) } }),
  });
  if (res.status === 204) return json({ ok: true, started: true });
  const detail = (await res.text().catch(() => '')).slice(0, 200);
  return json({ error: `GitHub refused the start (${res.status})`, detail }, 502);
}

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

async function unlock(ctx) {
  const has = await anyPasskey(ctx);
  return new Response(unlockPage(has), { status: 401, headers: pageHeaders() });
}

function pageHeaders() {
  return {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    'content-security-policy':
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  };
}

const PAGE_CSS = `
  :root { color-scheme: dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #1a1a1b; color: #e9e9ea; font: 14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  main { display: grid; gap: 14px; width: min(86vw, 340px); }
  form { display: grid; gap: 12px; }
  h1 { margin: 0 0 4px; font-size: 16px; font-weight: 600; }
  p { margin: 0; color: #8c8c90; font-size: 12.5px; }
  input { padding: 12px 14px; border-radius: 10px; border: 1px solid #34343a; background: #1f1f22; color: #eee; font-size: 14px; }
  button { padding: 12px 14px; border-radius: 10px; border: 0; background: #f2f2f3; color: #101011; font-weight: 600; font-size: 14px; cursor: pointer; }
  button[disabled] { opacity: .55; cursor: default; }
  button.passkey { background: #2b2b2f; color: #f2f2f3; border: 1px solid #3a3a40; }
  .or { text-align: center; color: #5d5d63; font-size: 12px; }
  .note { min-height: 18px; color: #d9a441; font-size: 12.5px; }
  ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
  li { display: flex; justify-content: space-between; gap: 10px; padding: 10px 12px; border: 1px solid #2f2f31; border-radius: 10px; background: #1f1f22; font-size: 12.5px; }
  li.none { color: #8c8c90; justify-content: flex-start; }
  code { color: #9a9aa0; font-size: 11.5px; }
  a.open { color: #b9b9bd; text-align: center; font-size: 12.5px; }
  button.danger { background: transparent; color: #d98b8b; border: 1px solid #4a3030; }
`;

function unlockPage(has) {
  const passkeyBlock = has
    ? `<button class="passkey" id="passkey" type="button">Sign in with a passkey</button>
  <p class="or">or</p>`
    : '';
  const hint = has ? 'Enter the control key instead.' : 'Enter the control key to open the session.';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>Live App</title>
<style>${PAGE_CSS}</style>
</head>
<body>
<main>
  ${passkeyBlock}
  <form method="post" action="/">
    <h1>Live App</h1>
    <p>${hint}</p>
    <input type="password" name="key" autocomplete="current-password"${has ? '' : ' autofocus'} required>
    <button type="submit">Open</button>
  </form>
  <p class="note" id="note" role="status"></p>
</main>
${has ? PASSKEY_LOGIN_JS : ''}
</body>
</html>`;
}

async function passkeysPage(ctx) {
  const creds = await listPasskeys(ctx);
  const ready = !!ctx.kv;
  const rows = creds.length
    ? creds
        .map((c) => {
          const when = c.at ? new Date(c.at).toISOString().slice(0, 10) : 'unknown date';
          const name = c.label ? esc(c.label) : esc(String(c.id).slice(0, 12));
          return `<li><span>added ${when}</span><code>${name}</code></li>`;
        })
        .join('')
    : '<li class="none">No passkey yet on this worker.</li>';
  const storage = ready ? '' : '<p class="note">Passkey storage is not set on this worker yet, so only the control key works.</p>';
  return new Response(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>Live App passkeys</title>
<style>${PAGE_CSS}</style>
</head>
<body>
<main>
  <h1>Passkeys</h1>
  <p>Sign in with your fingerprint instead of typing the control key. The key still works, so a lost phone never locks you out.</p>
  ${storage}
  <ul id="list">${rows}</ul>
  <button id="add" type="button"${ready ? '' : ' disabled'}>Add a passkey on this phone</button>
  <p class="note" id="note" role="status"></p>
  ${creds.length ? '<button class="danger" id="remove" type="button">Remove every passkey</button>' : ''}
  <a class="open" href="/">Open the app</a>
</main>
<script>
${PASSKEY_HELPERS_JS}
${PASSKEY_REGISTER_JS}
</script>
</body>
</html>`, { headers: pageHeaders() });
}

function esc(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

const PASSKEY_HELPERS_JS = `
function unb64(value) {
  var s = String(value).replace(/-/g, '+').replace(/_/g, '/');
  var pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
  var bin = atob(s + pad);
  var out = new Uint8Array(bin.length);
  for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function b64(buf) {
  var bytes = new Uint8Array(buf), s = '';
  for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
}
function postJSON(path, body) {
  return fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) })
    .then(function (r) { return r.json().then(function (data) { return { ok: r.ok, data: data }; }); });
}
`;

const PASSKEY_LOGIN_JS = `<script>
${PASSKEY_HELPERS_JS}
(function () {
  var btn = document.getElementById('passkey');
  var note = document.getElementById('note');
  if (!btn) return;
  if (!(window.PublicKeyCredential && navigator.credentials && navigator.credentials.get)) {
    btn.hidden = true;
    return;
  }
  btn.addEventListener('click', function () {
    btn.disabled = true;
    note.textContent = 'Waiting for your fingerprint…';
    postJSON('/passkey/login/options', {}).then(function (r) {
      if (!r.ok) throw new Error(r.data.error || 'no passkey here yet');
      var pk = r.data.publicKey;
      pk.challenge = unb64(pk.challenge);
      pk.allowCredentials = (pk.allowCredentials || []).map(function (c) {
        return { type: c.type, id: unb64(c.id) };
      });
      return navigator.credentials.get({ publicKey: pk }).then(function (assertion) {
        var res = assertion.response;
        return postJSON('/passkey/login/verify', {
          challengeId: r.data.challengeId,
          credentialId: b64(assertion.rawId),
          authenticatorData: b64(res.authenticatorData),
          clientDataJSON: b64(res.clientDataJSON),
          signature: b64(res.signature)
        });
      });
    }).then(function (r) {
      if (!r.ok) throw new Error(r.data.error || 'that did not verify');
      location.href = '/';
    }).catch(function (e) {
      note.textContent = (e && e.message) || 'That did not work. Use the control key.';
      btn.disabled = false;
    });
  });
})();
</script>`;

const PASSKEY_REGISTER_JS = `
(function () {
  var add = document.getElementById('add');
  var note = document.getElementById('note');
  var remove = document.getElementById('remove');
  if (add) add.addEventListener('click', function () {
    add.disabled = true;
    note.textContent = 'Waiting for your fingerprint…';
    postJSON('/passkey/register/options', {}).then(function (r) {
      if (!r.ok) throw new Error(r.data.error || 'no options');
      var pk = r.data.publicKey;
      pk.challenge = unb64(pk.challenge);
      pk.user = { id: unb64(pk.user.id), name: pk.user.name, displayName: pk.user.displayName };
      pk.excludeCredentials = (pk.excludeCredentials || []).map(function (c) {
        return { type: c.type, id: unb64(c.id) };
      });
      return navigator.credentials.create({ publicKey: pk }).then(function (cred) {
        var res = cred.response;
        var spki = res.getPublicKey ? res.getPublicKey() : null;
        if (!spki) throw new Error('this browser did not share the public key');
        return postJSON('/passkey/register/verify', {
          challengeId: r.data.challengeId,
          credentialId: b64(cred.rawId),
          clientDataJSON: b64(res.clientDataJSON),
          authenticatorData: b64(res.getAuthenticatorData ? res.getAuthenticatorData() : res.authenticatorData),
          publicKey: b64(spki),
          alg: res.getPublicKeyAlgorithm ? res.getPublicKeyAlgorithm() : -7,
          label: 'phone'
        });
      });
    }).then(function (r) {
      if (!r.ok) throw new Error(r.data.error || 'that did not verify');
      note.textContent = 'Passkey added. Opening the app…';
      location.href = '/';
    }).catch(function (e) {
      note.textContent = (e && e.message) || 'That did not work.';
      add.disabled = false;
    });
  });
  if (remove) remove.addEventListener('click', function () {
    if (!confirm('Remove every passkey? The control key is the only way in after this.')) return;
    postJSON('/passkeys/remove', {}).then(function (r) {
      if (!r.ok) throw new Error(r.data.error || 'that did not work');
      location.reload();
    }).catch(function (e) {
      note.textContent = (e && e.message) || 'That did not work.';
    });
  });
})();
`;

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
  var deviceAskedAt = 0;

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

  // One tap starts the session from here. If the worker cannot ask GitHub (no
  // token set), this falls back to the workflow page exactly as before, so the
  // button never dead-ends.
  start.addEventListener('click', function (e) {
    e.preventDefault();
    if (start.dataset.busy) return;
    start.dataset.busy = '1';
    var label = start.textContent;
    start.textContent = 'Starting…';
    fetch('/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (r) {
        if (!r.ok) throw new Error((r.d && r.d.error) || 'could not start');
        showIdle('wait', 'Starting the emulator', 'It boots in about three minutes. This page follows it on its own.', 'Open the run');
        caption.innerHTML = '<span class="dot wait"></span><span>starting…</span>';
      })
      .catch(function () {
        delete start.dataset.busy;
        start.textContent = label;
        if (startUrl) window.open(startUrl, '_blank', 'noopener');
      });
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
    devices.classList.add('on');
    paintDevices(wanted || shape.dev, tablet);

    if (status === 'live' && s.tunnel && fresh) {
      // A device picked before the session existed is asked for once it is up.
      if (wanted && wanted !== shape.dev && Date.now() - deviceAskedAt > 15000) {
        deviceAskedAt = Date.now();
        ctl('/ctl/device', { device: wanted }).catch(function () {});
      }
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

// ---------------------------------------------------------------------------
// Passkeys (WebAuthn). The page is one person's door, so the rules are simple:
// a credential is added only from an already-unlocked session, and signing in
// proves possession of the private key that matches the stored public key.
// Credentials live in Workers KV (binding PASSKEYS); nothing secret is stored,
// only public keys. The control key stays as the fallback for a lost device.
// ---------------------------------------------------------------------------

const PASSKEY_CRED = 'cred:';
const PASSKEY_CHAL = 'chal:';
const RP_NAME = 'Live App';

// Where passkeys live. A KV namespace bound as PASSKEYS wins when one exists (the
// tests use a stand-in); otherwise the credentials sit in one small JSON file in
// this repository, written through the GitHub API with the same token that starts
// sessions. The file holds public keys only, and its commit says [skip release]
// so it can never trigger a deploy.
function passkeyStore(env) {
  const kv = env && env.PASSKEYS;
  if (kv && typeof kv.get === 'function' && typeof kv.put === 'function' && typeof kv.list === 'function') {
    return { kind: 'kv', kv };
  }
  const token = (env && env.START_TOKEN) || '';
  const repo = (env && env.STATE_REPO) || '';
  if (token && repo) return { kind: 'github', token, repo, branch: (env && env.PASSKEY_BRANCH) || 'main' };
  return null;
}

function ghHeaders(store) {
  return {
    authorization: `Bearer ${store.token}`,
    accept: 'application/vnd.github+json',
    'user-agent': 'live-app-worker',
    'x-github-api-version': '2022-11-28',
  };
}

async function ghRead(store) {
  const res = await fetch(`https://api.github.com/repos/${store.repo}/contents/passkeys.json?ref=${store.branch}`, { headers: ghHeaders(store) });
  if (res.status === 404) return { entries: {}, sha: null };
  if (!res.ok) throw new Error(`passkey store read ${res.status}`);
  const body = await res.json();
  const text = new TextDecoder().decode(b64urlDecode(String(body.content || '').replace(/\s+/g, '')));
  return { entries: text ? JSON.parse(text) : {}, sha: body.sha };
}

async function ghWrite(store, entries, sha) {
  const bytes = new TextEncoder().encode(JSON.stringify(entries));
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  const res = await fetch(`https://api.github.com/repos/${store.repo}/contents/passkeys.json`, {
    method: 'PUT',
    headers: { ...ghHeaders(store), 'content-type': 'application/json' },
    body: JSON.stringify({
      message: 'passkeys: update [skip release]',
      content: btoa(bin),
      branch: store.branch,
      ...(sha ? { sha } : {}),
    }),
  });
  if (!res.ok) throw new Error(`passkey store write ${res.status}`);
}

// One small adapter so the rest of this file does not care where the rows live.
async function storeGet(store, name) {
  if (store.kind === 'kv') return store.kv.get(name);
  const { entries } = await ghRead(store);
  return entries[name] || null;
}

async function storeList(store, prefix) {
  if (store.kind === 'kv') {
    const page = await store.kv.list({ prefix });
    return ((page && page.keys) || []).map((k) => k.name);
  }
  const { entries } = await ghRead(store);
  return Object.keys(entries).filter((n) => n.startsWith(prefix));
}

async function storePut(store, name, value) {
  if (store.kind === 'kv') return store.kv.put(name, value);
  for (let attempt = 0; attempt < 2; attempt++) {
    const { entries, sha } = await ghRead(store);
    entries[name] = value;
    try {
      return await ghWrite(store, entries, sha);
    } catch (e) {
      if (attempt === 1) throw e;
    }
  }
}

async function storeDelete(store, name) {
  if (store.kind === 'kv') return store.kv.delete(name);
  for (let attempt = 0; attempt < 2; attempt++) {
    const { entries, sha } = await ghRead(store);
    if (!(name in entries)) return null;
    delete entries[name];
    try {
      return await ghWrite(store, entries, sha);
    } catch (e) {
      if (attempt === 1) throw e;
    }
  }
}

function json(body, status = 200, extraHeaders) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...(extraHeaders || {}),
    },
  });
}

async function passkeyRoutes(request, ctx) {
  const p = ctx.url.pathname;
  const post = request.method === 'POST';

  // The door: these two answer without the key, because they are how the key is
  // replaced by a fingerprint. They can do nothing but check a signature.
  if (p === '/passkey/login/options') return post ? passkeyLoginOptions(ctx) : json({ error: 'method not allowed' }, 405);
  if (p === '/passkey/login/verify') return post ? passkeyLoginVerify(request, ctx) : json({ error: 'method not allowed' }, 405);

  // Everything else needs the control key: adding or removing a passkey is a
  // change to the door itself.
  if (!allowed(request, ctx.url, ctx.key)) {
    return p === '/passkeys' ? unlock(ctx) : json({ error: 'locked' }, 401);
  }

  if (p === '/passkeys') return passkeysPage(ctx);
  if (p === '/passkeys/remove') return post ? passkeyRemoveAll(ctx) : json({ error: 'method not allowed' }, 405);
  if (p === '/passkey/register/options') return post ? passkeyRegisterOptions(ctx) : json({ error: 'method not allowed' }, 405);
  if (p === '/passkey/register/verify') return post ? passkeyRegisterVerify(request, ctx) : json({ error: 'method not allowed' }, 405);
  return json({ error: 'not found' }, 404);
}

async function anyPasskey(ctx) {
  if (!ctx.kv) return false;
  try {
    const names = await storeList(ctx.kv, PASSKEY_CRED);
    return names.length > 0;
  } catch (e) {
    return false;
  }
}

async function listPasskeys(ctx) {
  if (!ctx.kv) return [];
  const out = [];
  const names = await storeList(ctx.kv, PASSKEY_CRED);
  for (const name of names) {
    const raw = await storeGet(ctx.kv, name);
    if (!raw) continue;
    try {
      out.push({ id: name.slice(PASSKEY_CRED.length), ...JSON.parse(raw) });
    } catch (e) {
      // A malformed row is skipped rather than taking the page down.
    }
  }
  return out;
}

async function passkeyRegisterOptions(ctx) {
  if (!ctx.kv) return json({ error: 'passkey storage is not set on this worker' }, 503);
  const creds = await listPasskeys(ctx);
  const { id, challenge } = await putChallenge(ctx, 'register');
  return json({
    challengeId: id,
    publicKey: {
      challenge,
      rp: { name: RP_NAME, id: ctx.rpId },
      user: { id: b64url(new TextEncoder().encode('live-app-owner')), name: 'live-app', displayName: 'Live App' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      timeout: 120000,
      attestation: 'none',
      authenticatorSelection: { residentKey: 'preferred', requireResidentKey: false, userVerification: 'preferred' },
      excludeCredentials: creds.map((c) => ({ type: 'public-key', id: c.id })),
    },
  });
}

async function passkeyRegisterVerify(request, ctx) {
  if (!ctx.kv) return json({ error: 'passkey storage is not set on this worker' }, 503);
  const body = await request.json().catch(() => null);
  if (!body) return json({ error: 'bad request' }, 400);
  const challenge = await takeChallenge(ctx, String(body.challengeId || ''), 'register');
  if (!challenge) return json({ error: 'that request expired, try again' }, 400);
  try {
    const cd = clientData(body.clientDataJSON);
    if (cd.type !== 'webauthn.create') throw new Error('wrong client data');
    if (cd.challenge !== challenge) throw new Error('challenge mismatch');
    if (cd.origin !== ctx.origin) throw new Error('origin mismatch');
    const auth = b64urlDecode(body.authenticatorData);
    await checkAuthData(auth, ctx.rpId, true);
    const id = String(body.credentialId || '');
    if (!id) throw new Error('no credential id');
    const spki = String(body.publicKey || '');
    if (!spki) throw new Error('no public key');
    const alg = Number(body.alg || -7);
    await importVerifyKey(spki, alg); // refuses a key we could not verify with later
    await storePut(
      ctx.kv,
      PASSKEY_CRED + id,
      JSON.stringify({ spki, alg, at: Date.now(), label: String(body.label || '').slice(0, 40) })
    );
    return json({ ok: true, id });
  } catch (e) {
    return json({ error: messageOf(e) }, 400);
  }
}

async function passkeyLoginOptions(ctx) {
  if (!ctx.kv) return json({ error: 'passkey storage is not set on this worker' }, 503);
  const creds = await listPasskeys(ctx);
  if (!creds.length) return json({ error: 'no passkey on this worker yet, use the control key' }, 404);
  const { id, challenge } = await putChallenge(ctx, 'login');
  return json({
    challengeId: id,
    publicKey: {
      challenge,
      rpId: ctx.rpId,
      timeout: 120000,
      userVerification: 'preferred',
      allowCredentials: creds.map((c) => ({ type: 'public-key', id: c.id })),
    },
  });
}

async function passkeyLoginVerify(request, ctx) {
  if (!ctx.kv) return json({ error: 'passkey storage is not set on this worker' }, 503);
  const body = await request.json().catch(() => null);
  if (!body) return json({ error: 'bad request' }, 400);
  const challenge = await takeChallenge(ctx, String(body.challengeId || ''), 'login');
  if (!challenge) return json({ error: 'that sign-in expired, try again' }, 400);
  try {
    const id = String(body.credentialId || '');
    const raw = id ? await storeGet(ctx.kv, PASSKEY_CRED + id) : null;
    if (!raw) throw new Error('that passkey is not registered here');
    const cred = JSON.parse(raw);
    const cd = clientData(body.clientDataJSON);
    if (cd.type !== 'webauthn.get') throw new Error('wrong client data');
    if (cd.challenge !== challenge) throw new Error('challenge mismatch');
    if (cd.origin !== ctx.origin) throw new Error('origin mismatch');
    const auth = b64urlDecode(body.authenticatorData);
    await checkAuthData(auth, ctx.rpId, false);
    const clientHash = await sha256(b64urlDecode(body.clientDataJSON));
    const signed = concatBytes(auth, clientHash);
    const key = await importVerifyKey(cred.spki, cred.alg);
    // WebAuthn hands over an ECDSA signature as ASN.1 DER; WebCrypto wants the
    // raw r||s pair. RSA and Ed25519 need no conversion.
    const sig = Number(cred.alg) === -257 || Number(cred.alg) === -8
      ? b64urlDecode(body.signature)
      : derToRaw(b64urlDecode(body.signature));
    const ok = await crypto.subtle.verify(verifyParams(cred.alg), key, sig, signed);
    if (!ok) throw new Error('that signature did not verify');
    // Sign counters are advisory only: a passkey that syncs between devices
    // always reports zero, so a counter check would lock a real phone out.
    return json({ ok: true }, 200, { 'set-cookie': cookieHeader(ctx.key, COOKIE_MAX_AGE) });
  } catch (e) {
    return json({ error: messageOf(e) }, 401);
  }
}

async function passkeyRemoveAll(ctx) {
  if (!ctx.kv) return json({ error: 'passkey storage is not set on this worker' }, 503);
  const creds = await listPasskeys(ctx);
  for (const c of creds) await storeDelete(ctx.kv, PASSKEY_CRED + c.id);
  return json({ ok: true, removed: creds.length });
}

async function putChallenge(ctx, kind) {
  const challenge = randomB64(32);
  const id = randomB64(16);
  await storePut(ctx.kv, PASSKEY_CHAL + id, JSON.stringify({ challenge, kind, at: Date.now() }));
  return { id, challenge };
}

async function takeChallenge(ctx, id, kind) {
  if (!id) return null;
  const raw = await storeGet(ctx.kv, PASSKEY_CHAL + id);
  if (!raw) return null;
  await storeDelete(ctx.kv, PASSKEY_CHAL + id); // one answer per challenge
  try {
    const parsed = JSON.parse(raw);
    if (parsed.kind !== kind) return null;
    if (Date.now() - Number(parsed.at || 0) > 5 * 60 * 1000) return null;
    return parsed.challenge;
  } catch (e) {
    return null;
  }
}

function clientData(encoded) {
  const text = new TextDecoder().decode(b64urlDecode(encoded));
  const parsed = JSON.parse(text);
  return { type: parsed.type, challenge: parsed.challenge, origin: parsed.origin };
}

async function checkAuthData(auth, rpId, needsAttestedData) {
  if (!auth || auth.length < 37) throw new Error('authenticator data too short');
  const want = await sha256(new TextEncoder().encode(rpId));
  if (!equalBytes(auth.slice(0, 32), want)) throw new Error('that passkey was made for another site');
  const flags = auth[32];
  if (!(flags & 0x01)) throw new Error('the device did not confirm someone was there');
  if (needsAttestedData && !(flags & 0x40)) throw new Error('no credential data in that answer');
}

function verifyParams(alg) {
  switch (Number(alg)) {
    case -257:
      return { name: 'RSASSA-PKCS1-v1_5' };
    case -8:
      return { name: 'Ed25519' };
    default:
      return { name: 'ECDSA', hash: 'SHA-256' };
  }
}

function importParams(alg) {
  switch (Number(alg)) {
    case -257:
      return { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
    case -8:
      return { name: 'Ed25519' };
    default:
      return { name: 'ECDSA', namedCurve: 'P-256' };
  }
}

function importVerifyKey(spki, alg) {
  return crypto.subtle.importKey('spki', b64urlDecode(spki), importParams(alg), false, ['verify']);
}

function messageOf(e) {
  return String((e && e.message) || e || 'that did not work');
}

function b64url(bytes) {
  const view = new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < view.length; i++) s += String.fromCharCode(view[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(value) {
  const s = String(value || '').replace(/-/g, '+').replace(/_/g, '/');
  const padded = s.length % 4 ? s + '='.repeat(4 - (s.length % 4)) : s;
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function randomB64(size = 32) {
  const bytes = new Uint8Array(size);
  crypto.getRandomValues(bytes);
  return b64url(bytes);
}

async function sha256(bytes) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function equalBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// WebAuthn ECDSA signatures are ASN.1 DER (SEQUENCE of two INTEGERs); WebCrypto
// verifies the raw r||s form. Anything that is not DER is passed through as it is.
function derToRaw(sig, size = 32) {
  if (!sig || sig.length < 8 || sig[0] !== 0x30) return sig;
  let offset = 2;
  if (sig[1] & 0x80) offset = 2 + (sig[1] & 0x7f);
  const out = new Uint8Array(size * 2);
  for (let i = 0; i < 2; i++) {
    if (sig[offset] !== 0x02) return sig;
    const len = sig[offset + 1];
    const start = offset + 2;
    let part = sig.slice(start, start + len);
    while (part.length > size && part[0] === 0) part = part.slice(1);
    out.set(part, i === 0 ? size - part.length : size * 2 - part.length);
    offset = start + len;
  }
  return out;
}

// Deployed from this file; the Release workflow puts LIVE_KEY and START_TOKEN on
// the worker and deploys it on every push that touches worker/ or scripts/.
