// Strict sessions and passkeys (Settings → Security). Two modes:
//   legacy  today: a login lasts a year (a signed cookie) and the page keeps its action token in its own storage.
//   strict  a login is a random id held only in this program's memory (a restart locks everything), the cookie dies with
//           the browser session, the page keeps its token in memory only, and every request needs that token. Lock wipes
//           it; unlocking is a passkey (Face ID / Touch ID) or the PIN.
// Passkeys (public keys only) and the choice of mode live in .data/passkeys.json (mode 600). Only the computer
// AgentHub runs on may go back from strict to legacy, or lengthen the idle time.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomicSync } from './atomic.js';

export const IDLE_CHOICES = [1, 5, 15, 60];
const MAX_AGE_MS = 12 * 3600 * 1000;
const CHALLENGE_TTL_MS = 2 * 60 * 1000;
const MAX_PASSKEYS = 10;
const cleanName = (n) => String(n ?? '').replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, 40);

export function createSessionStore(file, { now = () => Date.now() } = {}) {
  let data = { mode: 'legacy', idleMinutes: 5, passkeys: [] };
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved.mode === 'strict') data.mode = 'strict';
    if (IDLE_CHOICES.includes(saved.idleMinutes)) data.idleMinutes = saved.idleMinutes;
    if (Array.isArray(saved.passkeys)) {
      data.passkeys = saved.passkeys.filter((p) => p && typeof p.id === 'string' && p.jwk && typeof p.rpId === 'string')
        .map((p) => ({ id: p.id, rpId: p.rpId, jwk: p.jwk, signCount: +p.signCount || 0, name: cleanName(p.name) || 'Passkey', addedAt: +p.addedAt || 0, lastUsed: +p.lastUsed || 0 }));
    }
  } catch { /* none yet */ }
  const sessions = new Map(); // id -> { created, seen, deviceId }
  const challenges = new Map(); // challenge -> { purpose, rpId, at }

  const save = () => { fs.mkdirSync(path.dirname(file), { recursive: true }); writeFileAtomicSync(file, `${JSON.stringify(data, null, 2)}\n`); };
  const sweepChallenges = () => { for (const [k, c] of challenges) if (now() - c.at > CHALLENGE_TTL_MS) challenges.delete(k); };

  return {
    get mode() { return data.mode; },
    get idleMinutes() { return data.idleMinutes; },
    setMode(mode) {
      if (mode !== 'legacy' && mode !== 'strict') return { error: 'Session mode is legacy or strict.' };
      data.mode = mode;
      sessions.clear(); // a change of mode signs everybody out; the caller starts a new session for the device that asked
      save();
      return { ok: true };
    },
    setIdle(minutes) {
      if (!IDLE_CHOICES.includes(minutes)) return { error: `Idle time is one of ${IDLE_CHOICES.join(', ')} minutes.` };
      data.idleMinutes = minutes;
      save();
      return { ok: true };
    },
    // ----- sessions (memory only) -----
    create(deviceId = '') {
      const id = crypto.randomBytes(32).toString('hex');
      sessions.set(id, { created: now(), seen: now(), deviceId });
      return id;
    },
    /** { valid, deviceId } for a session id; a valid one counts as seen now. */
    check(id) {
      const s = sessions.get(String(id));
      if (!s) return { valid: false, deviceId: '' };
      if (now() - s.seen > data.idleMinutes * 60000 || now() - s.created > MAX_AGE_MS) { sessions.delete(String(id)); return { valid: false, deviceId: '' }; }
      s.seen = now();
      return { valid: true, deviceId: s.deviceId };
    },
    end(id) { sessions.delete(String(id)); },
    endAll() { sessions.clear(); },
    // ----- one-time challenges -----
    challenge(purpose, rpId, value) {
      sweepChallenges();
      if (challenges.size >= 100) challenges.delete(challenges.keys().next().value);
      challenges.set(value, { purpose, rpId, at: now() });
      return value;
    },
    /** The challenge is spent whether or not the answer is right. */
    take(value, purpose, rpId) {
      sweepChallenges();
      const c = challenges.get(value);
      challenges.delete(value);
      return !!c && c.purpose === purpose && c.rpId === rpId;
    },
    // ----- passkeys (public keys) -----
    passkeysFor: (rpId) => data.passkeys.filter((p) => p.rpId === rpId),
    passkey: (id, rpId) => data.passkeys.find((p) => p.id === id && p.rpId === rpId),
    list: () => data.passkeys.map(({ id, rpId, name, addedAt, lastUsed }) => ({ id, rpId, name, addedAt, lastUsed })),
    addPasskey({ id, rpId, jwk, signCount, name }) {
      if (data.passkeys.some((p) => p.id === id)) return { error: 'That passkey is already set up.' };
      if (data.passkeys.length >= MAX_PASSKEYS) return { error: `At most ${MAX_PASSKEYS} passkeys: remove one first.` };
      data.passkeys.push({ id, rpId, jwk, signCount, name: cleanName(name) || 'Passkey', addedAt: now(), lastUsed: 0 });
      save();
      return { ok: true };
    },
    usedPasskey(id, signCount) {
      const p = data.passkeys.find((x) => x.id === id);
      if (p) { p.signCount = signCount; p.lastUsed = now(); save(); }
    },
    clearPasskeys() { data.passkeys = []; save(); },
    removePasskey(id) {
      const before = data.passkeys.length;
      data.passkeys = data.passkeys.filter((p) => p.id !== id);
      if (data.passkeys.length === before) return { error: 'There is no such passkey.' };
      save();
      return { ok: true };
    },
  };
}
