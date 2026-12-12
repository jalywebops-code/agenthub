// Device trust: the store (pairing state machine), fingerprints, device-bound cookies, and the whole thing over HTTP.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createDeviceStore, fingerprint, describeBrowser } from '../lib/devices.js';
import { makeSessionCookie, readSessionCookie } from '../lib/auth.js';

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ah-dev-'));
const identity = () => ({ id: crypto.randomBytes(16).toString('hex'), secret: crypto.randomBytes(32).toString('hex') });

test('a device is trusted by id and secret; only a hash of the secret is stored, and the file is private', () => {
  const file = path.join(dir(), 'devices.json');
  const store = createDeviceStore(file);
  const d = identity();
  assert.equal(store.verify(d.id, d.secret), false);
  assert.ok(store.add({ ...d, name: 'Phone' }).ok);
  assert.equal(store.verify(d.id, d.secret), true);
  assert.equal(store.verify(d.id, 'f'.repeat(64)), false, 'wrong secret');
  assert.equal(store.verify('nope', d.secret), false);
  assert.equal(fs.readFileSync(file, 'utf8').includes(d.secret), false);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(createDeviceStore(file).verify(d.id, d.secret), true, 'survives a restart');
  assert.ok(store.revoke(d.id).ok);
  assert.equal(store.isTrusted(d.id), false);
  assert.ok(store.revoke(d.id).error);
});

test('the mode is off, warn or enforce, and is remembered', () => {
  const file = path.join(dir(), 'devices.json');
  const store = createDeviceStore(file);
  assert.equal(store.mode, 'off');
  assert.ok(store.setMode('maybe').error);
  store.setMode('enforce');
  assert.equal(createDeviceStore(file).mode, 'enforce');
});

test('a new device waits, shows the same words on both screens, and gets in only once approved, once', () => {
  let t = 1000;
  const store = createDeviceStore(path.join(dir(), 'devices.json'), { now: () => t });
  const d = identity();
  const asked = store.request({ ...d, name: 'iPhone · Safari', where: 'network 100.64.0.9' });
  assert.equal(asked.words.split(' ').length, 6);
  assert.equal(store.waiting()[0].words, asked.words, 'the computer shows the same words');
  assert.deepEqual(store.claim(asked.pairId, asked.claim), { state: 'waiting' });
  assert.deepEqual(store.claim(asked.pairId, 'x'.repeat(48)), { state: 'gone' }, 'a wrong claim code learns nothing');
  assert.equal(store.isTrusted(d.id), false);
  assert.ok(store.decide(asked.pairId, true).ok);
  assert.equal(store.isTrusted(d.id), false, 'approved is not trusted until the device collects it');
  assert.equal(store.claim(asked.pairId, asked.claim).state, 'approved');
  assert.equal(store.isTrusted(d.id), true);
  assert.deepEqual(store.claim(asked.pairId, asked.claim), { state: 'gone' }, 'handed over once');
});

test('a rejected or expired request never gets in; waiting devices are capped', () => {
  let t = 1000;
  const store = createDeviceStore(path.join(dir(), 'devices.json'), { now: () => t });
  const a = identity();
  const r = store.request({ ...a, name: 'x' });
  store.decide(r.pairId, false);
  assert.deepEqual(store.claim(r.pairId, r.claim), { state: 'rejected' });
  assert.equal(store.isTrusted(a.id), false);
  const b = identity();
  const old = store.request({ ...b });
  t += 6 * 60 * 1000;
  assert.deepEqual(store.claim(old.pairId, old.claim), { state: 'gone' });
  assert.ok(store.decide(old.pairId, true).error);
  for (let i = 0; i < 5; i++) assert.ok(store.request(identity()).pairId);
  assert.ok(store.request(identity()).error);
});

test('fingerprints differ per request and device; the browser label is plain', () => {
  assert.notEqual(fingerprint('aa', 'd1'), fingerprint('bb', 'd1'));
  assert.notEqual(fingerprint('aa', 'd1'), fingerprint('aa', 'd2'));
  assert.equal(fingerprint('aa', 'd1'), fingerprint('aa', 'd1'));
  assert.equal(describeBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit Safari/604.1'), 'iPhone/iPad · Safari');
});

test('a login cookie can carry its device; changing the secret or one character invalidates it', () => {
  const dev = crypto.randomBytes(16).toString('hex');
  const plain = makeSessionCookie('s1');
  assert.deepEqual(readSessionCookie(plain, 's1'), { valid: true, deviceId: '' });
  const bound = makeSessionCookie('s1', { deviceId: dev });
  assert.deepEqual(readSessionCookie(bound, 's1'), { valid: true, deviceId: dev });
  assert.equal(readSessionCookie(bound, 's2').valid, false, 'a PIN change (new secret) signs it out');
  assert.equal(readSessionCookie(`${bound.slice(0, -1)}0`, 's1').valid, false);
  assert.equal(readSessionCookie(bound.replace(dev, crypto.randomBytes(16).toString('hex')), 's1').valid, false, 'the device cannot be swapped');
  assert.equal(readSessionCookie(makeSessionCookie('s1', { now: 1 }), 's1').valid, false, 'expired');
  assert.equal(readSessionCookie('', 's1').valid, false);
});

// ---------- the whole flow, against the real server in a scratch data folder (and a scratch home, so no real chats are read) ----------
import { spawn } from 'node:child_process';
import net from 'node:net';
import { hashPin } from '../lib/auth.js';

const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

async function boot() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-home-'));
  const data = path.join(home, 'data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'pin'), hashPin('12345678'), { mode: 0o600 });
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'server.js')], {
    env: { PATH: process.env.PATH, HOME: home, AGENTHUB_DATA_DIR: data, AGENTHUB_PORT: String(port) }, stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${base}/api/hello`)).ok) break; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { base, port, stop: () => child.kill() };
}

/** A browser: its cookie and token, from the computer itself or from a phone (forwarded, so never "this computer"). */
function browser(base, { phone = false } = {}) {
  const me = { cookie: '', token: '' };
  const call = async (method, p, body) => {
    const headers = { 'Content-Type': 'application/json', Origin: base, ...(me.cookie ? { Cookie: me.cookie } : {}), ...(me.token ? { 'X-AgentHub-Token': me.token } : {}), ...(phone ? { 'X-Forwarded-For': '100.64.0.9' } : {}) };
    const res = await fetch(`${base}${p}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie');
    if (set) me.cookie = set.split(';')[0];
    const json = await res.json().catch(() => ({}));
    if (json.token) me.token = json.token;
    return { status: res.status, ...json };
  };
  return { me, get: (p) => call('GET', p), post: (p, b) => call('POST', p, b) };
}

test('device trust end to end: a new device waits for the computer, gets in once approved, and is cut off when revoked', async (t) => {
  const srv = await boot();
  t.after(srv.stop);
  const computer = browser(srv.base);
  const phone = browser(srv.base, { phone: true });
  const mine = identity();
  const theirs = identity();

  // Off (today): the PIN is enough, from anywhere.
  assert.equal((await computer.post('/api/login', { pin: '12345678', device: mine })).status, 200);
  assert.equal((await phone.post('/api/login', { pin: '12345678' })).status, 200);
  assert.equal((await phone.get('/api/devices')).mode, 'off');

  // Only the computer may turn it on, and it keeps its own way in.
  assert.equal((await phone.post('/api/devices', { action: 'mode', mode: 'enforce', device: theirs, confirm: true })).status, 403);
  assert.equal((await computer.post('/api/devices', { action: 'mode', mode: 'enforce', device: mine, confirm: true })).status, 200);
  assert.equal((await computer.get('/api/devices')).mode, 'enforce');
  assert.equal((await phone.get('/api/devices')).status, 401, 'a login from before is not honoured any more');

  // A wrong PIN never gets as far as pairing; a right one waits.
  assert.equal((await browser(srv.base, { phone: true }).post('/api/login', { pin: '00000000', device: theirs })).status, 401);
  const fresh = browser(srv.base, { phone: true });
  const asked = await fresh.post('/api/login', { pin: '12345678', device: theirs });
  assert.equal(asked.status, 202);
  assert.equal(fresh.me.cookie, '', 'no login until approved');
  assert.deepEqual((await fresh.post('/api/pair/claim', { pairId: asked.pairId, claim: asked.claim })).state, 'waiting');
  assert.equal((await fresh.post('/api/pair/claim', { pairId: asked.pairId, claim: 'x'.repeat(48) })).state, 'gone');

  // The computer sees the same words; the phone cannot decide.
  const seen = await computer.get('/api/devices');
  assert.equal(seen.waiting.length, 1);
  assert.equal(seen.waiting[0].words, asked.words);
  assert.equal((await fresh.post('/api/devices', { action: 'approve', pairId: asked.pairId, confirm: true })).status, 401, 'not even logged in');
  assert.equal((await computer.post('/api/devices', { action: 'approve', pairId: asked.pairId })).status, 400, 'needs confirming');
  assert.equal((await computer.post('/api/devices', { action: 'approve', pairId: asked.pairId, confirm: true })).status, 200);

  const claimed = await fresh.post('/api/pair/claim', { pairId: asked.pairId, claim: asked.claim });
  assert.equal(claimed.state, 'approved');
  const asPhone = await fresh.get('/api/devices');
  assert.equal(asPhone.status, 200);
  assert.deepEqual(asPhone.waiting, [], 'a phone never sees the waiting list');
  assert.equal(asPhone.devices.length, 2);
  assert.equal((await fresh.post('/api/devices', { action: 'revoke', id: theirs.id, confirm: true })).status, 403, 'a phone cannot revoke');

  // Next time, the PIN alone is enough from that device.
  const again = browser(srv.base, { phone: true });
  assert.equal((await again.post('/api/login', { pin: '12345678', device: theirs })).status, 200);

  // Revoked: its logins stop working at once, and it has to be approved again.
  assert.equal((await computer.post('/api/devices', { action: 'revoke', id: theirs.id, confirm: true })).status, 200);
  assert.equal((await again.get('/api/devices')).status, 401);
  assert.equal((await fresh.get('/api/devices')).status, 401);
  assert.equal((await browser(srv.base, { phone: true }).post('/api/login', { pin: '12345678', device: theirs })).status, 202);
  assert.equal((await browser(srv.base, { phone: true }).post('/api/login', { pin: '12345678' })).status, 409, 'no device identity: refused with a reason');

  // A PIN change signs everybody out but not the trust: the computer logs straight back in.
  assert.equal((await computer.post('/api/pin', { current: '12345678', next: '87654321', confirm: true })).status, 200);
  assert.equal((await computer.get('/api/devices')).status, 200, 'this device keeps its login across the PIN change');
  assert.equal((await browser(srv.base).post('/api/login', { pin: '87654321', device: mine })).status, 200);
});

test('warn mode lets an unknown device in', async (t) => {
  const srv = await boot();
  t.after(srv.stop);
  const computer = browser(srv.base);
  await computer.post('/api/login', { pin: '12345678', device: identity() });
  assert.equal((await computer.post('/api/devices', { action: 'mode', mode: 'warn', confirm: true })).status, 200);
  const phone = browser(srv.base, { phone: true });
  assert.equal((await phone.post('/api/login', { pin: '12345678', device: identity() })).status, 200);
  assert.equal((await phone.get('/api/devices')).status, 200);
});
