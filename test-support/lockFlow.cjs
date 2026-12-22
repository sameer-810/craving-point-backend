// Run with node backend/test-support/lockFlow.cjs. Uses only the isolated in-memory fixture.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const port = 18765;
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|SystemRoot|WINDIR|TEMP|TMP|ComSpec)$/i.test(key))),
  CRAVING_LOCK_TEST: '1', MONGODB_URI: 'mongodb://127.0.0.1:27017/lock-test',
  JWT_SECRET: 'isolated-lock-test-secret-at-least-32-characters',
  PLATFORM_ADMIN_EMAIL: 'platform@lock.test', PLATFORM_ADMIN_PASSWORD: 'PlatformTestPassword123!',
  FRONTEND_ORIGIN: 'http://localhost:8089', PORT: String(port), NODE_ENV: 'test',
};
const child = spawn(process.execPath, ['--require', path.join(__dirname, 'lockMongo.cjs'), path.join(root, 'server-v2.js')], {
  cwd: __dirname, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
});
let logs = '';
child.stdout.on('data', d => { logs += d; });
child.stderr.on('data', d => { logs += d; });
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function request(url, { token, method = 'GET', body, proof } = {}) {
  const res = await fetch('http://127.0.0.1:' + port + '/api' + url, {
    method, headers: {
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(proof ? { 'X-App-Lock': proof } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000),
  });
  return { status: res.status, data: await res.json() };
}
async function run() {
  for (let i = 0; i < 100 && !logs.includes('API listening'); i++) {
    if (child.exitCode != null) throw Error(logs);
    await pause(200);
  }
  if (!logs.includes('API listening')) throw Error('Server did not start: ' + logs);
  const login = async (email, password) => {
    const r = await request('/auth/login', { method: 'POST', body: { email, password } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return r.data.token;
  };
  const admin = await login('platform@lock.test', 'PlatformTestPassword123!');
  const owner = await login('owner@lock.test', 'LockTestPassword123!');
  const toggle = enabled => request('/platform/restaurants/lock-test/app-lock', { token: admin, method: 'PATCH', body: { enabled } });
  const list = () => request('/platform/restaurants', { token: admin });
  const rev = () => request('/state/rev', { token: owner });
  const on = await toggle(true);
  assert.equal(on.status, 200, JSON.stringify(on.data));
  assert.match(on.data.temporaryPin, /^\d{6}$/);
  assert.equal((await list()).data[0].appLock.enabled, true);
  assert.equal((await rev()).data.appLock.enabled, true);
  assert.equal((await request('/profile', { token: owner })).data.appLock.enabled, true);
  assert.equal((await request('/staff', { token: owner })).status, 423);
  const unlock = await request('/app-lock/unlock', { token: owner, method: 'POST',
    body: { pin: on.data.temporaryPin, newPin: '4826' } });
  assert.equal(unlock.status, 200, JSON.stringify(unlock.data));
  assert.equal(unlock.data.appLock.temporary, false);
  assert.ok(unlock.data.proof);
  assert.equal((await request('/staff', { token: owner, proof: unlock.data.proof })).status, 200);
  assert.equal((await request('/app-lock/unlock', { token: owner, method: 'POST', body: { pin: '0000' } })).status, 403);
  const off = await toggle(false);
  assert.equal(off.status, 200);
  assert.equal((await list()).data[0].appLock.enabled, false);
  assert.equal((await rev()).data.appLock.enabled, false);
  assert.equal((await request('/profile', { token: owner })).data.appLock.enabled, false);
  assert.equal((await request('/staff', { token: owner })).status, 200);
  console.log('PASS HTTP: enable, reload/list, profile/revision, PIN setup, protected staff, wrong PIN, disable');
}
run().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => child.kill());
