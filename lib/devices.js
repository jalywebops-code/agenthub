// Device trust (Settings → Trusted devices). Each browser keeps a random device id and secret; the board keeps only the
// id and a hash of the secret, in .data/devices.json (mode 600), separate from the PIN and the signing secret, so a PIN
// change (which signs everybody out) does not make you pair every device again.
//
// Modes: 'off' (today: the PIN is enough), 'warn' (an unknown device may log in, and it is written to the log),
// 'enforce' (an unknown device must be approved on the computer itself before it gets a login).
// The computer AgentHub runs on is always trusted after its own PIN login: it is where approvals happen.
//
// What this protects: someone who learns the PIN can no longer start a session from a new device without you
// accepting it on the computer. It does not protect a login cookie and token copied off a trusted device.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomicSync } from './atomic.js';

export const MODES = ['off', 'warn', 'enforce'];
const PENDING_TTL_MS = 5 * 60 * 1000;
const MAX_PENDING = 5;
const MAX_DEVICES = 50;

const ID = /^[a-f0-9]{32}$/;
const SECRET = /^[a-f0-9]{64}$/;
const hash = (secret) => crypto.createHash('sha256').update(`agenthub-device.${secret}`).digest('hex');
const cleanName = (n) => String(n ?? '').replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, 40);

// 300 short, plain words: six of them are about 49 bits, enough to tell two requests apart at a glance.
const WORDS = ('able acid aged also area army atom aunt away back bake ball band bank barn base bath beam bean bear beat bell belt bend bike bird blue boat body bold bolt bone book boot born bowl brew buck bulb bush cafe cage cake calm camp cane card care cart cash cave chef chin chip city clay clip club coal coat code coin cold cook cool cord corn cost crab crew crop cube cure dark dart dash dawn deal deck deep deer desk dial dice dish dock dome door dove down draw drum duck dusk dust each earn east easy echo edge elm epic even fair fall farm fast fawn fern fife film fire firm fish five flag flat flax flip foam fold folk food ford fork form fort fowl frog fuel gain game gate gear gift glad glow goal goat gold golf gong good gown grab gray grid grin grip gulf gull gust hair half hall hand hare harp hawk haze heap heat herb hill hint hive hold home hood hook hope horn hose hull hunt iris iron isle jade jazz jean jolt jump june keen kelp kept kite knee knit lace lake lamb lamp land lane lark lava lawn leaf lean lens lily limb lime line link lion list loaf loft long loom lord lump lung lute made mail main malt many maps mare mask mast meal mean melt mild milk mill mint mist moat mole moon moss moth much nail name navy neat nest nine node noon nose note oats oboe omen once only opal open oral oven pace pack page palm park path peak pear peat pine pink plan plum pond pony pool port pump quay quiz race rail rain ramp reed reef rice ride ring rock roof rope rose ruby rush sage sail salt sand seal seed silk').split(' ');

/** Six words from a request's id and its device: what both screens show so you can tell it is the same request. */
export function fingerprint(pairId, deviceId) {
  const d = crypto.createHash('sha256').update(`pair.${pairId}.${deviceId}`).digest();
  return Array.from({ length: 6 }, (_, i) => WORDS[d[i] % WORDS.length]).join(' ');
}

/** A short "what is this" from the browser's own words (never trusted for anything but the label you read). */
export function describeBrowser(ua) {
  const s = String(ua || '');
  const os = /iPhone|iPad/.test(s) ? 'iPhone/iPad' : /Android/.test(s) ? 'Android' : /Mac OS X/.test(s) ? 'Mac' : /Windows/.test(s) ? 'Windows' : /Linux/.test(s) ? 'Linux' : 'Unknown device';
  const app = /Edg\//.test(s) ? 'Edge' : /Firefox\//.test(s) ? 'Firefox' : /Chrome\/|CriOS/.test(s) ? 'Chrome' : /Safari\//.test(s) ? 'Safari' : 'browser';
  return `${os} · ${app}`;
}

export function createDeviceStore(file, { now = () => Date.now() } = {}) {
  let data = { mode: 'off', devices: [] };
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (MODES.includes(saved.mode)) data.mode = saved.mode;
    if (Array.isArray(saved.devices)) {
      data.devices = saved.devices.filter((d) => d && ID.test(d.id) && /^[a-f0-9]{64}$/.test(d.secretHash))
        .map((d) => ({ id: d.id, name: cleanName(d.name) || 'Device', secretHash: d.secretHash, addedAt: +d.addedAt || 0, lastSeen: +d.lastSeen || 0 }));
    }
  } catch { /* none yet */ }
  const pending = new Map(); // pairId -> { claim, deviceId, secretHash, name, where, at, state }

  const save = () => { fs.mkdirSync(path.dirname(file), { recursive: true }); writeFileAtomicSync(file, `${JSON.stringify(data, null, 2)}\n`); };
  const sweep = () => { for (const [k, p] of pending) if (now() - p.at > PENDING_TTL_MS) pending.delete(k); };
  const find = (id) => data.devices.find((d) => d.id === id);

  const store = {
    get mode() { return data.mode; },
    setMode(mode) {
      if (!MODES.includes(mode)) return { error: 'Mode is off, warn or enforce.' };
      data.mode = mode;
      save();
      return { ok: true };
    },
    /** Whether this id is a trusted device (used on every request, with the id the login cookie carries). */
    isTrusted: (id) => !!id && !!find(id),
    /** Whether the id and secret a browser sends belong to a trusted device (constant-time compare). */
    verify(id, secret) {
      if (!ID.test(String(id)) || !SECRET.test(String(secret))) return false;
      const d = find(id);
      if (!d) return false;
      const a = Buffer.from(d.secretHash);
      const b = Buffer.from(hash(secret));
      if (!crypto.timingSafeEqual(a, b)) return false;
      if (now() - d.lastSeen > 60000) { d.lastSeen = now(); save(); } // at most once a minute
      return true;
    },
    /** Trust a device (the computer's own login, or an approved request). */
    add({ id, secret, name }) {
      if (!ID.test(String(id)) || !SECRET.test(String(secret))) return { error: 'That device identity is not valid.' };
      if (find(id)) return { ok: true };
      if (data.devices.length >= MAX_DEVICES) return { error: `At most ${MAX_DEVICES} trusted devices: revoke one first.` };
      data.devices.push({ id, name: cleanName(name) || 'Device', secretHash: hash(secret), addedAt: now(), lastSeen: now() });
      save();
      return { ok: true };
    },
    revoke(id) {
      const before = data.devices.length;
      data.devices = data.devices.filter((d) => d.id !== id);
      if (data.devices.length === before) return { error: 'There is no such device.' };
      save();
      return { ok: true };
    },
    list: () => data.devices.map(({ id, name, addedAt, lastSeen }) => ({ id, name, addedAt, lastSeen })),
    /** A new device that passed the PIN waits here for an approval on the computer. */
    request({ id, secret, name, where }) {
      sweep();
      if (!ID.test(String(id)) || !SECRET.test(String(secret))) return { error: 'That device identity is not valid.' };
      for (const [k, p] of pending) if (p.deviceId === id) pending.delete(k); // one open request per device
      if (pending.size >= MAX_PENDING) return { error: 'Too many devices are waiting. Answer them on the computer first.' };
      const pairId = crypto.randomBytes(8).toString('hex');
      const claim = crypto.randomBytes(24).toString('hex');
      pending.set(pairId, { claim, deviceId: id, secret, name: cleanName(name) || 'New device', where: String(where || '').slice(0, 60), at: now(), state: 'waiting' });
      return { pairId, claim, words: fingerprint(pairId, id) };
    },
    /** What the computer shows: who is waiting, with the same words the device shows. */
    waiting() {
      sweep();
      return [...pending].filter(([, p]) => p.state === 'waiting')
        .map(([pairId, p]) => ({ pairId, words: fingerprint(pairId, p.deviceId), name: p.name, where: p.where, ageSeconds: Math.round((now() - p.at) / 1000) }));
    },
    decide(pairId, accept) {
      sweep();
      const p = pending.get(pairId);
      if (!p || p.state !== 'waiting') return { error: 'That request is gone (it lasts 5 minutes).' };
      p.state = accept ? 'approved' : 'rejected';
      return { ok: true };
    },
    /** The waiting device asks (with its claim code) whether it was approved; an approval is handed over once. */
    claim(pairId, claim) {
      sweep();
      const p = pending.get(pairId);
      const given = Buffer.from(String(claim));
      const want = Buffer.from(p?.claim || '');
      if (!p || given.length !== want.length || !crypto.timingSafeEqual(given, want)) return { state: 'gone' };
      if (p.state === 'waiting') return { state: 'waiting' };
      pending.delete(pairId);
      if (p.state === 'rejected') return { state: 'rejected' };
      const added = store.add({ id: p.deviceId, secret: p.secret, name: p.name });
      return added.error ? { state: 'gone' } : { state: 'approved', deviceId: p.deviceId };
    },
  };
  return store;
}
