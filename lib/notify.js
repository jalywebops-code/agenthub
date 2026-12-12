// "You are needed" alerts. When a chat newly lands in Needs you (Blocked or Review), AgentHub tells you through whatever
// you switched on: a Mac notification with a chime (this computer, works with no browser open), Web Push to the phones
// and computers you subscribed (a notification with the device's own sound), and/or a message to your own ntfy server.
// Every message is content-free: "2 waiting on you". Never a chat title, an agent's words or a path.
// Settings live in .data/notify.json (mode 600): the ntfy address, the subscriptions and the push signing key.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { writeFileAtomicSync } from './atomic.js';
import { createVapid, sendPush, validEndpoint } from './webpush.js';

const SUPPRESS_MS = 10 * 60 * 1000; // the same chat is announced once per 10 minutes, however often its status flips
const MAX_SUBS = 20;
const SUBJECT = 'mailto:agenthub@example.com';

export const isWaiting = (c) => (c.status === 'blocked' || c.status === 'review') && !c.closedAt;

/** The one sentence every channel carries. */
export function messageFor(waiting) {
  return waiting === 1 ? '1 waiting on you' : `${waiting} waiting on you`;
}

/** An ntfy address and topic you typed: both checked, since the board will send to them. */
export function ntfyProblem(url, topic) {
  let u;
  try { u = new URL(String(url)); } catch { return 'The ntfy address must be a full address, like http://100.64.0.5:2586.'; }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) return 'The ntfy address is just http(s)://host:port, with no login, path or query.';
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(String(topic))) return 'The topic is 4 to 64 letters, digits, - or _. Make it hard to guess: anyone who knows it can read these alerts.';
  return '';
}

function macNotify(text) {
  return new Promise((resolve, reject) => {
    // The text is ours (digits and fixed words), never from a chat.
    execFile('osascript', ['-e', `display notification "${text.replace(/[^\w ,.:!-]/g, '')}" with title "AgentHub" sound name "Glass"`], { timeout: 8000 }, (e) => (e ? reject(e) : resolve()));
  });
}

async function ntfySend({ url, topic }, text, fetchImpl = fetch) {
  const res = await fetchImpl(`${new URL(url).origin}/${topic}`, { method: 'POST', body: text, headers: { Title: 'AgentHub', Priority: 'high', Tags: 'bell' }, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`ntfy answered ${res.status}`);
}

export function createNotifier(file, { now = () => Date.now(), channels = {}, log = (m) => console.error(m) } = {}) {
  let data = { mac: false, ntfy: { enabled: false, url: '', topic: '' }, subs: [], vapid: null };
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    data.mac = s.mac === true;
    if (s.ntfy && !ntfyProblem(s.ntfy.url, s.ntfy.topic)) data.ntfy = { enabled: s.ntfy.enabled === true, url: s.ntfy.url, topic: s.ntfy.topic };
    if (Array.isArray(s.subs)) data.subs = s.subs.filter((x) => x && validEndpoint(x.endpoint) && x.p256dh && x.auth).map((x) => ({ endpoint: x.endpoint, p256dh: x.p256dh, auth: x.auth, name: String(x.name || 'Device').slice(0, 40), addedAt: +x.addedAt || 0 }));
    if (s.vapid?.privateJwk && s.vapid?.publicKey) data.vapid = s.vapid;
  } catch { /* none yet */ }
  const send = {
    mac: channels.mac || macNotify,
    ntfy: channels.ntfy || ((cfg, text) => ntfySend(cfg, text)),
    push: channels.push || ((sub, text) => sendPush(sub, text, { vapid: data.vapid, subject: SUBJECT })),
  };
  const save = () => { fs.mkdirSync(path.dirname(file), { recursive: true }); writeFileAtomicSync(file, `${JSON.stringify(data, null, 2)}\n`); };
  const vapid = () => { if (!data.vapid) { data.vapid = createVapid(); save(); } return data.vapid; };

  let known = null; // ids waiting last time; null until the first look (a restart announces nothing)
  const announced = new Map(); // id -> when

  const notifier = {
    get publicKey() { return vapid().publicKey; },
    view: () => ({ mac: data.mac, ntfy: { ...data.ntfy }, devices: data.subs.map((s) => ({ endpoint: s.endpoint.slice(-12), name: s.name, addedAt: s.addedAt })), publicKey: vapid().publicKey }),
    setMac(on) { data.mac = !!on; save(); },
    setNtfy({ enabled, url, topic }) {
      if (enabled) { const bad = ntfyProblem(url, topic); if (bad) return { error: bad }; data.ntfy = { enabled: true, url: new URL(url).origin, topic }; } else data.ntfy.enabled = false;
      save();
      return { ok: true };
    },
    addSubscription({ endpoint, p256dh, auth, name }) {
      if (!validEndpoint(endpoint)) return { error: 'That is not a push service address a browser hands out.' };
      if (!/^[A-Za-z0-9_-]{80,100}$/.test(String(p256dh)) || !/^[A-Za-z0-9_-]{20,30}$/.test(String(auth))) return { error: 'The subscription keys are not valid.' };
      data.subs = data.subs.filter((s) => s.endpoint !== endpoint);
      if (data.subs.length >= MAX_SUBS) return { error: `At most ${MAX_SUBS} devices: remove one first.` };
      data.subs.push({ endpoint, p256dh, auth, name: String(name || 'Device').replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, 40) || 'Device', addedAt: now() });
      save();
      return { ok: true };
    },
    removeSubscription(endpoint) {
      const before = data.subs.length;
      data.subs = data.subs.filter((s) => s.endpoint !== endpoint);
      if (data.subs.length !== before) save();
      return { ok: data.subs.length !== before };
    },
    /** Send `text` through every switched-on channel. Returns what each did, never throws. */
    async fire(text) {
      const out = {};
      const run = async (name, fn) => { try { await fn(); out[name] = 'sent'; } catch (e) { out[name] = e.message; log(`[notify] ${name}: ${e.message}`); } };
      const jobs = [];
      if (data.mac) jobs.push(run('mac', () => send.mac(text)));
      if (data.ntfy.enabled) jobs.push(run('ntfy', () => send.ntfy(data.ntfy, text)));
      for (const sub of [...data.subs]) {
        jobs.push(run(`push:${sub.name}`, async () => {
          const r = await send.push(sub, text);
          if (r.status === 404 || r.status === 410) { notifier.removeSubscription(sub.endpoint); throw new Error('the device unsubscribed, removed it'); }
          if (r.status && r.status >= 300) throw new Error(`the push service answered ${r.status}`);
        }));
      }
      await Promise.all(jobs);
      return out;
    },
    /** Look at the board: announce chats that newly need you. The first look only learns what is already waiting. */
    async observe(cards) {
      const waiting = cards.filter(isWaiting);
      const ids = new Set(waiting.map((c) => c.id));
      const first = known === null;
      const fresh = waiting.filter((c) => !first && !known.has(c.id) && !(announced.has(c.id) && now() - announced.get(c.id) < SUPPRESS_MS));
      known = ids;
      if (!fresh.length) return null;
      for (const c of fresh) announced.set(c.id, now());
      for (const [k, t] of announced) if (now() - t > SUPPRESS_MS) announced.delete(k);
      return notifier.fire(messageFor(waiting.length));
    },
  };
  return notifier;
}
