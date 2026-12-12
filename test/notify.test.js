// "You are needed" alerts: the push encryption and signing, what counts as a new alert, what is (never) said, and the routes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { encryptPayload, vapidAuthorization, createVapid, validEndpoint, sendPush } from '../lib/webpush.js';
import { createNotifier, messageFor, ntfyProblem, isWaiting } from '../lib/notify.js';

const b64u = (b) => Buffer.from(b).toString('base64url');

/** What a browser does with a push: the receiving half of RFC 8291. */
function browserDecrypt(body, ecdh, auth) {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const as = body.subarray(21, 21 + idlen);
  const ct = body.subarray(21 + idlen);
  const ua = ecdh.getPublicKey();
  const ikm = Buffer.from(crypto.hkdfSync('sha256', ecdh.computeSecret(as), auth, Buffer.concat([Buffer.from('WebPush: info\0'), ua, as]), 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  return plain.subarray(0, plain.lastIndexOf(2)).toString('utf8');
}
const subscriber = () => {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return { ecdh, auth, p256dh: b64u(ecdh.getPublicKey()), authB64: b64u(auth) };
};

test('a push is encrypted so only the subscriber can read it, and is the size a push service expects', () => {
  const s = subscriber();
  const body = encryptPayload({ p256dh: s.p256dh, auth: s.authB64 }, '2 waiting on you');
  assert.equal(browserDecrypt(body, s.ecdh, s.auth), '2 waiting on you');
  assert.equal(body.readUInt32BE(16), 4096);
  assert.equal(body[20], 65);
  assert.equal(body.includes('waiting'), false, 'not readable on the wire');
  const other = subscriber();
  assert.throws(() => browserDecrypt(body, other.ecdh, other.auth));
  assert.throws(() => encryptPayload({ p256dh: 'AAAA', auth: s.authB64 }, 'x'), /not valid/);
});

test('the VAPID header is a signed token for the push service, checkable with the public key', () => {
  const v = createVapid();
  const header = vapidAuthorization('https://fcm.googleapis.com/fcm/send/abc', v, 'mailto:agenthub@example.com', 1_000_000_000_000);
  const [, t, k] = /^vapid t=([^,]+), k=(.+)$/.exec(header);
  assert.equal(k, v.publicKey);
  const [h, c, sig] = t.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { typ: 'JWT', alg: 'ES256' });
  const claims = JSON.parse(Buffer.from(c, 'base64url'));
  assert.equal(claims.aud, 'https://fcm.googleapis.com');
  assert.equal(claims.exp, 1_000_000_000 + 12 * 3600);
  const raw = Buffer.from(v.publicKey, 'base64url');
  const key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(raw.subarray(1, 33)), y: b64u(raw.subarray(33)) }, format: 'jwk' });
  assert.equal(crypto.verify('sha256', Buffer.from(`${h}.${c}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')), true);
});

test('only real push services are ever called', async () => {
  assert.equal(validEndpoint('https://fcm.googleapis.com/fcm/send/x'), true);
  assert.equal(validEndpoint('https://web.push.apple.com/x'), true);
  assert.equal(validEndpoint('https://updates.push.services.mozilla.com/wpush/v2/x'), true);
  assert.equal(validEndpoint('https://wns2-par02p.notify.windows.com/x'), true);
  for (const bad of ['http://fcm.googleapis.com/x', 'https://evil.example/x', 'https://127.0.0.1/x', 'https://fcm.googleapis.com.evil.example/x', ['https://u:p', 'fcm.googleapis.com/x'].join('@'), 'https://fcm.googleapis.com:8443/x', 'not a url']) assert.equal(validEndpoint(bad), false, bad);
  const r = await sendPush({ endpoint: 'https://evil.example/x', p256dh: '', auth: '' }, 'x', { vapid: createVapid(), subject: 'mailto:a@example.com', fetchImpl: () => { throw new Error('must not call'); } });
  assert.equal(r.status, 0);
  let seen;
  const s = subscriber();
  await sendPush({ endpoint: 'https://fcm.googleapis.com/fcm/send/abc', p256dh: s.p256dh, auth: s.authB64 }, 'hi', { vapid: createVapid(), subject: 'mailto:a@example.com',
    fetchImpl: async (url, opts) => { seen = { url, opts }; return { status: 201 }; } });
  assert.equal(seen.opts.headers['Content-Encoding'], 'aes128gcm');
  assert.equal(seen.opts.headers.TTL, '3600');
});

const card = (id, status, extra = {}) => ({ id, status, title: `Secret chat ${id}`, lastReply: 'private words', ...extra });
const make = () => {
  const sent = [];
  let t = 1000;
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ah-notify-')), 'notify.json');
  const n = createNotifier(file, { now: () => t, log: () => {}, channels: { mac: async (m) => sent.push(['mac', m]), ntfy: async (c, m) => sent.push(['ntfy', m]), push: async (sub, m) => { sent.push(['push', m]); return { status: 201 }; } } });
  return { n, sent, file, tick: (ms) => { t += ms; } };
};

test('a chat newly needing you is announced once, with a count and nothing from the chat', async () => {
  const { n, sent, tick } = make();
  n.setMac(true);
  n.setNtfy({ enabled: true, url: 'http://100.64.0.5:2586', topic: 'my-secret-topic' });
  n.addSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/abc', p256dh: 'B'.repeat(87), auth: 'a'.repeat(22), name: 'Phone' });
  assert.equal(await n.observe([card('a', 'blocked')]), null, 'the first look only learns what is waiting');
  assert.equal(await n.observe([card('a', 'blocked')]), null, 'still the same chat');
  const r = await n.observe([card('a', 'blocked'), card('b', 'review'), card('c', 'working')]);
  assert.deepEqual(Object.keys(r).sort(), ['mac', 'ntfy', 'push:Phone']);
  assert.deepEqual(sent.map(([c, m]) => `${c}:${m}`).sort(), ['mac:2 waiting on you', 'ntfy:2 waiting on you', 'push:2 waiting on you']);
  assert.equal(JSON.stringify(sent).includes('Secret'), false);
  assert.equal(JSON.stringify(sent).includes('private'), false);
  // a flapping chat is not announced again within 10 minutes; later it is
  sent.length = 0;
  await n.observe([card('a', 'blocked')]);
  await n.observe([card('a', 'blocked'), card('b', 'working')]);
  await n.observe([card('a', 'blocked'), card('b', 'review')]);
  assert.equal(sent.length, 0);
  tick(11 * 60000);
  await n.observe([card('a', 'blocked')]);
  await n.observe([card('a', 'blocked'), card('b', 'review')]);
  assert.equal(sent.length, 3);
  // closed and quiet chats never count
  assert.equal(isWaiting(card('x', 'blocked', { closedAt: 5 })), false);
  assert.equal(isWaiting(card('x', 'idle')), false);
});

test('nothing is sent when nothing is switched on; a gone device is dropped; settings survive a restart', async () => {
  const { n, sent, file } = make();
  await n.observe([]);
  assert.deepEqual(await n.observe([card('a', 'blocked')]), {});
  assert.equal(sent.length, 0);
  const gone = createNotifier(file, { log: () => {}, channels: { push: async () => ({ status: 410 }) } });
  gone.addSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/abc', p256dh: 'B'.repeat(87), auth: 'a'.repeat(22), name: 'Old phone' });
  assert.equal(gone.view().devices.length, 1);
  await gone.fire('test');
  assert.equal(gone.view().devices.length, 0);
  gone.setMac(true);
  const again = createNotifier(file, { log: () => {} });
  assert.equal(again.view().mac, true);
  assert.equal(again.view().publicKey, gone.view().publicKey, 'the signing key is kept');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(n.addSubscription({ endpoint: 'https://evil.example/x', p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) }).error);
});

test('the ntfy address and topic are checked, and the words never change', () => {
  assert.equal(ntfyProblem('http://100.64.0.5:2586', 'my-topic_1'), '');
  assert.equal(ntfyProblem('https://ntfy.example.ts.net', 'abcd'), '');
  for (const [u, t] of [['ftp://x', 'abcd'], ['http://u:p@x', 'abcd'], ['http://x/path', 'abcd'], ['http://x?a=1', 'abcd'], ['nope', 'abcd'], ['http://x', 'ab'], ['http://x', 'has space']]) assert.ok(ntfyProblem(u, t), `${u} ${t}`);
  assert.equal(messageFor(1), '1 waiting on you');
  assert.equal(messageFor(3), '3 waiting on you');
});

import { boot, browser } from './helpers/server.js';

test('the alert settings: anyone logged in sees them, only the computer changes the Mac alert and the ntfy address', async (t) => {
  const srv = await boot();
  t.after(srv.stop);
  const anon = browser(srv.base);
  assert.equal((await anon.get('/api/notify')).status, 401);
  const computer = browser(srv.base);
  await computer.post('/api/login', { pin: '12345678' });
  const phone = browser(srv.base, { phone: true });
  await phone.post('/api/login', { pin: '12345678' });

  const view = await computer.get('/api/notify');
  assert.equal(view.mac, false);
  assert.equal(view.devices.length, 0);
  assert.match(view.publicKey, /^[A-Za-z0-9_-]{87}$/);

  assert.equal((await phone.post('/api/notify', { action: 'mac', on: true, confirm: true })).status, 403);
  assert.equal((await phone.post('/api/notify', { action: 'ntfy', enabled: true, url: 'http://100.64.0.5:2586', topic: 'my-topic', confirm: true })).status, 403);
  assert.equal((await computer.post('/api/notify', { action: 'mac', on: true })).status, 400, 'needs confirming');
  assert.equal((await computer.post('/api/notify', { action: 'mac', on: true, confirm: true })).status, 200);
  assert.equal((await computer.get('/api/notify')).mac, true);
  assert.equal((await computer.post('/api/notify', { action: 'ntfy', enabled: true, url: 'http://x/a', topic: 'my-topic', confirm: true })).status, 400);
  assert.equal((await computer.post('/api/notify', { action: 'ntfy', enabled: true, url: 'http://100.64.0.5:2586', topic: 'my-topic', confirm: true })).status, 200);
  const seenByPhone = await phone.get('/api/notify');
  assert.equal(seenByPhone.ntfy.topic, '', 'the topic is a secret: only the computer sees it');
  assert.equal(seenByPhone.ntfy.set, true);

  // A phone subscribes itself, with real-looking keys; a made-up push address is refused.
  const s = subscriber();
  assert.equal((await phone.post('/api/notify', { action: 'subscribe', endpoint: 'https://evil.example/x', p256dh: s.p256dh, auth: s.authB64, name: 'Phone', confirm: true })).status, 400);
  assert.equal((await phone.post('/api/notify', { action: 'subscribe', endpoint: 'https://fcm.googleapis.com/fcm/send/abc', p256dh: s.p256dh, auth: s.authB64, name: 'Phone', confirm: true })).status, 200);
  assert.equal((await computer.get('/api/notify')).devices.length, 1);
  assert.equal((await phone.post('/api/notify', { action: 'unsubscribe', endpoint: 'https://fcm.googleapis.com/fcm/send/abc', confirm: true })).status, 200);
  assert.equal((await computer.get('/api/notify')).devices.length, 0);
  assert.equal((await phone.post('/api/notify', { action: 'ntfy-nope', confirm: true })).status, 400);
});
