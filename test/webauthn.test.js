// Passkeys and strict sessions: the verifier against a software authenticator, the session store, and the whole flow
// against the real server (scratch data folder and scratch home).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { verifyRegistration, verifyAssertion, cborDecode, newChallenge } from '../lib/webauthn.js';
import { createSessionStore } from '../lib/sessions.js';
import { hashPin, tokenMatches, actionToken } from '../lib/auth.js';

// ---------- a software authenticator (what Face ID / Touch ID does, without the face) ----------
const b64u = (b) => Buffer.from(b).toString('base64url');
function head(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  return Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
}
function enc(v) {
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === 'string') return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [enc(k), enc(x)])]);
  throw new Error('test CBOR');
}
function authenticator() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const credId = crypto.randomBytes(32);
  let counter = 0;
  const sha = (x) => crypto.createHash('sha256').update(x).digest();
  const flags = { up: 1, uv: 4, at: 64 };
  return {
    credId: b64u(credId),
    create({ challenge, origin, rpId, uv = true, curve = true }) {
      const cose = new Map([[1, 2], [3, curve ? -7 : -257], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]);
      const cd = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge, origin }));
      const authData = Buffer.concat([sha(rpId), Buffer.from([flags.up | (uv ? flags.uv : 0) | flags.at]), Buffer.alloc(4), Buffer.alloc(16), Buffer.from([0, 32]), credId, enc(cose)]);
      return { clientDataJSON: b64u(cd), attestationObject: b64u(enc(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]))), id: b64u(credId) };
    },
    get({ challenge, origin, rpId, type = 'webauthn.get', count = ++counter }) {
      const cd = Buffer.from(JSON.stringify({ type, challenge, origin }));
      const cnt = Buffer.alloc(4); cnt.writeUInt32BE(count);
      const authData = Buffer.concat([sha(rpId), Buffer.from([flags.up | flags.uv]), cnt]);
      const signature = crypto.sign('sha256', Buffer.concat([authData, sha(cd)]), { key: privateKey, dsaEncoding: 'der' });
      return { id: b64u(credId), clientDataJSON: b64u(cd), authenticatorData: b64u(authData), signature: b64u(signature) };
    },
  };
}
const RP = { rpId: 'agenthub.example.ts.net', origin: 'https://agenthub.example.ts.net' };
const raw = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, k === 'id' ? v : Buffer.from(v, 'base64url')]));

test('CBOR: the shapes a passkey uses', () => {
  const map = new Map([[1, 2], [-2, Buffer.alloc(3, 7)], ['k', 'v']]);
  const back = cborDecode(enc(map)).value;
  assert.equal(back.get(1), 2);
  assert.deepEqual(back.get(-2), Buffer.alloc(3, 7));
  assert.equal(back.get('k'), 'v');
  assert.throws(() => cborDecode(Buffer.from([0xa1])), /ended early/);
});

test('a passkey is accepted once, for this site, with a challenge we issued, unlocked by the person', () => {
  const a = authenticator();
  const challenge = newChallenge();
  const made = raw(a.create({ challenge, ...RP }));
  const ok = verifyRegistration({ ...made, challenge, ...RP });
  assert.equal(ok.error, undefined);
  assert.equal(ok.id, a.credId);
  assert.equal(ok.jwk.crv, 'P-256');
  const bad = (over, make = {}) => verifyRegistration({ ...raw(a.create({ challenge, ...RP, ...make })), challenge, ...RP, ...over });
  assert.match(bad({ challenge: 'other' }).error, /challenge/);
  assert.match(bad({ origin: 'https://evil.example' }).error, /different address/);
  assert.match(bad({ rpId: 'evil.example' }).error, /different site/);
  assert.match(bad({}, { uv: false }).error, /Face ID/);
  assert.match(bad({}, { curve: false }).error, /ES256/);
  assert.match(verifyRegistration({ clientDataJSON: Buffer.from('nope'), attestationObject: Buffer.alloc(3), challenge, ...RP }).error, /not readable/);
});

test('a sign-in is accepted only with the right key, challenge, site and a counter that does not go back', () => {
  const a = authenticator();
  const reg = verifyRegistration({ ...raw(a.create({ challenge: 'c0', ...RP })), challenge: 'c0', ...RP });
  const stored = { jwk: reg.jwk, signCount: 0 };
  const go = (over = {}, get = {}) => verifyAssertion({ ...raw(a.get({ challenge: 'c1', ...RP, ...get })), challenge: 'c1', ...RP, stored, ...over });
  const first = go();
  assert.equal(first.error, undefined);
  assert.equal(first.signCount, 1);
  assert.match(go({ challenge: 'c2' }).error, /challenge/);
  assert.match(go({ origin: 'https://evil.example' }).error, /different address/);
  assert.match(go({ rpId: 'evil.example' }).error, /different site/);
  assert.match(go({}, { type: 'webauthn.create' }).error, /right kind/);
  const other = authenticator();
  assert.match(verifyAssertion({ ...raw(other.get({ challenge: 'c1', ...RP })), challenge: 'c1', ...RP, stored }).error, /signature/);
  assert.match(go({ stored: { jwk: reg.jwk, signCount: 5 } }, { count: 3 }).error, /copied/);
  assert.equal(go({ stored: { jwk: reg.jwk, signCount: 0 } }, { count: 0 }).error, undefined, 'passkeys that always say 0 are fine');
});

test('strict sessions live in memory, expire when idle, end on lock, and challenges are single use', () => {
  let t = 1000;
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ah-ses-')), 'passkeys.json');
  const store = createSessionStore(file, { now: () => t });
  const id = store.create('dev');
  assert.deepEqual(store.check(id), { valid: true, deviceId: 'dev' });
  t += 4 * 60000;
  assert.equal(store.check(id).valid, true, 'seen: the idle clock restarts');
  t += 6 * 60000;
  assert.equal(store.check(id).valid, false, 'idle for more than 5 minutes');
  const again = store.create();
  store.end(again);
  assert.equal(store.check(again).valid, false);
  assert.equal(store.check('made-up').valid, false);
  assert.ok(store.setIdle(7).error);
  assert.ok(store.setIdle(15).ok);
  store.challenge('login', 'h', 'abc');
  assert.equal(store.take('abc', 'register', 'h'), false, 'wrong purpose');
  store.challenge('login', 'h', 'abc');
  assert.equal(store.take('abc', 'login', 'h'), true);
  assert.equal(store.take('abc', 'login', 'h'), false, 'spent');
  store.challenge('login', 'h', 'old');
  t += 3 * 60000;
  assert.equal(store.take('old', 'login', 'h'), false, 'expired');
  store.setMode('strict');
  store.addPasskey({ id: 'k1', rpId: 'h', jwk: { kty: 'EC' }, signCount: 0, name: 'Phone' });
  const again2 = createSessionStore(file);
  assert.equal(again2.mode, 'strict');
  assert.equal(again2.passkeysFor('h').length, 1);
  assert.equal(again2.check(id).valid, false, 'a restart ends every session');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(again2.addPasskey({ id: 'k1', rpId: 'h', jwk: {}, signCount: 0 }).error, 'no duplicates');
});

test('the token check is exact', () => {
  const t = actionToken('s.abc', 'secret');
  assert.equal(tokenMatches('s.abc', t, 'secret'), true);
  assert.equal(tokenMatches('s.abd', t, 'secret'), false);
  assert.equal(tokenMatches('s.abc', '', 'secret'), false);
});

// ---------- the whole flow against the real server ----------
const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
async function boot() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-home-'));
  const data = path.join(home, 'data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'pin'), hashPin('12345678'), { mode: 0o600 });
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'server.js')], {
    env: { PATH: process.env.PATH, HOME: home, AGENTHUB_DATA_DIR: data, AGENTHUB_PORT: String(port) }, stdio: 'ignore' });
  const base = `http://localhost:${port}`;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${base}/api/hello`)).ok) break; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { base, stop: () => child.kill() };
}
function browser(base) {
  const me = { cookie: '', token: '' };
  const call = async (method, p, body, { token = true } = {}) => {
    const headers = { 'Content-Type': 'application/json', Origin: base, ...(me.cookie ? { Cookie: me.cookie } : {}), ...(me.token && token ? { 'X-AgentHub-Token': me.token } : {}) };
    const res = await fetch(`${base}${p}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie');
    if (set) me.cookie = set.split(';')[0].endsWith('=') ? '' : set.split(';')[0];
    const json = await res.json().catch(() => ({}));
    if (json.token) me.token = json.token;
    return { status: res.status, setCookie: set, ...json };
  };
  return { me, get: (p, o) => call('GET', p, undefined, o), post: (p, b, o) => call('POST', p, b, o) };
}

test('strict sessions and passkeys end to end', async (t) => {
  const srv = await boot();
  t.after(srv.stop);
  const rp = { rpId: 'localhost', origin: srv.base };
  const me = browser(srv.base);
  assert.equal((await me.post('/api/login', { pin: '12345678' })).status, 200);
  assert.equal((await me.get('/api/session')).mode, 'legacy');

  // Set up a passkey: only when logged in, only for this address.
  const anon = browser(srv.base);
  assert.equal((await anon.post('/api/webauthn/register-options', {})).status, 401);
  const phone = authenticator();
  assert.equal((await me.post('/api/webauthn/register-options', {})).status, 403, 'a login alone cannot add a passkey');
  assert.equal((await me.post('/api/webauthn/register-options', { pin: '00000000' })).status, 403);
  const opts = await me.post('/api/webauthn/register-options', { pin: '12345678' });
  assert.equal(opts.rpId, 'localhost');
  const made = phone.create({ challenge: opts.challenge, ...rp });
  assert.equal((await me.post('/api/webauthn/register', { ...made, name: 'My phone' })).status, 200);
  assert.equal((await me.post('/api/webauthn/register', { ...made, name: 'again' })).status, 400, 'the challenge is single use');
  assert.equal((await me.get('/api/session')).passkeys.length, 1);
  assert.equal((await (await fetch(`${srv.base}/api/hello`)).json()).passkey, true);

  const oldLegacy = me.me.cookie;
  const oldToken = me.me.token;
  // Strict: the old login is gone, the new one is a session cookie with no expiry date, and reads need the token.
  const flip = await me.post('/api/session', { action: 'mode', mode: 'strict', confirm: true });
  assert.equal(flip.status, 200);
  assert.doesNotMatch(flip.setCookie, /Max-Age/);
  assert.match(me.me.cookie, /=s\./);
  assert.equal((await me.get('/api/session')).mode, 'strict');
  assert.equal((await me.get('/api/session', { token: false })).status, 401, 'a cookie alone shows nothing');
  assert.equal((await me.get('/triage.txt')).status, 403, 'the plain-text summary cannot be read around the token');

  // Lock ends the session at once, here and on the server.
  const keep = me.me.cookie;
  const keepToken = me.me.token;
  assert.equal((await me.post('/api/lock', {})).status, 200);
  const replay = browser(srv.base);
  replay.me.cookie = keep; replay.me.token = keepToken;
  assert.equal((await replay.get('/api/session')).status, 401, 'a locked session cannot be used again');

  // Unlock with the passkey: no PIN.
  const door = browser(srv.base);
  const ask = await door.post('/api/webauthn/login-options', {});
  assert.equal(ask.status, 200);
  assert.deepEqual(ask.allow, [phone.credId]);
  const login = await door.post('/api/webauthn/login', phone.get({ challenge: ask.challenge, ...rp }));
  assert.equal(login.status, 200);
  assert.equal((await door.get('/api/session')).passkeys.length, 1);
  // The same answer cannot be replayed, and a wrong one counts as a failure.
  assert.equal((await browser(srv.base).post('/api/webauthn/login', phone.get({ challenge: ask.challenge, ...rp }))).status, 401);
  const stranger = authenticator();
  const ask2 = await browser(srv.base).post('/api/webauthn/login-options', {});
  assert.equal((await browser(srv.base).post('/api/webauthn/login', stranger.get({ challenge: ask2.challenge, ...rp }))).status, 401);

  // PIN still works as the fallback; only the computer may go back to legacy; a PIN change signs strict sessions out.
  const pin = browser(srv.base);
  assert.equal((await pin.post('/api/login', { pin: '12345678' })).status, 200);
  assert.equal((await pin.get('/api/session')).mode, 'strict');
  assert.equal((await door.post('/api/pin', { current: '12345678', next: '87654321', confirm: true })).status, 200);
  assert.equal((await pin.get('/api/session')).status, 401);
  assert.equal((await door.get('/api/session')).status, 200);
  assert.equal((await door.post('/api/session', { action: 'idle', minutes: 15, confirm: true })).status, 200);
  assert.equal((await door.post('/api/session', { action: 'idle', minutes: 7, confirm: true })).status, 400);
  assert.equal((await door.post('/api/session', { action: 'mode', mode: 'legacy', confirm: true })).status, 200);
  assert.equal((await door.get('/api/session')).mode, 'legacy');
  // The year-long login from before strict mode does not come back to life when going back to legacy.
  const ghost = browser(srv.base);
  ghost.me.cookie = oldLegacy; ghost.me.token = oldToken;
  assert.equal((await ghost.get('/api/session')).status, 401);
  // A PIN change removes every passkey (one set up by someone else must not outlive it).
  assert.equal((await door.get('/api/session')).passkeys.length, 0);
});
