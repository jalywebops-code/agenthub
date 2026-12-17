// The wake credential is for a count only. Exercise the real listeners with a disposable home.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { boot, browser } from './helpers/server.js';

const off = { enabled: false };
const setup = {
  usage: { rings: false },
  agents: { hermes: off, codex: off, openclaw: off,
    claude: [{ id: 'claude', configDir: '~/.claude', command: 'claude', enabled: false }] },
};
const change = (on) => ({ changes: { features: { wakeToken: on } }, confirm: true });
const bearer = (token) => ({ Authorization: `Bearer ${token}` });

test('only an enabled, intact wake hash survives a restart and duplicate credentials fail closed', async () => {
  const { createWakeStore } = await import('../lib/wake.js');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-wake-')), 'wake-token');
  const store = createWakeStore(file, true);
  assert.equal(store.accepts(['Bearer invalid']), false);
  const value = bearer(store.replace()).Authorization;
  assert.equal(createWakeStore(file, false).accepts([value]), false);
  assert.equal(createWakeStore(file, true).accepts([value]), true);
  for (const headers of [[value, value], [value, 'Basic invalid'], [value + ' extra'], [value.slice(7)], []]) {
    assert.equal(store.accepts(headers), false);
  }
  store.revoke();
  assert.equal(createWakeStore(file, true).accepts([value]), false);
  fs.writeFileSync(file, 'invalid');
  assert.equal(createWakeStore(file, true).accepts([value]), false);
});

async function start(t, settings = setup) {
  const srv = await boot({ setup: settings });
  t.after(srv.stop);
  const computer = browser(srv.base);
  assert.equal((await computer.post('/api/login', { pin: '12345678' })).status, 200);
  const wake = (token) => fetch(`${srv.base}/api/wake`, { headers: bearer(token) });
  return { ...srv, computer, wake, file: path.join(srv.data, 'wake-token') };
}

test('wake is off by default and only a local, signed-in, confirmed request may issue, replace or revoke it', async (t) => {
  const { computer, base, data, file, wake } = await start(t);
  const phone = browser(base, { phone: true });
  await phone.post('/api/login', { pin: '12345678' });
  assert.equal((await wake('invalid')).status, 403);
  assert.equal((await browser(base).post('/api/setup', change(true))).status, 401);
  assert.equal((await phone.post('/api/setup', change(true))).status, 403);
  assert.equal((await computer.post('/api/setup', { ...change(true), confirm: false })).status, 400);
  assert.equal((await computer.post('/api/setup', { changes: { ...change(true).changes, usage: { rings: true } }, confirm: true })).status, 400);
  const cookie = computer.me.cookie;
  const unsigned = browser(base);
  unsigned.me.cookie = cookie;
  assert.equal((await unsigned.post('/api/setup', change(true))).status, 403);
  assert.equal(fs.existsSync(file), false);
  const issued = await computer.post('/api/setup', change(true));
  assert.equal(issued.status, 200);
  const token = issued.wakeToken;
  assert.match(token, /^ahw_[a-zA-Z0-9_-]{43}$/);
  assert.notEqual(token, computer.me.token);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(file, 'utf8').trim(), crypto.createHash('sha256').update(token).digest('hex'));
  for (const client of [computer, phone]) {
    const view = await client.get('/api/setup');
    assert.equal(view.features.wakeToken, true);
    assert.ok(!JSON.stringify(view).includes(token));
    assert.ok(!JSON.stringify(await client.get('/api/notify')).includes(token));
  }
  for (const on of [true, false]) assert.equal((await phone.post('/api/setup', change(on))).status, 403);
  assert.deepEqual(await (await wake(token)).json(), { count: 0 });
  const replaced = await computer.post('/api/setup', change(true));
  assert.equal(replaced.status, 200);
  assert.notEqual(replaced.wakeToken, token);
  assert.equal((await wake(token)).status, 403);
  assert.equal((await wake(replaced.wakeToken)).status, 200);
  const revoked = await computer.post('/api/setup', change(false));
  assert.equal(revoked.status, 200);
  assert.equal(revoked.wakeToken, undefined);
  assert.equal((await wake(replaced.wakeToken)).status, 403);
  assert.equal((await computer.get('/api/setup')).features.wakeToken, false);
  for (const name of ['actions.log', 'setup.json', 'wake-token']) {
    const text = fs.readFileSync(path.join(data, name), 'utf8');
    for (const secret of [token, replaced.wakeToken]) assert.ok(!text.includes(secret), name);
  }
});

test('a wake read counts waiting cards without returning titles, text, ids or paths', async (t) => {
  const agent = { id: 'acp-example', label: 'Example', command: process.execPath, args: [fileURLToPath(new URL('./helpers/fake-acp.js', import.meta.url))], enabled: true };
  const { computer, wake, data } = await start(t, { ...setup, agents: { ...setup.agents, acp: [agent] } });
  const { wakeToken } = await computer.post('/api/setup', change(true));
  fs.mkdirSync(path.join(data, '..', 'projects'), { recursive: true });
  const { path: folder } = await computer.post('/api/project-folder', { name: 'example', confirm: true });
  assert.ok(folder);
  const board = await computer.post('/api/refresh', {});
  assert.ok(board.lanes[agent.id].connected);
  const chat = await computer.post('/api/new-chat', { agent: agent.id, message: 'danger: private example', folder, confirm: true });
  assert.equal(chat.status, 200, chat.error);
  let pending;
  for (let i = 0; i < 50 && !pending; i++) {
    const snap = await computer.post('/api/refresh', {});
    pending = snap.cards.find((c) => c.needsApproval);
    if (!pending) await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(pending?.title.includes('private example'));
  const response = await wake(wakeToken);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('set-cookie'), null);
  assert.deepEqual(await response.json(), { count: 1 });
});

// server.js registers exact API paths inline. Check both methods even on routes that only offer one.
// Include the public pages, triage variants, a dynamic icon and the static-file fallback too.
const server = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
const routes = new Set([...server.matchAll(/['"](\/api\/[a-z0-9/-]+|\/triage(?:\.txt)?|\/robots\.txt)['"]/gi)].map((m) => m[1]));
const publicPost = new Map([['/api/first-pin', 409], ['/api/login', 401], ['/api/webauthn/login-options', 404],
  ['/api/webauthn/login', 401], ['/api/pair/claim', 200]]);
const getStatus = new Map([['/api/slack-bots', 409], ['/api/commands', 404], ['/api/messages', 404], ['/api/preview-img', 404],
  ['/api/wake', 401], ['/icons/missing.png', 404], ['/unknown', 404]]);
const cookieReads = new Set(['/api/board', '/api/settings', '/api/setup', '/api/notify', '/api/session', '/api/devices',
  '/api/versions', '/api/detect', '/api/welcome']);

// Expected guest and signed-in behavior, independent of the checks used inside each handler.
function browserStatuses(p, method) {
  if (method === 'GET' && p === '/api/hello') return [200, 200];
  if (method === 'POST' && publicPost.has(p)) return [publicPost.get(p), publicPost.get(p)];
  if (p.startsWith('/api/')) {
    // A cookie by itself must never perform an action. Even "lock" needs the board action token.
    if (method === 'POST') return [401, 403];
    return [401, getStatus.get(p) ?? (cookieReads.has(p) ? 200 : 404)];
  }
  if (p.startsWith('/triage')) return method === 'GET' ? [401, 200] : [404, 404];
  const status = getStatus.get(p) ?? 200;
  return [status, status];
}

test('every route with no auth, a wake token, a cookie, and both credentials together', async (t) => {
  const { base, computer } = await start(t);
  const { wakeToken } = await computer.post('/api/setup', change(true));
  assert.ok(wakeToken);
  const cookie = { Cookie: computer.me.cookie };
  const login = { ...cookie, 'X-AgentHub-Token': computer.me.token };
  for (const route of ['/api/board', '/api/hello', '/api/choose', '/api/wake', '/triage', '/triage.txt', '/robots.txt']) assert.ok(routes.has(route), route);
  const paths = [...routes, '/', '/app.js', '/icons/missing.png', '/unknown'];
  for (const p of paths) {
    for (const method of ['GET', 'POST']) {
      const label = `${method} ${p}`;
      const request = async (headers) => {
        const response = await fetch(base + p, { method, headers: { Origin: base, 'Content-Type': 'application/json', ...headers },
          body: method === 'POST' ? '{}' : undefined });
        await response.text();
        return response.status;
      };
      const wakeStatus = label === 'GET /api/wake' ? 200 : 403;
      assert.equal(await request(bearer(wakeToken)), wakeStatus, `wake ${label}`);
      assert.equal(await request({ ...login, ...bearer(wakeToken) }), wakeStatus, `both ${label}`);
      const [anon, signedIn] = browserStatuses(p, method);
      assert.equal(await request({}), anon, `anonymous ${label}`);
      assert.equal(await request(cookie), signedIn, `cookie ${label}`);
    }
  }
  t.diagnostic(`${paths.length} paths × 2 methods × 4 credential combinations`);
});

test('a wake value in the action-token header cannot fall back to a cookie, and unrelated auth is unchanged', async (t) => {
  const { base, computer } = await start(t);
  const get = (extra) => fetch(base + '/api/board', { headers: { Cookie: computer.me.cookie, ...extra } });
  assert.equal((await get({ Authorization: 'Basic example' })).status, 200);
  const { wakeToken } = await computer.post('/api/setup', change(true));
  assert.equal((await get({ 'X-AgentHub-Token': wakeToken })).status, 403);
  assert.equal((await get({ 'X-AgentHub-Token': `${computer.me.token}, ${wakeToken}` })).status, 403);
  assert.equal((await get({ Authorization: `Bearer ${wakeToken}, Bearer ${wakeToken}` })).status, 403);
  assert.equal((await get({ Authorization: 'Basic example' })).status, 200);
});

test('invalid wake credentials never fall through to a logged-in browser or bypass a strict session', async (t) => {
  const { base, computer, wake } = await start(t);
  const { wakeToken } = await computer.post('/api/setup', change(true));
  assert.ok(wakeToken);
  const strict = await computer.post('/api/session', { action: 'mode', mode: 'strict', confirm: true });
  assert.equal(strict.status, 200);
  assert.equal((await wake(wakeToken)).status, 200);
  await computer.post('/api/login', { pin: '12345678' });
  const login = { Cookie: computer.me.cookie, 'X-AgentHub-Token': computer.me.token };
  for (const [method, p, credential] of [
    ['GET', '/api/wake', wakeToken + 'x'], ['GET', '/api/wake?fresh=1', wakeToken],
    ['GET', '/api/board', 'invalid'], ['GET', '/api/board', wakeToken],
    ['HEAD', '/api/wake', wakeToken], ['POST', '/api/wake', wakeToken], ['OPTIONS', '/', wakeToken],
  ]) {
    const r = await fetch(base + p, { method, headers: { ...login, ...bearer(credential) } });
    assert.equal(r.status, 403, `${method} ${p}`);
  }
  assert.equal((await fetch(base + '/api/wake?token=' + wakeToken)).status, 401);
  assert.equal((await computer.get('/api/board')).status, 200);
});
