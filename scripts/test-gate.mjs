// Proves the door before a deploy: no key, no page, no session, and a passkey
// signs in only when its own signature verifies. Runs offline, so it can sit in
// front of `wrangler deploy` without touching the network.
import worker from '../worker/live-app.js';

const KEY = 'k'.repeat(48);
const RP = 'live-app.example';
const ORIGIN = 'https://' + RP;

// The smallest KV the worker needs: get, put, delete, list by prefix.
function fakeKV() {
  const rows = new Map();
  return {
    async get(name) { return rows.has(name) ? rows.get(name) : null; },
    async put(name, value) { rows.set(name, value); },
    async delete(name) { rows.delete(name); },
    async list({ prefix = '', limit } = {}) {
      const keys = [...rows.keys()].filter((n) => n.startsWith(prefix)).sort().map((name) => ({ name }));
      return { keys: typeof limit === 'number' ? keys.slice(0, limit) : keys, list_complete: true, cursor: '' };
    },
  };
}

const env = { LIVE_KEY: KEY, STATE_REPO: 'x/y', STATE_BRANCH: 'b', START_URL: 'https://example.com/', PASSKEYS: fakeKV() };
const base = ORIGIN;
const call = (path, init) => worker.fetch(new Request(base + path, init), env);
const cookie = { cookie: 'live_key=' + KEY };
const post = (path, body, init = {}) =>
  call(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(init.headers || {}) },
    body: JSON.stringify(body || {}),
  });

let failures = 0;
function check(label, got, want) {
  const ok = got === want;
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}: ${got} (want ${want})`);
}

// --- the key still opens the door -----------------------------------------
check('GET / without a key', (await call('/')).status, 401);
check('GET / with the wrong key', (await call('/?key=nope')).status, 401);
check('GET / with the key in the query', (await call('/?key=' + KEY)).status, 303);
check('GET / with the cookie', (await call('/', { headers: cookie })).status, 200);
check('POST / with the wrong key', (await call('/', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'key=nope' })).status, 401);
check('POST / with the key', (await call('/', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'key=' + KEY })).status, 303);
check('GET /state without a key', (await call('/state')).status, 401);
check('GET /state with a wrong cookie', (await call('/state', { headers: { cookie: 'live_key=' + 'z'.repeat(48) } })).status, 401);
check('POST /ctl/shot without a key', (await call('/ctl/shot', { method: 'POST' })).status, 401);
check('GET /live/ without a key', (await call('/live/')).status, 401);

// --- passkeys -------------------------------------------------------------
const enc = new TextEncoder();
const b64u = (bytes) => Buffer.from(new Uint8Array(bytes)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sha = async (bytes) => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
const cat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};

async function authData({ flags, credId = new Uint8Array(0), counter = 0 }) {
  const head = new Uint8Array(37);
  head.set(await sha(enc.encode(RP)), 0);
  head[32] = flags;
  new DataView(head.buffer).setUint32(33, counter);
  if (!(flags & 0x40)) return head;
  const len = new Uint8Array(2);
  new DataView(len.buffer).setUint16(0, credId.length);
  return cat(head, new Uint8Array(16), len, new Uint8Array(credId));
}

// What a phone sends: ASN.1 DER, not the raw pair WebCrypto signs with.
function rawToDer(raw) {
  const integer = (bytes) => {
    let i = 0;
    while (i < bytes.length - 1 && bytes[i] === 0) i++;
    let body = bytes.slice(i);
    if (body[0] & 0x80) body = cat(new Uint8Array([0]), body);
    return cat(new Uint8Array([0x02, body.length]), body);
  };
  const body = cat(integer(raw.slice(0, 32)), integer(raw.slice(32)));
  return cat(new Uint8Array([0x30, body.length]), body);
}

check('register options without the key', (await post('/passkey/register/options')).status, 401);
check('passkeys page without the key', (await call('/passkeys')).status, 401);
check('removing passkeys without the key', (await post('/passkeys/remove')).status, 401);
check('login options before any passkey exists', (await post('/passkey/login/options')).status, 404);

const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const spki = await crypto.subtle.exportKey('spki', kp.publicKey);
const credId = new Uint8Array(16).map((_, i) => i + 17);

const regOpts = await (await post('/passkey/register/options', {}, { headers: cookie })).json();
check('register options carry a challenge', typeof regOpts.publicKey.challenge, 'string');
check('register options carry the site as the relying party', regOpts.publicKey.rp.id, RP);
const regClientData = JSON.stringify({ type: 'webauthn.create', challenge: regOpts.publicKey.challenge, origin: ORIGIN });
const regAuth = await authData({ flags: 0x45, credId });
const registered = await post('/passkey/register/verify', {
  challengeId: regOpts.challengeId,
  credentialId: b64u(credId),
  clientDataJSON: b64u(enc.encode(regClientData)),
  authenticatorData: b64u(regAuth),
  publicKey: b64u(spki),
  alg: -7,
}, { headers: cookie });
check('a passkey registers while unlocked with the key', registered.status, 200);
check('the page now offers the passkey', (await (await call('/')).text()).includes('Sign in with a passkey'), true);

async function assertion(challenge, { origin = ORIGIN, mutate = false } = {}) {
  const clientData = JSON.stringify({ type: 'webauthn.get', challenge, origin });
  const auth = await authData({ flags: 0x05 });
  let raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, cat(auth, await sha(enc.encode(clientData)))));
  if (mutate) raw = raw.map((b, i) => (i === 0 ? b ^ 0xff : b));
  return {
    clientDataJSON: b64u(enc.encode(clientData)),
    authenticatorData: b64u(auth),
    signature: b64u(rawToDer(raw)),
  };
}

const loginOpts = await (await post('/passkey/login/options')).json();
const good = await post('/passkey/login/verify', {
  challengeId: loginOpts.challengeId,
  credentialId: b64u(credId),
  ...(await assertion(loginOpts.publicKey.challenge)),
});
check('a real signature signs in', good.status, 200);
check('and it sets the control key cookie', String(good.headers.get('set-cookie') || '').startsWith('live_key=' + KEY), true);

const replay = await post('/passkey/login/verify', {
  challengeId: loginOpts.challengeId,
  credentialId: b64u(credId),
  ...(await assertion(loginOpts.publicKey.challenge)),
});
check('a challenge cannot be used twice', replay.status, 400);

const badOpts = await (await post('/passkey/login/options')).json();
const wrongSig = await post('/passkey/login/verify', {
  challengeId: badOpts.challengeId,
  credentialId: b64u(credId),
  ...(await assertion(badOpts.publicKey.challenge, { mutate: true })),
});
check('a wrong signature is refused', wrongSig.status, 401);

const originOpts = await (await post('/passkey/login/options')).json();
const wrongOrigin = await post('/passkey/login/verify', {
  challengeId: originOpts.challengeId,
  credentialId: b64u(credId),
  ...(await assertion(originOpts.publicKey.challenge, { origin: 'https://somewhere.else' })),
});
check('a signature from another site is refused', wrongOrigin.status, 401);

const strangerOpts = await (await post('/passkey/login/options')).json();
const stranger = await post('/passkey/login/verify', {
  challengeId: strangerOpts.challengeId,
  credentialId: b64u(new Uint8Array(16).map((_, i) => i + 90)),
  ...(await assertion(strangerOpts.publicKey.challenge)),
});
check('an unregistered passkey is refused', stranger.status, 401);

const removed = await post('/passkeys/remove', {}, { headers: cookie });
check('passkeys can be removed with the key', removed.status, 200);
check('and login has nothing to offer afterwards', (await post('/passkey/login/options')).status, 404);
check('the page is back to the key alone', (await (await call('/')).text()).includes('Sign in with a passkey'), false);

// --- a worker with nothing configured ------------------------------------
const bare = { ...env };
delete bare.LIVE_KEY;
check('worker with no LIVE_KEY set', (await worker.fetch(new Request(base), bare)).status, 503);

const noKV = { ...env, PASSKEYS: undefined };
const noKVWorker = (path, init) => worker.fetch(new Request(base + path, init), noKV);
check('passkey storage missing: the page still opens with the key', (await noKVWorker('/?key=' + KEY)).status, 303);
check('passkey storage missing: sign-in says so', (await noKVWorker('/passkey/login/options', { method: 'POST' })).status, 503);

if (failures) {
  console.error(`${failures} gate check(s) failed`);
  process.exit(1);
}
console.log('gate holds');
