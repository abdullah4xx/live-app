// Proves the door before a deploy: no key, no page and no session. Runs offline,
// so it can sit in front of `wrangler deploy` without touching the network.
import worker from '../worker/live-app.js';

const KEY = 'k'.repeat(48);
const env = { LIVE_KEY: KEY, STATE_REPO: 'x/y', STATE_BRANCH: 'b', START_URL: 'https://example.com/' };
const base = 'https://live-app.example';
const call = (path, init) => worker.fetch(new Request(base + path, init), env);
const cookie = { cookie: 'live_key=' + KEY };

let failures = 0;
function check(label, got, want) {
  const ok = got === want;
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}: ${got} (want ${want})`);
}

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

const bare = { ...env };
delete bare.LIVE_KEY;
check('worker with no LIVE_KEY set', (await worker.fetch(new Request(base), bare)).status, 503);

if (failures) {
  console.error(`${failures} gate check(s) failed`);
  process.exit(1);
}
console.log('gate holds');
