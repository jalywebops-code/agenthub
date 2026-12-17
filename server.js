// AgentHub — standalone multi-agent control board. Plain Node, no dependencies.
// Start: npm start   (or: node server.js)
//
// Network: listens only on loopback, the computer's home-WiFi address and its Tailscale
// address. Never 0.0.0.0, never public. Every device must enter the PIN, this computer included.
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { config, ROOT } from './lib/config.js';
import { demoRefusal, demoVersions } from './lib/demo.js';
import { writeFileAtomicSync } from './lib/atomic.js';
import { onBoard, refresh, getSnapshot, pageIsCurrent, findCard, startPolling, publicCard, LANES, RESTARTABLE, delegations, readNow, schedule } from './lib/board.js';
import { CONTINUE_MESSAGE } from './lib/schedule.js';
import { askAgent, HARNESS_NAMES } from './lib/ask.js';
import { handOff } from './lib/handoff.js';
import { cannotDelegate } from './lib/delegate.js';
import { buildIcons } from './lib/icons.js';
import * as preview from './lib/preview.js';
import { STATIC_COMMANDS } from './lib/commands.js';
import { triageText, triageHtml } from './lib/triage.js';
import * as closedCards from './lib/closed.js';
import { DEFER_MESSAGE, RESUME_MESSAGE, canDefer, deferMismatch } from './lib/defer.js';
import { suggestPrompt, suggestNewChatPrompt, suggestKey, suggestAgent, cleanSuggestion, cleanDraft, PURPOSES, maxFor } from './lib/suggest.js';

// Suggested replies, one per agent message (bounded).
const suggestions = new Map();
import { run } from './lib/util.js';
import { checkChoice, cardMoved, replyChoiceMessage, stillAsking } from './lib/choices.js';
import { checkNewChat, chatTitle } from './lib/newchat.js';
import { createProjectFolder, forgetFolderList } from './lib/projects.js';
import { saveImage, resolveImages, pruneImages, MAX_IMAGE_BYTES } from './lib/uploads.js';
import { cardsForAge } from './lib/status.js';
import { encodeBody } from './lib/http.js';
import { readSettings, cleanSettings, writeSettings } from './lib/settings.js';
import { loadSetup, writeSetup, applyChanges, ACCENTS, expandHome, isPrivateAddress } from './lib/setup.js';
import { fromThisComputer } from './lib/local.js';
import { bots as slackBots } from './lib/lanes/slack.js';
import { hasToken as hasSlackToken, checkToken as checkSlackToken, saveToken as saveSlackToken, removeToken as removeSlackToken } from './lib/slack_token.js';
import { isHomeInterface } from './lib/platform.js';
import { restartBoard } from './lib/service.js';
import { acpPresets, detect, mergeChanges, detectEnv, warmShellPath, museInstallation } from './lib/detect.js';
import { testAgent } from './lib/agent_test.js';
import { welcomeChecks, LINKS } from './lib/welcome.js';
import { keychainService } from './lib/usage.js';
import { serviceLabel } from './lib/service.js';
import { createPromotions, promotionStamp, publicFailure, readPromotionConfig, validPromotionRequest } from './lib/private-promotion.js';
import { createRunner } from './lib/promotion-runner.js';
import { versions } from './lib/versions.js';
import { hashPin, verifyPin, validPin, isHashed, actionToken, checkAction, failureKeys, changePin, saveFailures, loadFailures, cookieName, makeSessionCookie, readSessionCookie, SESSION_MAX_AGE, tokenMatches } from './lib/auth.js';
import { createDeviceStore, describeBrowser } from './lib/devices.js';
import { createSessionStore, IDLE_CHOICES } from './lib/sessions.js';
import { createNotifier, isWaiting, messageFor } from './lib/notify.js';
import { createWakeStore } from './lib/wake.js';
import { verifyRegistration, verifyAssertion, newChallenge, fromB64u } from './lib/webauthn.js';

// ---------- secrets kept on this computer only ----------
fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
function readOrCreate(name, make) {
  const file = path.join(config.dataDir, name);
  if (!fs.existsSync(file)) fs.writeFileSync(file, make(), { mode: 0o600 });
  return fs.readFileSync(file, 'utf8').trim();
}
// The PIN is kept only as a salted hash. An older plain-text PIN is converted in place (same PIN, now unreadable).
// With no PIN set yet, nobody can log in until you run `npm run set-pin` on this computer.
const PIN_FILE = path.join(config.dataDir, 'pin');
let PIN_HASH = fs.existsSync(PIN_FILE) ? fs.readFileSync(PIN_FILE, 'utf8').trim() : '';
if (PIN_HASH && !isHashed(PIN_HASH)) {
  PIN_HASH = hashPin(PIN_HASH);
  writeFileAtomicSync(PIN_FILE, PIN_HASH);
}
let SECRET = readOrCreate('secret', () => crypto.randomBytes(32).toString('hex')); // replaced by a PIN change
// Login cookie names come from cookieName(host) in lib/auth.js (one per port).
// Device trust (lib/devices.js): who may start a session. Kept apart from the PIN and the secret, so a PIN change
// signs everyone out without making you pair every device again.
const DEVICES = createDeviceStore(path.join(config.dataDir, 'devices.json'));
const makeCookie = (deviceId = '') => makeSessionCookie(SECRET, { deviceId });
// "You are needed" alerts (lib/notify.js): told after every read of the agents, never in the demo.
const NOTIFY = createNotifier(path.join(config.dataDir, 'notify.json'));
const WAKE = createWakeStore(path.join(config.dataDir, 'wake-token'), config.features.wakeToken);
if (!config.demo) onBoard((snap) => { NOTIFY.observe(snap.cards).catch((e) => console.error('[notify]', e.message)); });
// Strict sessions and passkeys (lib/sessions.js): sessions held only in memory, passkey public keys on disk.
const SESSIONS = createSessionStore(path.join(config.dataDir, 'passkeys.json'));
/** The login cookie's verdict. A cookie of a revoked device never works; in enforce mode only a trusted device's does. */
function sessionOf(raw) {
  const text = String(raw || '');
  const strict = SESSIONS.mode === 'strict';
  // A strict login is "s.<random id>" known only to this program's memory; a legacy one is a signed cookie. Each mode
  // refuses the other's, so switching mode signs everybody out.
  const s = text.startsWith('s.') ? (strict ? SESSIONS.check(text.slice(2)) : { valid: false, deviceId: '' })
    : strict ? { valid: false, deviceId: '' } : readSessionCookie(text, SECRET);
  if (!s.valid) return s;
  if (s.deviceId ? !DEVICES.isTrusted(s.deviceId) : DEVICES.mode === 'enforce') return { valid: false, deviceId: '' };
  return s;
}
/** Answer with a new login for `deviceId`: the cookie, and the action token the page keeps (in memory only when strict). */
function issueSession(req, res, name, deviceId = '', body = {}) {
  const old = readCookie(req, name);
  if (old.startsWith('s.')) SESSIONS.end(old.slice(2));
  const strict = SESSIONS.mode === 'strict';
  const fresh = strict ? `s.${SESSIONS.create(deviceId)}` : makeCookie(deviceId);
  const secure = req.headers['x-forwarded-proto'] === 'https' || !!req.headers['tailscale-user-login'];
  // The action token is handed out only here: the page keeps it (separate per port), so a cookie that leaks to another
  // site on the same host name can't be used to act.
  return send(res, 200, { ok: true, ...body, session: SESSIONS.mode, token: actionToken(fresh, SECRET) }, {
    'Set-Cookie': `${name}=${fresh}; Path=/; HttpOnly; SameSite=Strict${strict ? '' : `; Max-Age=${SESSION_MAX_AGE}`}${secure ? '; Secure' : ''}`,
  });
}
/** After the PIN or a passkey was right: apply device trust, then log in (or make the device wait for approval). */
async function finishLogin(req, res, name, device, how) {
  const ip = clientIp(req);
  const peer = req.socket.remoteAddress || '';
  const message = how === 'passkey' ? '[logged in with a passkey]' : '[logged in]';
  // A device the board knows gets a login tied to it; an unknown one depends on the mode.
  if (device && DEVICES.verify(device.id, device.secret)) {
    audit({ kind: 'login', message, ok: true, ip, peer }).catch(() => {});
    return issueSession(req, res, name, device.id);
  }
  const mode = DEVICES.mode;
  if (mode === 'enforce') {
    // The computer itself is always trusted after its PIN: it is where new devices are approved.
    if (isLocalRequest(req) && device) {
      const added = DEVICES.add({ ...device, name: 'This computer' });
      if (!added.error) {
        await audit({ kind: 'device-trusted', message: '[this computer trusted itself]', ok: true, peer });
        return issueSession(req, res, name, device.id);
      }
    }
    const asked = device ? DEVICES.request({ ...device, name: String(device.name || '').trim() || describeBrowser(req.headers['user-agent']), where: isLocalRequest(req) ? 'this computer' : `network ${ip}` }) : { error: 'Reload the page: this browser has not set up its device identity yet.' };
    if (asked.error) return send(res, 409, { error: asked.error });
    await audit({ kind: 'device-pending', message: `[new device waiting for approval: ${asked.words}]`, ok: true, ip, peer });
    return send(res, 202, { pending: true, pairId: asked.pairId, claim: asked.claim, words: asked.words });
  }
  if (mode === 'warn') await audit({ kind: 'unknown-device', message: `[login from a device that is not trusted: ${describeBrowser(req.headers['user-agent'])}]`, ok: true, ip, peer });
  audit({ kind: 'login', message, ok: true, ip, peer }).catch(() => {});
  return issueSession(req, res, name);
}
/** The site name and origin a passkey is tied to: the page's own address (a passkey set up elsewhere never works here). */
function relyingParty(req) {
  return { rpId: String(req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase(), origin: String(req.headers.origin || '') };
}
// In strict mode every request needs the page's token, reads too, except these (a picture tag cannot send it).
const STRICT_OPEN = new Set(['/api/hello', '/api/preview-img']);
function readCookie(req, name) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) { try { return decodeURIComponent(v.join('=')); } catch { return ''; } }
  }
  return '';
}

// ---------- network addresses ----------
const isLoopback = (a) => a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
const isPrivateLan = (a) => /^10\./.test(a) || /^192\.168\./.test(a) || /^172\.(1[6-9]|2\d|3[01])\./.test(a);
const isTailscale = (a) => { const [x, y] = a.split('.').map(Number); return x === 100 && y >= 64 && y <= 127; };

function wantedAddresses() {
  const out = new Map([['127.0.0.1', 'local']]);
  if (config.demo) return out; // the demo only ever listens on this computer
  for (const [ifname, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      if (isTailscale(a.address)) out.set(a.address, 'tailscale');
      // Home-WiFi listening is off by default: plain HTTP on the LAN would send the PIN and
      // login cookie unencrypted. Tailscale traffic is encrypted. Opt back in with AGENTHUB_LAN=1.
      else if (config.listenLan && isPrivateLan(a.address) && isHomeInterface(ifname)) out.set(a.address, 'lan');
      // Extra private addresses chosen in Settings → Phone access (another private network), while this computer has them.
      else if (config.extraAddresses.includes(a.address) && isPrivateAddress(a.address)) out.set(a.address, 'extra');
    }
  }
  return out;
}

let tailscaleDns = '';
let tailscaleHttpsUrl = '';
// A read that fails (Tailscale busy, restarting) keeps the last good names: dropping them would refuse phones
// using the Tailscale name until the next read, 5 minutes later. The demo never reads Tailscale.
async function readTailscale() {
  if (config.demo) return;
  try {
    const st = JSON.parse(await run('tailscale', ['status', '--json'], { timeoutMs: 5000 }));
    tailscaleDns = (st.Self?.DNSName || '').replace(/\.$/, '');
  } catch { /* keep the last good name */ }
  try {
    const serve = await run('tailscale', ['serve', 'status'], { timeoutMs: 5000 });
    const block = serve.split(/\n\s*\n/).find((b) => new RegExp(`127\\.0\\.0\\.1:${config.port}\\b`).test(b));
    const m = block && block.match(/https:\/\/\S+/);
    tailscaleHttpsUrl = m ? m[0] : '';
  } catch { /* keep the last good address */ }
}

function allowedHost(hostHeader) {
  if (!hostHeader) return false;
  const host = hostHeader.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || isLoopback(host)) return true;
  if (listeners.has(host)) return true;
  if (tailscaleDns && host === tailscaleDns.toLowerCase()) return true;
  if (host === `${os.hostname().toLowerCase().replace(/\.local$/, '')}.local`) return true;
  return false;
}

// ---------- login rate limit ----------
// Per-client limit: 5 wrong PINs per 10 minutes. Board-wide limit: 20 per 10 minutes,
// so rotating addresses can't brute-force the 6-digit PIN.
const FAIL_WINDOW_MS = 10 * 60000;
const PER_CLIENT_LIMIT = 5;
const GLOBAL_LIMIT = 20; // per shared allowance: 'loopback' (this computer + tailscale serve) or 'network'
// key -> [timestamps]; saved in .data so restarting the board doesn't reset the wrong-PIN limits.
const FAILURES_FILE = path.join(config.dataDir, 'login-failures.json');
const failures = loadFailures(FAILURES_FILE, Date.now(), FAIL_WINDOW_MS);
function recentFailures(key) {
  const recent = (failures.get(key) || []).filter((t) => Date.now() - t < FAIL_WINDOW_MS);
  if (recent.length) failures.set(key, recent);
  else failures.delete(key);
  return recent.length;
}
function tooManyFailures([client, shared]) {
  return recentFailures(client) >= PER_CLIENT_LIMIT || recentFailures(shared) >= GLOBAL_LIMIT;
}
function recordFailure(keys) {
  for (const key of keys) {
    if (!failures.has(key)) failures.set(key, []);
    failures.get(key).push(Date.now());
  }
  saveFailures(FAILURES_FILE, failures);
}
/** The client's address. X-Forwarded-For is only trusted when the connection itself comes
 *  from loopback (i.e. through `tailscale serve`), and then only its LAST entry — the one
 *  the proxy appended. Earlier entries are whatever the client chose to send. */
function clientIp(req) {
  const peer = req.socket.remoteAddress || '';
  const forwarded = req.headers['x-forwarded-for'];
  if (isLoopback(peer) && forwarded) {
    const last = forwarded.split(',').map((s) => s.trim()).filter(Boolean).pop();
    if (last) return last;
  }
  return peer;
}

// ---------- helpers ----------
function send(res, status, body, headers = {}) {
  const isObj = typeof body === 'object' && !Buffer.isBuffer(body);
  res.writeHead(status, {
    'Content-Type': isObj ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(isObj ? JSON.stringify(body) : body);
}

/** An error that answers the request with its own status (400 bad request, 413 too large) instead of a 500. */
function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

async function readJson(req, maxBytes = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > maxBytes) throw httpError(413, 'Request too large.');
    chunks.push(c);
  }
  if (!chunks.length) return {};
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw httpError(400, 'Not valid JSON.'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'Expected a JSON object.');
  return body;
}

const SETUP_FILE = path.join(config.dataDir, 'setup.json');

/**
 * Where the board can be reached right now ({ kind, url, note }), and this computer's other private addresses that
 * could be added as extra ones (not Tailscale, not already listened on).
 */
function reachable() {
  const port = config.port;
  const reach = [{ kind: 'This computer', url: `http://localhost:${port}`, note: '' }];
  for (const [addr, kind] of wantedAddresses()) {
    if (!listeners.has(addr) || addr === '127.0.0.1') continue;
    if (kind === 'tailscale') reach.push({ kind: 'Tailscale', url: `http://${tailscaleDns || addr}:${port}`, note: 'Encrypted by Tailscale. The mic needs the HTTPS address.' });
    if (kind === 'lan') reach.push({ kind: 'Home Wi-Fi', url: `http://${addr}:${port}`, note: 'Plain HTTP: only on a network you trust.' });
    if (kind === 'extra') reach.push({ kind: 'Extra address', url: `http://${addr}:${port}`, note: '' });
  }
  if (tailscaleHttpsUrl) reach.push({ kind: 'Tailscale HTTPS', url: tailscaleHttpsUrl, note: 'Best on a phone: encrypted, and the mic works.' });
  const candidates = [];
  if (config.demo) return { reach, candidates }; // the demo never shows this computer's addresses
  for (const [ifname, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal || !isPrivateAddress(a.address) || isTailscale(a.address)) continue;
      candidates.push({ address: a.address, iface: ifname });
    }
  }
  return { reach, candidates };
}

/** The visible folders directly inside `dir`, A→Z ([] when it can't be read). */
function subfolders(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name).sort((a, b) => a.localeCompare(b));
  } catch { return []; }
}

/**
 * The page's own version: when any file of the page changes, so does this, and an open page (a browser tab, an app
 * installed from Chrome or to the Home Screen) reloads itself at a safe moment. Checked at most every 10 seconds.
 */
let versionCache = { at: 0, value: '' };
function pageVersion() {
  if (Date.now() - versionCache.at < 10000) return versionCache.value;
  let latest = 0;
  for (const name of fs.readdirSync(config.publicDir)) {
    if (!/\.(js|css|html)$/.test(name)) continue;
    try { latest = Math.max(latest, fs.statSync(path.join(config.publicDir, name)).mtimeMs); } catch { /* gone */ }
  }
  versionCache = { at: Date.now(), value: String(Math.round(latest)) };
  return versionCache.value;
}

/** True when something answers on this computer's `port` within a moment (Detect: is the agent running?). */
function knock(port) {
  if (!port) return Promise.resolve(false);
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port, timeout: 800 });
    const done = (ok) => { sock.destroy(); resolve(ok); };
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

// Whether the welcome has been finished (from the setup; updated at once when it is, even without a restart).
let welcomeDone = config.welcomeDone;

/**
 * After a setup change: a restart applies it everywhere at once (lanes, New chat, suggestions, rings), and the page
 * reconnects by itself. A board started by hand (npm start, not a service) can't restart itself: the page is told
 * to ask for a restart instead.
 */
async function restartToApply(res) {
  const restarting = !!(await serviceLabel());
  send(res, 200, { ok: true, restarting });
  if (restarting) setTimeout(() => restartBoard().catch((e) => console.error('[restart]', e.message)), 500);
}

/** Whether a request comes from a browser on this computer itself (lib/local.js), never from a phone. */
function isLocalRequest(req) {
  return fromThisComputer({ peer: req.socket.remoteAddress || '', forwarded: req.headers['x-forwarded-for'] || '', host: req.headers.host || '' });
}

// Private releases are a board action, independent of anything an agent says or asks permission to run.
const targetOptions = { root: ROOT, port: config.port, demo: config.demo };
const privateTarget = readPromotionConfig(targetOptions);
const targetCurrent = () => !!privateTarget && JSON.stringify(readPromotionConfig(targetOptions)) === JSON.stringify(privateTarget);
const promotions = privateTarget && createPromotions({
  config: privateTarget,
  find: async (id) => { await refresh(); return findCard(id); },
  ...createRunner(privateTarget, { service: () => targetCurrent() && serviceLabel(), restart: restartBoard }),
});

function canPromote(req) {
  if (!targetCurrent()) return false;
  if (isLocalRequest(req)) return true;
  const phone = privateTarget.phone;
  return !!phone && req.headers.host === new URL(phone).host && (req.method === 'GET' || req.headers.origin === phone);
}

function boardView(req, cards) {
  if (!canPromote(req)) return { cards: cards.map(publicCard) };
  return {
    privateRelease: promotions.status() || undefined,
    cards: cards.map((card) => {
      const stamp = promotionStamp(card, privateTarget);
      return stamp ? { ...publicCard(card), promotion: stamp } : publicCard(card);
    }),
  };
}

/**
 * The part of the setup Settings shows: each agent's on/off, default model and program paths (as stored, `~/…`),
 * suggestions, usage rings and optional features. Never a secret: the setup holds none.
 */
function setupView(s, local = false) {
  const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k] ?? '']));
  // Settings can explain an off lane without running its program. Only the computer gets proposed paths.
  const env = config.demo ? null : detectEnv();
  const muse = env ? museInstallation(s.agents.muse.command, env) : {};
  if (!local) delete muse.suggestedCommand;
  // Muse Code is on only once it was switched on (Detect does that when it finds it); the others are on unless off.
  const fixed = (key, label, paths) => ({ key, kind: key, label, enabled: key === 'muse' ? s.agents.muse.enabled === true : s.agents[key].enabled !== false,
    ...(key === 'codex' ? { model: s.agents.codex.model || '' } : {}), paths: pick(s.agents[key], paths) });
  return {
    agents: [
      fixed('hermes', 'Hermes', ['dashboardUrl', 'launcher', 'kanbanRoot']),
      fixed('openclaw', 'OpenClaw', ['bin', 'port']),
      ...s.agents.claude.map((a) => ({ key: a.id, kind: 'claude', label: a.label || a.id, enabled: a.enabled !== false, model: a.model || '', source: a.source || '',
        paths: { command: a.command || '', configDir: a.configDir || '', folderArg: a.folderArg === true, tag: a.tag || '', accent: a.accent || '' } })),
      // Agents that speak the Agent Client Protocol: each one a lane of its own, added in Settings.
      ...s.agents.acp.map((a) => ({ key: a.id, kind: 'acp', label: a.label || a.id, enabled: a.enabled !== false, source: a.source || '', // The arguments can hold keys: only the computer itself is told them.
        paths: { command: a.command || '', args: local ? (a.args || []).join(' ') : '' } })),
      fixed('codex', 'Codex', ['command', 'sessionsDir']),
      { ...fixed('muse', 'Muse Code', ['command']), ...muse, installUrl: LINKS.muse },
      // Slack's token is never part of the setup or this view; only on/off, the channel names and whether one is stored.
      { key: 'slack', kind: 'slack', label: 'Slack', enabled: s.agents.slack.enabled === true, hasToken: hasSlackToken(), paths: { channels: (s.agents.slack.channels || []).join(', '), bots: s.agents.slack.bots || [] } },
    ],
    ...(local ? { acpPresets: acpPresets(env) } : {}),
    accents: ACCENTS,
    // Settings → Phone access: the choices, where the board can be reached right now, and addresses that could be added.
    access: { homeWifi: s.access.homeWifi === true, extraAddresses: s.access.extraAddresses || [], lanForced: config.lanForced, port: config.port, ...reachable() },
    // Settings → Projects: the grouping, plus the folders and kanban boards that exist now, to pick from.
    projects: { root: s.projects.root, groups: s.projects.groups, ignore: s.projects.ignore,
      found: subfolders(expandHome(s.projects.root)), boards: s.agents.hermes.enabled !== false ? subfolders(expandHome(s.agents.hermes.kanbanRoot)) : [] },
    suggest: { agent: s.suggest.agent || '', model: s.suggest.model || 'sonnet' },
    usage: { rings: s.usage.rings !== false },
    features: s.features.wakeToken ? { ...s.features, wakeToken: WAKE.active } : s.features,
  };
}

/** Log an action. Never throws: a message that was sent must never be reported as "not sent" because logging failed. */
async function audit(entry) {
  const line = JSON.stringify({ at: new Date().toISOString(), ...entry });
  try {
    await fsp.appendFile(path.join(config.dataDir, 'actions.log'), `${line}\n`, { mode: 0o600 });
  } catch (e) {
    console.error('[audit] could not write the log:', e.message);
  }
}

// Images you add to messages (lib/uploads.js). Cleared after 30 days.
const UPLOADS_DIR = path.join(config.dataDir, 'uploads');
pruneImages(UPLOADS_DIR).catch(() => {});
setInterval(() => pruneImages(UPLOADS_DIR).catch(() => {}), 24 * 3600000);
/** What the action log says about a message's images (never the images themselves). */
const imagesLogged = (images) => (images.length ? ` [+${images.length} image${images.length > 1 ? 's' : ''}]` : '');

const ACTION_TEXT = {
  approve: () => 'Approved. Go ahead.',
  changes: (t) => `Request changes: ${t}`,
  reply: (t) => t,
};

const MIME = { '.png': 'image/png', '.webp': 'image/webp', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2' };

async function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.resolve(config.publicDir, rel);
  if (!file.startsWith(config.publicDir + path.sep)) return send(res, 403, 'forbidden');
  try {
    const data = await fsp.readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
    });
    res.end(data);
  } catch {
    send(res, 404, 'not found');
  }
}

async function sendFile(res, file, type) {
  const data = await fsp.readFile(file);
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff' });
  res.end(data);
}

/** Lanes that are connected right now (Ask Agent and Handoff only offer these). */
function connectedLanes() {
  return Object.entries(getSnapshot().lanes).filter(([, l]) => l.connected).map(([k]) => k);
}

// ---------- routes ----------
async function handle(req, res) {
  if (!allowedHost(req.headers.host)) return send(res, 421, 'unknown host');
  // Resolve the narrow credential before cookies, public routes, demo and static files. Even a valid
  // board login cannot widen it. Match the exact request target, without queries or path normalization.
  const wakeRead = req.url === '/api/wake' && req.method === 'GET';
  const auth = req.headersDistinct.authorization;
  // A misplaced wake token must never be interpreted as a board action token. Leave unrelated
  // authorization schemes (for example, Basic from a proxy) to the existing board checks.
  if (/(?:^|[,\s])ahw_/.test(req.headers['x-agenthub-token'] || '')) return send(res, 403, { error: 'Wake token refused.' });
  if (wakeRead || auth?.some((value) => /^(?:Bearer\b|ahw_)/i.test(value))) {
    if (!auth) return send(res, 401, { error: 'Wake token required.' });
    if (!wakeRead || !WAKE.accepts(auth)) return send(res, 403, { error: 'Wake token refused.' });
    return send(res, 200, { count: getSnapshot().cards.filter(isWaiting).length });
  }
  const url = new URL(req.url, 'http://board');
  const p = url.pathname;
  // Every device logs in with the PIN, this computer included: being on this computer proves nothing (any program here can call
  // the board), so only the login cookie counts.
  const COOKIE_NAME = cookieName(req.headers.host); // one login cookie per port
  const cookie = readCookie(req, COOKIE_NAME);
  // Demo mode needs no PIN: it holds nothing real, and demoRefusal keeps it to its own page and its made-up agents.
  if (config.demo) {
    const refusal = demoRefusal({ method: req.method, path: p, host: req.headers.host, origin: req.headers.origin, port: config.port });
    if (refusal) return send(res, 403, { error: refusal });
  }
  const authed = config.demo || sessionOf(cookie).valid;

  if (req.method === 'POST') {
    if (!(req.headers['content-type'] || '').startsWith('application/json')) return send(res, 415, { error: 'JSON only' });
    const origin = req.headers.origin;
    let originHost = '';
    try { originHost = origin ? new URL(origin).host : ''; } catch { originHost = 'invalid'; }
    if (origin && originHost !== req.headers.host) return send(res, 403, { error: 'cross-origin request refused' });
  }

  // Before any login: has a PIN been set, and is this browser on the computer itself? (The page shows "Create your
  // PIN" only then; anywhere else it says to create it on the computer.)
  if (p === '/api/hello' && req.method === 'GET') return send(res, 200, { needsPin: !config.demo && !PIN_HASH, here: isLocalRequest(req), demo: config.demo,
    session: SESSIONS.mode, idleMinutes: SESSIONS.idleMinutes, passkey: SESSIONS.passkeysFor(relyingParty(req).rpId).length > 0 });
  // The first PIN, from the browser (the welcome): only while there is none, only from the computer itself, only from
  // the board's own page (a site open in the same browser can't do it), and you are logged in right away.
  if (p === '/api/first-pin' && req.method === 'POST') {
    const { pin } = await readJson(req);
    if (PIN_HASH) return send(res, 409, { error: 'A PIN is already set. Log in with it.' });
    if (!isLocalRequest(req)) return send(res, 403, { error: 'Create the PIN on the computer AgentHub runs on.' });
    const origin = String(req.headers.origin || '');
    if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return send(res, 403, { error: 'Create the PIN from the AgentHub page itself.' });
    if (!validPin(String(pin || ''))) return send(res, 400, { error: 'A PIN is 8 to 12 digits.' });
    PIN_HASH = hashPin(String(pin));
    SECRET = crypto.randomBytes(32).toString('hex');
    for (const [name, value] of [['pin', PIN_HASH], ['secret', SECRET]]) {
      const file = path.join(config.dataDir, name);
      writeFileAtomicSync(file, value);
    }
    await audit({ kind: 'pin-created', message: '[first PIN created on this computer]', ok: true, peer: req.socket.remoteAddress || '' });
    return issueSession(req, res, COOKIE_NAME);
  }
  if (p === '/api/login' && req.method === 'POST') {
    const ip = clientIp(req);
    const keys = failureKeys({ peer: req.socket.remoteAddress || '', forwarded: req.headers['x-forwarded-for'] });
    // Read the body first, then check-compare-record with no await in between, so parallel
    // requests can't all slip past the limit before any failure is counted.
    const { pin, device: sent } = await readJson(req);
    const device = sent && typeof sent === 'object' && !Array.isArray(sent) ? sent : null;
    if (tooManyFailures(keys)) {
      await audit({ kind: 'login-refused', message: '[too many wrong PINs]', ok: false, ip, peer: req.socket.remoteAddress || '' });
      return send(res, 429, { error: 'Too many wrong PINs. Wait 10 minutes.' });
    }
    if (!PIN_HASH) return send(res, 503, { error: 'No PIN is set yet. On the computer, run: npm run set-pin' });
    if (!verifyPin(String(pin || ''), PIN_HASH)) {
      recordFailure(keys);
      audit({ kind: 'login-failed', message: '[wrong PIN]', ok: false, ip, peer: req.socket.remoteAddress || '' }).catch(() => {});
      return send(res, 401, { error: 'Wrong PIN' });
    }
    return finishLogin(req, res, COOKIE_NAME, device, 'PIN');
  }
  // Unlock with a passkey (Face ID / Touch ID). The challenge is single use; a wrong answer counts against the same limit
  // as a wrong PIN, so a passkey is no softer a target than the PIN.
  if (p === '/api/webauthn/login-options' && req.method === 'POST') {
    const keys = failureKeys({ peer: req.socket.remoteAddress || '', forwarded: req.headers['x-forwarded-for'] });
    if (tooManyFailures(keys)) return send(res, 429, { error: 'Too many wrong tries. Wait 10 minutes.' });
    const { rpId } = relyingParty(req);
    const keysHere = SESSIONS.passkeysFor(rpId);
    if (!keysHere.length) return send(res, 404, { error: 'No passkey is set up for this address. Use the PIN.' });
    return send(res, 200, { challenge: SESSIONS.challenge('login', rpId, newChallenge()), rpId, allow: keysHere.map((k) => k.id) });
  }
  if (p === '/api/webauthn/login' && req.method === 'POST') {
    const ip = clientIp(req);
    const keys = failureKeys({ peer: req.socket.remoteAddress || '', forwarded: req.headers['x-forwarded-for'] });
    const body = await readJson(req);
    if (tooManyFailures(keys)) return send(res, 429, { error: 'Too many wrong tries. Wait 10 minutes.' });
    const { rpId, origin } = relyingParty(req);
    const key = SESSIONS.passkey(String(body.id || ''), rpId);
    const challenge = (() => { try { return JSON.parse(fromB64u(body.clientDataJSON || '').toString('utf8')).challenge; } catch { return ''; } })();
    const fresh = typeof challenge === 'string' && SESSIONS.take(challenge, 'login', rpId);
    const result = key && fresh
      ? verifyAssertion({ clientDataJSON: fromB64u(body.clientDataJSON), authenticatorData: fromB64u(body.authenticatorData || ''), signature: fromB64u(body.signature || ''), challenge, origin, rpId, stored: key })
      : { error: 'That passkey did not work.' };
    if (result.error) {
      recordFailure(keys);
      audit({ kind: 'login-failed', message: '[passkey refused]', ok: false, ip, peer: req.socket.remoteAddress || '' }).catch(() => {});
      return send(res, 401, { error: 'That passkey did not work. Use the PIN.' });
    }
    SESSIONS.usedPasskey(key.id, result.signCount);
    const device = body.device && typeof body.device === 'object' && !Array.isArray(body.device) ? body.device : null;
    return finishLogin(req, res, COOKIE_NAME, device, 'passkey');
  }
  // A new device that passed the PIN asks whether you approved it on the computer (its claim code is the proof it is the
  // same device). The approval is handed over once, as a login tied to that device.
  if (p === '/api/pair/claim' && req.method === 'POST') {
    const { pairId, claim } = await readJson(req);
    const r = DEVICES.claim(String(pairId || ''), String(claim || ''));
    if (r.state !== 'approved') return send(res, 200, { state: r.state });
    await audit({ kind: 'device-approved', message: '[a new device was approved and logged in]', ok: true, peer: req.socket.remoteAddress || '' });
    return issueSession(req, res, COOKIE_NAME, r.deviceId, { state: 'approved' });
  }

  if (p.startsWith('/api/')) {
    if (!authed) return send(res, 401, { error: 'PIN required' });
    // Anything that acts must come from the board page: same origin plus the token the page got for its login.
    // (The demo has no login, so no token: demoRefusal above already checked where the request comes from.)
    const refused = config.demo ? '' : checkAction({ method: req.method, path: p, origin: req.headers.origin, host: req.headers.host, cookie,
      token: req.headers['x-agenthub-token'] }, SECRET);
    if (refused) return send(res, 403, { error: refused, relogin: true });
    // Strict sessions: reads need the page's token too, so a cookie alone (or a page that was locked) shows nothing.
    if (!config.demo && SESSIONS.mode === 'strict' && req.method === 'GET' && !STRICT_OPEN.has(p) && !tokenMatches(cookie, req.headers['x-agenthub-token'], SECRET)) {
      return send(res, 401, { error: 'Unlock required' });
    }
    // Lock now: this login ends here, and the page wipes its token.
    if (p === '/api/lock' && req.method === 'POST') {
      if (cookie.startsWith('s.')) SESSIONS.end(cookie.slice(2));
      return send(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0` });
    }
    // Settings → Notifications. Anyone logged in may look and subscribe their own device; the Mac alert and the ntfy
    // address (where the board sends) are for the computer AgentHub runs on.
    if (p === '/api/notify' && req.method === 'GET') {
      const here = isLocalRequest(req);
      const v = NOTIFY.view();
      return send(res, 200, { fromThisComputer: here, macAvailable: process.platform === 'darwin', mac: v.mac, publicKey: v.publicKey, devices: v.devices,
        ntfy: { enabled: v.ntfy.enabled, set: !!v.ntfy.topic, url: here ? v.ntfy.url : '', topic: here ? v.ntfy.topic : '' } });
    }
    if (p === '/api/notify' && req.method === 'POST') {
      const body = await readJson(req);
      if (body.confirm !== true) return send(res, 400, { error: 'Not confirmed.' });
      const peer = req.socket.remoteAddress || '';
      const here = isLocalRequest(req);
      if (body.action === 'mac') {
        if (!here) return send(res, 403, { error: 'The Mac alert is set on the computer AgentHub runs on.' });
        NOTIFY.setMac(body.on === true);
        await audit({ kind: 'notify', message: `[Mac alert ${body.on === true ? 'on' : 'off'}]`, ok: true, peer });
        return send(res, 200, { ok: true });
      }
      if (body.action === 'ntfy') {
        if (!here) return send(res, 403, { error: 'The ntfy address is set on the computer AgentHub runs on.' });
        const r = NOTIFY.setNtfy({ enabled: body.enabled === true, url: String(body.url || ''), topic: String(body.topic || '') });
        if (r.error) return send(res, 400, { error: r.error });
        await audit({ kind: 'notify', message: `[ntfy ${body.enabled === true ? 'on' : 'off'}]`, ok: true, peer });
        return send(res, 200, { ok: true });
      }
      if (body.action === 'subscribe') {
        const r = NOTIFY.addSubscription({ endpoint: body.endpoint, p256dh: body.p256dh, auth: body.auth, name: body.name });
        if (r.error) return send(res, 400, { error: r.error });
        await audit({ kind: 'notify', message: '[a device subscribed to alerts]', ok: true, peer });
        return send(res, 200, { ok: true });
      }
      if (body.action === 'unsubscribe') {
        NOTIFY.removeSubscription(String(body.endpoint || ''));
        await audit({ kind: 'notify', message: '[a device unsubscribed from alerts]', ok: true, peer });
        return send(res, 200, { ok: true });
      }
      if (body.action === 'test') {
        const results = await NOTIFY.fire(`Test: ${messageFor(2)}. This is how AgentHub will reach you.`);
        await audit({ kind: 'notify', message: '[test alert sent]', ok: true, peer });
        return send(res, 200, { ok: true, results });
      }
      return send(res, 400, { error: 'Unknown action.' });
    }
    // Settings → Security: passkeys and the session mode. Anyone logged in may look, set up a passkey on their own device
    // and switch strict on; going back to legacy or lengthening the idle time is for the computer AgentHub runs on.
    if (p === '/api/session' && req.method === 'GET') {
      const { rpId } = relyingParty(req);
      return send(res, 200, { mode: SESSIONS.mode, idleMinutes: SESSIONS.idleMinutes, idleChoices: IDLE_CHOICES, fromThisComputer: isLocalRequest(req), rpId,
        passkeys: SESSIONS.list().map((k) => ({ id: k.id, name: k.name, addedAt: k.addedAt, lastUsed: k.lastUsed, here: k.rpId === rpId })) });
    }
    if (p === '/api/webauthn/register-options' && req.method === 'POST') {
      // A passkey outlives a stolen login, so adding one asks for the PIN again (counted like any wrong PIN).
      const { pin } = await readJson(req);
      const keys = failureKeys({ peer: req.socket.remoteAddress || '', forwarded: req.headers['x-forwarded-for'] });
      if (tooManyFailures(keys)) return send(res, 429, { error: 'Too many wrong PINs. Wait 10 minutes.' });
      if (!verifyPin(String(pin || ''), PIN_HASH)) {
        recordFailure(keys);
        await audit({ kind: 'passkey-refused', message: '[wrong PIN when setting up a passkey]', ok: false, peer: req.socket.remoteAddress || '' });
        return send(res, 403, { error: 'Enter your PIN to set up a passkey.' });
      }
      const { rpId } = relyingParty(req);
      if (!/^[a-z0-9.-]+$/.test(rpId) || /^\d+(\.\d+){3}$/.test(rpId)) return send(res, 409, { error: 'Passkeys need a host name, not a number address. Open AgentHub at its Tailscale HTTPS address (…ts.net) or at localhost.' });
      return send(res, 200, { challenge: SESSIONS.challenge('register', rpId, newChallenge()), rpId, user: crypto.randomBytes(16).toString('base64url'),
        exclude: SESSIONS.passkeysFor(rpId).map((k) => k.id) });
    }
    if (p === '/api/webauthn/register' && req.method === 'POST') {
      const body = await readJson(req);
      const { rpId, origin } = relyingParty(req);
      const challenge = (() => { try { return JSON.parse(fromB64u(body.clientDataJSON || '').toString('utf8')).challenge; } catch { return ''; } })();
      if (typeof challenge !== 'string' || !SESSIONS.take(challenge, 'register', rpId)) return send(res, 400, { error: 'That request ran out. Try again.' });
      const r = verifyRegistration({ clientDataJSON: fromB64u(body.clientDataJSON), attestationObject: fromB64u(body.attestationObject || ''), challenge, origin, rpId });
      if (r.error) return send(res, 400, { error: r.error });
      const added = SESSIONS.addPasskey({ ...r, rpId, name: body.name });
      if (added.error) return send(res, 409, { error: added.error });
      await audit({ kind: 'passkey-added', message: '[a passkey was set up]', ok: true, peer: req.socket.remoteAddress || '' });
      return send(res, 200, { ok: true });
    }
    if (p === '/api/session' && req.method === 'POST') {
      const body = await readJson(req);
      if (body.confirm !== true) return send(res, 400, { error: 'Not confirmed.' });
      const peer = req.socket.remoteAddress || '';
      if (body.action === 'remove') {
        const r = SESSIONS.removePasskey(String(body.id || ''));
        if (r.error) return send(res, 404, { error: r.error });
        await audit({ kind: 'passkey-removed', message: '[a passkey was removed]', ok: true, peer });
        return send(res, 200, { ok: true });
      }
      if (body.action === 'idle') {
        if (!isLocalRequest(req)) return send(res, 403, { error: 'The idle time is set on the computer AgentHub runs on.' });
        const r = SESSIONS.setIdle(Number(body.minutes));
        return r.error ? send(res, 400, { error: r.error }) : send(res, 200, { ok: true });
      }
      if (body.action === 'mode') {
        const mode = body.mode === 'strict' ? 'strict' : body.mode === 'legacy' ? 'legacy' : '';
        if (!mode) return send(res, 400, { error: 'Session mode is legacy or strict.' });
        if (mode === 'legacy' && !isLocalRequest(req)) return send(res, 403, { error: 'Going back to the year-long login is done on the computer AgentHub runs on.' });
        const deviceId = sessionOf(cookie).deviceId;
        SESSIONS.setMode(mode);
        // Old year-long cookies were signed with the old secret: a new one means none of them can come back to life
        // when the mode is switched back.
        SECRET = crypto.randomBytes(32).toString('hex');
        writeFileAtomicSync(path.join(config.dataDir, 'secret'), SECRET);
        await audit({ kind: 'session-mode', message: `[sessions set to ${mode}]`, ok: true, peer });
        return issueSession(req, res, COOKIE_NAME, deviceId, { mode });
      }
      return send(res, 400, { error: 'Unknown action.' });
    }

    if (p === '/api/private-promotion' && req.method === 'POST') {
      if (!canPromote(req)) return send(res, 403, { error: 'Private promotion is not configured for this board address.' });
      const body = await readJson(req, 4096);
      if (!validPromotionRequest(body)) return send(res, 400, { error: 'Invalid release request or missing confirmation.' });
      try {
        if (body.op === 'status') return send(res, 200, { release: promotions.status() });
        if (body.op === 'preview') return send(res, 200, await promotions.preview(cookie, body.id, body.stamp));
        const release = await promotions.start(cookie, body.id, body.ticket, body.confirm);
        await audit({ kind: 'private-promotion', message: `[confirmed ${release.commit}]`, ok: true, peer: req.socket.remoteAddress });
        return send(res, 202, { release });
      } catch (e) {
        return send(res, 409, { error: publicFailure(e) });
      }
    }
    if (p === '/api/board' && req.method === 'GET') {
      // Only the cards inside the chosen window go to the page (Blocked and Running always do), so a phone polling
      // every few seconds never downloads months of chats. `fresh=1` (a page that just opened, e.g. pulled to
      // refresh) reads every agent first, unless the board is only seconds old.
      const snap = url.searchParams.get('fresh') === '1' ? await readNow().catch(() => getSnapshot()) : getSnapshot();
      const age = ['today', '7d', '30d', 'all'].includes(url.searchParams.get('age')) ? url.searchParams.get('age') : '7d';
      // The page already has this exact board (same read, same window): say so instead of sending it again.
      if (pageIsCurrent(snap, url.searchParams.get('since'), age)) {
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      const cards = cardsForAge(snap.cards, age);
      const { body, headers } = encodeBody(JSON.stringify({ ...snap, ...boardView(req, cards), age, totalCards: snap.cards.length,
        refreshMs: config.refreshMs, version: pageVersion(), welcome: !welcomeDone }),
        req.headers['accept-encoding']);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
      return res.end(body);
    }
    const settingsFile = path.join(config.dataDir, 'settings.json');
    if (p === '/api/settings' && req.method === 'GET') return send(res, 200, readSettings(settingsFile));
    // Settings → Agent settings (step C): what the page may show of this install's setup, and whether this browser is
    // on the computer itself (only it may change computer-only fields such as default models).
    if (p === '/api/setup' && req.method === 'GET') {
      const s = loadSetup(SETUP_FILE);
      return send(res, 200, { fromThisComputer: isLocalRequest(req), ...setupView(s, isLocalRequest(req)) });
    }
    // Detect (step C3): what it finds on this computer, as proposals; applying ticked ones is for this computer only.
    if (p === '/api/detect' && req.method === 'GET') {
      const s = loadSetup(SETUP_FILE);
      const items = detect(s).map(({ change, ...rest }) => rest);
      const port = (u) => Number(/:(\d+)/.exec(u || '')?.[1]) || 0;
      const [hermesUp, openclawUp] = await Promise.all([knock(port(s.agents.hermes.dashboardUrl)), knock(Number(s.agents.openclaw.port))]);
      return send(res, 200, { fromThisComputer: isLocalRequest(req), items, running: { hermes: hermesUp, openclaw: openclawUp } });
    }
    if (p === '/api/detect' && req.method === 'POST') {
      const { ids, confirm } = await readJson(req);
      if (confirm !== true) return send(res, 400, { error: 'Not confirmed.' });
      if (!isLocalRequest(req)) return send(res, 403, { error: 'Detect can only change the setup on the computer AgentHub runs on.' });
      const s = loadSetup(SETUP_FILE);
      const picked = detect(s).filter((i) => Array.isArray(ids) && ids.includes(i.id));
      if (!picked.length) return send(res, 400, { error: 'Tick at least one finding (or they changed: run Detect again).' });
      const { setup: next, error } = applyChanges(s, mergeChanges(picked), { local: true });
      if (error) return send(res, 400, { error });
      writeSetup(SETUP_FILE, next);
      await audit({ kind: 'setup', message: `[Detect applied] ${picked.map((i) => i.label).join('; ')}`, ok: true });
      return restartToApply(res);
    }
    // Add an agent → Test connection: does this command (or address) answer? Starts nothing but a version check or the
    // protocol's first hello, never a chat. This computer only: it runs the program you typed.
    if (p === '/api/agent-test' && req.method === 'POST') {
      if (!isLocalRequest(req)) return send(res, 403, { error: 'The connection test can only run on the computer AgentHub runs on.' });
      const body = await readJson(req);
      const result = await testAgent(body, { env: detectEnv(), knock });
      await audit({ kind: 'agent-test', message: `[tested ${String(body.type || '').slice(0, 20)} ${String(body.command || body.url || body.port || '').slice(0, 80)}] ${result.message}`, ok: result.ok });
      return send(res, 200, result);
    }
    // The welcome: each agent's state and next steps, tmux, and whether AgentHub already starts with the computer.
    if (p === '/api/welcome' && req.method === 'GET') {
      const s = loadSetup(SETUP_FILE);
      const port = (u) => Number(/:(\d+)/.exec(u || '')?.[1]) || 0;
      const [hermesUp, openclawUp] = await Promise.all([knock(port(s.agents.hermes.dashboardUrl)), knock(Number(s.agents.openclaw.port))]);
      const signed = new Map();
      for (const c of s.agents.claude) {
        const dir = expandHome(c.configDir);
        let ok = fs.existsSync(path.join(dir, '.credentials.json'));
        if (!ok && process.platform === 'darwin') ok = await run('/usr/bin/security', ['find-generic-password', '-s', keychainService(dir)], { timeoutMs: 5000 }).then(() => true, () => false);
        signed.set(dir, ok);
      }
      const checks = welcomeChecks(s, detectEnv(), { signedIn: (dir) => signed.get(dir) === true, exists: (f) => fs.existsSync(f), listening: { hermes: hermesUp, openclaw: openclawUp } });
      return send(res, 200, { ...checks, fromThisComputer: isLocalRequest(req), service: await serviceLabel(), mac: process.platform === 'darwin', port: config.port });
    }
    // Start with the computer, from the welcome (this computer only): install the service. When this board was started
    // by hand, it then steps aside so the service takes over (the page reconnects by itself).
    if (p === '/api/install-service' && req.method === 'POST') {
      const { confirm } = await readJson(req);
      if (confirm !== true) return send(res, 400, { error: 'Not confirmed.' });
      if (!isLocalRequest(req)) return send(res, 403, { error: 'This can only be done on the computer AgentHub runs on.' });
      const already = await serviceLabel();
      if (already) return send(res, 200, { ok: true, already });
      try {
        const out = await run(process.execPath, [path.join(ROOT, 'scripts', 'service.js'), 'install'], { timeoutMs: 60000 });
        await audit({ kind: 'service', message: '[installed to start with the computer]', ok: true });
        send(res, 200, { ok: true, output: out.trim().split('\n').slice(-3).join('\n') });
        setTimeout(() => process.exit(0), 1500); // the service starts the board again
        return;
      } catch (e) {
        await audit({ kind: 'service', message: '[install failed]', ok: false, error: e.message });
        return send(res, 502, { error: `Not installed: ${e.message}` });
      }
    }
    if (p === '/api/setup' && req.method === 'POST') {
      const { changes, confirm } = await readJson(req);
      if (confirm !== true) return send(res, 400, { error: 'Not confirmed.' });
      const local = isLocalRequest(req);
      const { setup: next, error, forbidden } = applyChanges(loadSetup(SETUP_FILE), changes, { local });
      if (error) return send(res, forbidden ? 403 : 400, { error });
      // This change takes effect immediately. The plaintext is returned once, only to the confirming page.
      if (changes?.features?.wakeToken !== undefined) {
        const enabled = next.features.wakeToken;
        const action = enabled ? (WAKE.active ? 'replaced' : 'created') : 'revoked';
        const wakeToken = enabled ? WAKE.replace() : WAKE.revoke();
        writeSetup(SETUP_FILE, next);
        await audit({ kind: 'wake', message: `[wake token ${action}]`, ok: true });
        return send(res, 200, { ok: true, wakeToken });
      }
      writeSetup(SETUP_FILE, next);
      await audit({ kind: 'setup', message: `[setup changed${local ? ' on this computer' : ''}] ${JSON.stringify(changes, (k, v) => (k === 'args' ? '[hidden]' : v))}`, ok: true });
      if (changes?.welcome) welcomeDone = next.welcome.done !== false; // at once, restart or not
      return restartToApply(res);
    }
    // Settings → Agent settings → Slack: the bots in the workspace, to tick the ones that are agents.
    if (p === '/api/slack-bots' && req.method === 'GET') {
      if (!hasSlackToken()) return send(res, 409, { error: 'Store a Slack token first.' });
      try { return send(res, 200, { bots: await slackBots() }); } catch (e) { return send(res, 502, { error: `Slack: ${e.message}` }); }
    }
    // Settings → Agent settings → Slack: store the Slack token (checked with Slack first) and switch the lane on, or
    // remove it (an empty token) and switch the lane off. Only from the computer itself; the token is never sent back
    // and never logged.
    if (p === '/api/slack-token' && req.method === 'POST') {
      const { token, confirm } = await readJson(req);
      if (confirm !== true) return send(res, 400, { error: 'Not confirmed.' });
      if (!isLocalRequest(req)) return send(res, 403, { error: 'The Slack token can only be set on the computer AgentHub runs on.' });
      const typed = typeof token === 'string' ? token.trim() : '';
      let who = null;
      if (typed) {
        who = await checkSlackToken(typed);
        if (who.error) return send(res, 400, { error: who.error });
      }
      const { setup: next, error } = applyChanges(loadSetup(SETUP_FILE), { agents: { slack: { enabled: !!typed } } }, { local: true });
      if (error) return send(res, 400, { error });
      if (typed) saveSlackToken(typed); else removeSlackToken();
      writeSetup(SETUP_FILE, next);
      await audit({ kind: 'setup', message: typed ? `[Slack token stored; reading as ${who.user} in ${who.team}]` : '[Slack token removed; Slack lane off]', ok: true });
      const restarting = !!(await serviceLabel());
      send(res, 200, { ok: true, restarting, ...(who ? { user: who.user, team: who.team, bot: who.bot } : {}) });
      if (restarting) setTimeout(() => restartBoard().catch((e) => console.error('[restart]', e.message)), 500);
      return;
    }
    // Settings → Trusted devices. Anyone logged in may look; deciding (approve, reject, revoke, change the mode) is for
    // the computer AgentHub runs on only.
    if (p === '/api/devices' && req.method === 'GET') {
      const here = isLocalRequest(req);
      return send(res, 200, { mode: DEVICES.mode, devices: DEVICES.list(), waiting: here ? DEVICES.waiting() : [], fromThisComputer: here,
        thisDevice: sessionOf(cookie).deviceId });
    }
    if (p === '/api/devices' && req.method === 'POST') {
      if (!isLocalRequest(req)) return send(res, 403, { error: 'Devices can only be decided on the computer AgentHub runs on.' });
      const body = await readJson(req);
      if (body.confirm !== true) return send(res, 400, { error: 'Not confirmed.' });
      const peer = req.socket.remoteAddress || '';
      if (body.action === 'approve' || body.action === 'reject') {
        const r = DEVICES.decide(String(body.pairId || ''), body.action === 'approve');
        if (r.error) return send(res, 409, { error: r.error });
        await audit({ kind: `device-${body.action}`, message: `[a waiting device was ${body.action === 'approve' ? 'approved' : 'rejected'}]`, ok: true, peer });
        return send(res, 200, { ok: true });
      }
      if (body.action === 'revoke') {
        const r = DEVICES.revoke(String(body.id || ''));
        if (r.error) return send(res, 404, { error: r.error });
        await audit({ kind: 'device-revoked', message: '[a trusted device was revoked]', ok: true, peer });
        return send(res, 200, { ok: true });
      }
      if (body.action === 'mode') {
        const mode = String(body.mode || '');
        if (mode === 'enforce') {
          // Turn it on only with this browser's own identity, so this computer keeps its way in.
          const added = body.device && typeof body.device === 'object' ? DEVICES.add({ ...body.device, name: 'This computer' }) : { error: 'Reload the page first: this browser has no device identity yet.' };
          if (added.error) return send(res, 409, { error: added.error });
        }
        const r = DEVICES.setMode(mode);
        if (r.error) return send(res, 400, { error: r.error });
        await audit({ kind: 'device-mode', message: `[device trust set to ${mode}]`, ok: true, peer });
        if (mode !== 'enforce') return send(res, 200, { ok: true, mode });
        return issueSession(req, res, COOKIE_NAME, body.device.id, { mode });
      }
      return send(res, 400, { error: 'Unknown action.' });
    }
    // Change the PIN from Settings: current PIN required; every other device is signed out (new signing secret);
    // this device gets a fresh login and action token so it keeps working.
    if (p === '/api/pin' && req.method === 'POST') {
      const body = await readJson(req);
      if (body.confirm !== true) return send(res, 400, { error: 'Not confirmed.' });
      const keys = failureKeys({ peer: req.socket.remoteAddress || '', forwarded: req.headers['x-forwarded-for'] });
      if (tooManyFailures(keys)) return send(res, 429, { error: 'Too many wrong PINs. Wait 10 minutes.' });
      const result = changePin({ current: body.current, next: body.next, pinHash: PIN_HASH });
      if (result.error) {
        if (/current PIN/.test(result.error)) {
          recordFailure(keys);
          await audit({ kind: 'pin-change-failed', message: '[wrong current PIN]', ok: false, peer: req.socket.remoteAddress || '' });
          return send(res, 403, { error: result.error });
        }
        return send(res, 400, { error: result.error });
      }
      for (const [name, value] of [['pin', result.pinHash], ['secret', result.secret]]) {
        const file = path.join(config.dataDir, name);
        writeFileAtomicSync(file, value);
      }
      const thisDevice = sessionOf(cookie).deviceId;
      SESSIONS.endAll(); // every strict session is signed out too (its token was made with the old secret)
      SESSIONS.clearPasskeys(); // a passkey set up by someone else would otherwise outlive the PIN change: set them up again
      PIN_HASH = result.pinHash;
      SECRET = result.secret;
      await audit({ kind: 'pin-changed', message: '[PIN changed; other devices and all passkeys signed out]', ok: true, peer: req.socket.remoteAddress || '' });
      return issueSession(req, res, COOKIE_NAME, thisDevice);
    }
    // Restart AgentHub itself: answer first, then let launchd restart the service.
    if (p === '/api/restart-board' && req.method === 'POST') {
      const { confirm } = await readJson(req);
      if (confirm !== true) return send(res, 400, { error: 'Not confirmed.' });
      await audit({ kind: 'restart-board', message: '[AgentHub restart requested]', ok: true });
      if (!(await serviceLabel())) return send(res, 409, { error: 'AgentHub is not running as a service, so it cannot restart itself. Stop it (Ctrl+C) and run npm start again, or set it to start with your computer.' });
      send(res, 200, { ok: true });
      setTimeout(() => restartBoard().catch((e) => console.error('[restart]', e.message)), 500);
      return;
    }
    if (p === '/api/versions' && req.method === 'GET') {
      // The demo never runs the real agent programs: made-up versions, all up to date.
      if (config.demo) return send(res, 200, demoVersions());
      return send(res, 200, await versions({ fresh: url.searchParams.get('fresh') === '1' }));
    }
    if (p === '/api/settings' && req.method === 'POST') {
      const body = await readJson(req);
      if (body.confirm !== true) return send(res, 400, { error: 'Not confirmed.' });
      const { confirm, ...wanted } = body;
      const cleaned = cleanSettings(wanted);
      if (typeof cleaned === 'string') return send(res, 400, { error: cleaned });
      writeSettings(settingsFile, cleaned);
      await audit({ kind: 'settings', message: `[board defaults] ${JSON.stringify(cleaned)}`, ok: true });
      return send(res, 200, cleaned);
    }
    if (p === '/api/refresh' && req.method === 'POST') {
      const snap = await refresh();
      return send(res, 200, { ...snap, ...boardView(req, snap.cards) });
    }
    if (p === '/api/messages' && req.method === 'GET') {
      const card = findCard(url.searchParams.get('id') || '');
      if (!card) return send(res, 404, { error: 'Session not on the board any more. Refresh.' });
      try {
        const lane = LANES[card.harness].mod;
        const messages = await lane.messages(card);
        const screen = typeof lane.screen === 'function' ? await lane.screen(card).catch(() => '') : '';
        return send(res, 200, { card: boardView(req, [card]).cards[0], messages, screen });
      } catch (e) {
        return send(res, 502, { error: `Could not load messages: ${e.message}` });
      }
    }
    if (p === '/api/commands' && req.method === 'GET') {
      const harness = url.searchParams.get('harness') || '';
      if (!Object.hasOwn(LANES, harness)) return send(res, 404, { error: 'Unknown agent' });
      const lane = LANES[harness].mod;
      try {
        const commands = typeof lane.commands === 'function' ? await lane.commands() : (STATIC_COMMANDS[harness] || []);
        return send(res, 200, { commands });
      } catch (e) {
        return send(res, 502, { error: `Could not load ${HARNESS_NAMES[harness]}'s commands: ${e.message}` });
      }
    }
    if (p === '/api/ask' && req.method === 'POST') {
      const { id, agent, question, thread } = await readJson(req);
      const card = findCard(id || '');
      if (!card) return send(res, 404, { error: 'Session not on the board any more. Refresh.' });
      const q = String(question || '').trim();
      if (!q) return send(res, 400, { error: 'Type a question first.' });
      if (q.length > 4000) return send(res, 400, { error: 'Question too long.' });
      if (!connectedLanes().includes(agent)) return send(res, 409, { error: `${HARNESS_NAMES[agent] || 'That agent'} is not connected right now.` });
      try {
        const answer = await askAgent({ lanes: LANES, card, agent, question: q, thread });
        await audit({ kind: 'ask', harness: agent, session: card.ref, title: card.title, message: q, ok: true });
        return send(res, 200, { answer, agent });
      } catch (e) {
        await audit({ kind: 'ask', harness: agent, session: card.ref, title: card.title, message: q, ok: false, error: e.message });
        return send(res, 502, { error: `${HARNESS_NAMES[agent]} could not answer: ${e.message}` });
      }
    }
    if (p === '/api/handoff' && req.method === 'POST') {
      const { id, to, task, folder, confirm, seen } = await readJson(req);
      const card = findCard(id || '');
      if (!card) return send(res, 404, { error: 'Session not on the board any more. Refresh.' });
      if (confirm !== true) return send(res, 400, { error: 'Not confirmed.' });
      { const moved = cardMoved(card, seen); if (moved) return send(res, 409, { error: moved }); }
      if (!connectedLanes().includes(to)) return send(res, 409, { error: `${HARNESS_NAMES[to] || 'That agent'} is not connected right now.` });
      if (typeof LANES[to].mod.startSession !== 'function') return send(res, 409, { error: `${HARNESS_NAMES[to]} can't take a handoff: its threads are started in its own app.` });
      const allowed = new Set([card.cwd, ...getSnapshot().folders.map((f) => f.path)].filter(Boolean));
      if (folder && !allowed.has(folder)) return send(res, 400, { error: 'Pick one of the listed folders.' });
      try {
        const record = await handOff({ lanes: LANES, card, to, task, folder });
        await audit({ kind: 'handoff', harness: card.harness, session: card.ref, title: card.title, message: `[handed off to ${HARNESS_NAMES[to]}] ${record.task}`, ok: true, to: record.to, notified: record.notified, notifyError: record.notifyError });
        refresh().catch(() => {});
        return send(res, 200, { ok: true, record });
      } catch (e) {
        await audit({ kind: 'handoff', harness: card.harness, session: card.ref, title: card.title, message: `[hand off to ${HARNESS_NAMES[to] || to}] ${String(task || '')}`, ok: false, error: e.message });
        return send(res, 502, { error: `Not handed off: ${e.message}` });
      }
    }
    // Have another agent (Hermes for now) do one task for a chat; the chat keeps its task (lib/delegate.js).
    // `preview: true` returns the helper's first message without starting anything.
    if (p === '/api/delegate' && req.method === 'POST') {
      const { id, to, task, folder, confirm, preview } = await readJson(req);
      const card = findCard(id || '');
      if (!card) return send(res, 404, { error: 'Session not on the board any more. Refresh.' });
      if (!LANES[to]) return send(res, 400, { error: 'Unknown agent.' });
      if (!connectedLanes().includes(to)) return send(res, 409, { error: `${HARNESS_NAMES[to]} isn't running right now.` });
      if (typeof LANES[to].mod.startSession !== 'function') return send(res, 409, { error: `${HARNESS_NAMES[to]} can't be handed a task from the board: its threads are started in its own app.` });
      const problem = cannotDelegate(card, to, HARNESS_NAMES);
      if (problem) return send(res, 409, { error: problem });
      const allowed = new Set([card.cwd, ...getSnapshot().folders.map((f) => f.path)].filter(Boolean));
      if (folder && !allowed.has(folder)) return send(res, 400, { error: 'Pick one of the listed folders.' });
      if (String(task || '').length > 8000) return send(res, 400, { error: 'Task too long.' });
      if (preview === true) return send(res, 200, { prompt: delegations.preview({ card, to, task, names: HARNESS_NAMES }) });
      if (confirm !== true) return send(res, 400, { error: 'Not confirmed.' });
      try {
        const record = await delegations.delegate({ lane: LANES[to].mod, card, to, task, folder, names: HARNESS_NAMES });
        await audit({ kind: 'delegate', harness: card.harness, session: card.ref, title: card.title, message: `[asked ${HARNESS_NAMES[to]} to do] ${record.task}`, ok: true, to: record.to });
        refresh().catch(() => {});
        return send(res, 200, { ok: true, record });
      } catch (e) {
        await audit({ kind: 'delegate', harness: card.harness, session: card.ref, title: card.title, message: `[ask ${HARNESS_NAMES[to]} to do] ${String(task || '')}`, ok: false, error: e.message });
        return send(res, 502, { error: `Not sent to ${HARNESS_NAMES[to]}: ${e.message}` });
      }
    }
    // Send a helper's result back to the chat that asked, as your reply (after you checked it).
    if (p === '/api/delegate/result' && req.method === 'POST') {
      const { id, text, confirm, seen } = await readJson(req);
      const helper = findCard(id || '');
      if (!helper) return send(res, 404, { error: 'Session not on the board any more. Refresh.' });
      const record = await delegations.forHelper(helper);
      if (!record) return send(res, 409, { error: 'This chat has no task waiting to be reported back.' });
      const from = findCard(record.from.id);
      if (!from) return send(res, 409, { error: `The chat that asked (“${record.from.title}”) is not on the board any more. Copy the report and paste it there.` });
      if (!from.canReply || typeof LANES[from.harness].mod.send !== 'function') {
        return send(res, 409, { error: `${from.replyBlockedReason || 'The board cannot send to the chat that asked.'} Copy the report and paste it there.` });
      }
      { const moved = cardMoved(from, seen); if (moved) return send(res, 409, { error: moved }); }
      if (from.pendingPrompt) return send(res, 409, { error: `${HARNESS_NAMES[from.harness]} is showing an approval right now. Answer that first, then send the result.` });
      const body = String(text || '').trim();
      if (!body) return send(res, 400, { error: 'Type a message first.' });
      if (body.length > 8000) return send(res, 400, { error: 'Message too long.' });
      if (confirm !== true) return send(res, 400, { error: 'Not confirmed.' });
      try {
        await LANES[from.harness].mod.send(from, { kind: 'reply', message: body, images: [], expectPrompt: false, expectText: '' });
        // Sent: from here on nothing may report it as not sent.
        await delegations.markDone(record.id).catch((e) => console.error('[delegate] could not mark done:', e.message));
        await audit({ kind: 'delegate-result', harness: from.harness, session: from.ref, title: from.title, message: `[result from ${HARNESS_NAMES[helper.harness]}] ${body}`, ok: true });
        refresh().catch(() => {});
        return send(res, 200, { ok: true });
      } catch (e) {
        await audit({ kind: 'delegate-result', harness: from.harness, session: from.ref, title: from.title, message: `[result from ${HARNESS_NAMES[helper.harness]}] ${body}`, ok: false, error: e.message });
        return send(res, 502, { error: `Not sent: ${e.message}` });
      }
    }
    // Continue later: plan a Continue for a chat (by default two minutes after its usage limit resets), or cancel it.
    if (p === '/api/schedule' && req.method === 'POST') {
      const { id, at, confirm } = await readJson(req);
      const card = findCard(id || '');
      if (!card) return send(res, 404, { error: 'Session not on the board any more. Refresh.' });
      if (confirm !== true) return send(res, 400, { error: 'Not confirmed.' });
      if (!card.canReply) return send(res, 409, { error: card.replyBlockedReason || 'The board cannot type into this chat.' });
      const when = Number(at) || card.limit?.continueAt || 0;
      if (!when) return send(res, 400, { error: 'The agent did not say when its limit resets. Pick a time.' });
      if (when < Date.now() - 60000 || when > Date.now() + 8 * 24 * 3600e3) return send(res, 400, { error: 'Pick a time within the next week.' });
      const plan = await schedule.plan(card, when, card.limit ? `after the ${card.limit.label} resets` : '');
      await audit({ kind: 'schedule', harness: card.harness, session: card.ref, title: card.title, message: `[Continue planned for ${new Date(when).toISOString()}]`, ok: true });
      refresh().catch(() => {});
      return send(res, 200, { ok: true, plan });
    }
    if (p === '/api/schedule/cancel' && req.method === 'POST') {
      const { id } = await readJson(req);
      const card = findCard(id || '');
      const cancelled = await schedule.cancel(id || '');
      if (cancelled) await audit({ kind: 'schedule', harness: card?.harness || '', session: card?.ref || '', title: card?.title || '', message: '[planned Continue cancelled]', ok: true });
      refresh().catch(() => {});
      return send(res, 200, { ok: true, cancelled });
    }
    if (p === '/api/close' && req.method === 'POST') {
      const { id, mode, confirm } = await readJson(req);
      const card = findCard(id || '');
      if (!card) return send(res, 404, { error: 'Session not on the board any more. Refresh.' });
      if (mode === 'board') {
        closedCards.close(card.id);
        await audit({ kind: 'close', harness: card.harness, session: card.ref, title: card.title, message: '[closed on the board]', ok: true });
        refresh().catch(() => {});
        return send(res, 200, { ok: true, output: 'Closed on the board. It comes back if anything new happens in it.' });
      }
      if (mode !== 'end') return send(res, 400, { error: 'Unknown close mode' });
      if (confirm !== true) return send(res, 400, { error: 'Not confirmed.' });
      if (!card.canEnd || typeof LANES[card.harness].mod.endSession !== 'function') {
        return send(res, 409, { error: `The board can't end this ${HARNESS_NAMES[card.harness]} chat. You can still close it on the board.` });
      }
      try {
        const output = await LANES[card.harness].mod.endSession(card);
        closedCards.close(card.id);
        await audit({ kind: 'end', harness: card.harness, session: card.ref, title: card.title, message: '[ended the chat]', ok: true });
        refresh().catch(() => {});
        return send(res, 200, { ok: true, output });
      } catch (e) {
        await audit({ kind: 'end', harness: card.harness, session: card.ref, title: card.title, message: '[end the chat]', ok: false, error: e.message });
        return send(res, 502, { error: `Not ended: ${e.message}` });
      }
    }
    if (p === '/api/reopen' && req.method === 'POST') {
      const { id } = await readJson(req);
      const card = findCard(id || '');
      if (!card) return send(res, 404, { error: 'Session not on the board any more.' });
      closedCards.reopen(card.id);
      await audit({ kind: 'reopen', harness: card.harness, session: card.ref, title: card.title, message: '[reopened on the board]', ok: true });
      refresh().catch(() => {});
      return send(res, 200, { ok: true });
    }
    // Suggested reply for a card that needs you: written by the one-shot side chat when you ask for it.
    // A POST, so it needs the page token like every action (it spends a little model usage).
    if (p === '/api/suggest' && req.method === 'POST') {
      const { id, draft, purpose: wanted, to, agent: agentName, harness, folder } = await readJson(req);
      const purpose = PURPOSES.has(wanted) ? wanted : 'reply';
      // New chat has no chat yet: only what you typed (and the names of where it goes) is used.
      const card = purpose === 'newchat' ? { title: '', harness: typeof harness === 'string' ? harness : '' } : findCard(id || '');
      if (!card) return send(res, 404, { error: 'Session not on the board any more. Refresh.' });
      // Replies need a chat you can reply to; tasks and questions only read the chat.
      if (['reply', 'answer', 'changes'].includes(purpose) && !card.canReply) return send(res, 409, { error: 'No suggestion for this card.' });
      // What you had typed so far goes along: the suggestion is built on it.
      const typed = typeof draft === 'string' ? draft : '';
      if (purpose === 'newchat' && !cleanDraft(typed)) return send(res, 400, { error: 'Type a rough first message first; the suggestion tidies and completes it.' });
      const named = (v) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f"]/g, ' ').trim().slice(0, 40) : '');
      const extra = { to: named(to && HARNESS_NAMES[to] ? HARNESS_NAMES[to] : to) };
      // A settings save can precede a restart. Check the saved choice and the running lane before using even a cached reply.
      const s = loadSetup(SETUP_FILE);
      let agent;
      try { agent = suggestAgent({ harness: card.harness, kind: LANES[card.harness]?.kind }, s); }
      catch (e) { return send(res, 409, { error: e.message }); }
      if (LANES[agent]?.kind !== 'claude' || !connectedLanes().includes(agent)) {
        return send(res, 409, { error: `${HARNESS_NAMES[agent] || agent} is not connected right now. Check Settings → Agents.` });
      }
      const model = s.suggest.model || 'sonnet';
      const key = suggestKey(card, `${typed}${purpose === 'newchat' ? `|${named(agentName)}|${named(folder)}` : `|${extra.to}`}`, purpose, agent, model);
      if (suggestions.has(key)) return send(res, 200, { suggestion: suggestions.get(key) });
      try {
        const context = purpose === 'newchat' ? suggestNewChatPrompt(typed, { agentName: named(agentName), folderLabel: named(folder) }) : suggestPrompt(card, typed, purpose, extra);
        const suggestion = cleanSuggestion(await LANES[agent].mod.sideAsk({ context, model }), maxFor(purpose, typed));
        if (suggestions.size > 200) suggestions.delete(suggestions.keys().next().value);
        if (suggestion) suggestions.set(key, suggestion);
        return send(res, 200, { suggestion });
      } catch (e) {
        return send(res, 502, { error: `${HARNESS_NAMES[agent]} could not draft a suggestion. ${e.message}` });
      }
    }
    // Defer: tell the agent to hold off (leaving a menu with Esc first), then keep the card closed until your own
    // last message in that chat changes or you tap Resume.
    if (p === '/api/defer' && req.method === 'POST') {
      const { id, confirm, expectPrompt, expectText, seen } = await readJson(req);
      const card = findCard(id || '');
      if (!card) return send(res, 404, { error: 'Session not on the board any more. Refresh.' });
      if (confirm !== true) return send(res, 400, { error: 'Not confirmed.' });
      const changed = deferMismatch(card, { expectPrompt, expectText }) || cardMoved(card, seen);
      if (changed) return send(res, 409, { error: changed });
      const lane = LANES[card.harness].mod;
      if (!canDefer(card) || typeof lane.defer !== 'function') return send(res, 409, { error: `The board can't defer this ${HARNESS_NAMES[card.harness]} chat. Answer it in its own window.` });
      try {
        await lane.defer(card, DEFER_MESSAGE);
        closedCards.defer(card.id, [card.lastPrompt, DEFER_MESSAGE]);
        await audit({ kind: 'defer', harness: card.harness, session: card.ref, title: card.title, message: DEFER_MESSAGE, ok: true });
        refresh().catch(() => {});
        return send(res, 200, { ok: true, output: `Deferred. ${HARNESS_NAMES[card.harness]} was told to hold off; the card is in Closed until you come back to it.` });
      } catch (e) {
        await audit({ kind: 'defer', harness: card.harness, session: card.ref, title: card.title, message: DEFER_MESSAGE, ok: false, error: e.message });
        return send(res, 502, { error: `Not deferred: ${e.message}` });
      }
    }
    // Resume a deferred card: tell the agent to pick it back up, and put the card back on the board.
    if (p === '/api/resume' && req.method === 'POST') {
      const { id, confirm, seen } = await readJson(req);
      const card = findCard(id || '');
      if (!card) return send(res, 404, { error: 'Session not on the board any more. Refresh.' });
      if (confirm !== true) return send(res, 400, { error: 'Not confirmed.' });
      { const moved = cardMoved(card, seen); if (moved) return send(res, 409, { error: moved }); }
      if (!card.deferred || !card.canReply) return send(res, 409, { error: 'Only a deferred chat the board can type into can be resumed here.' });
      try {
        await LANES[card.harness].mod.send(card, { kind: 'reply', message: RESUME_MESSAGE, expectPrompt: false, expectText: '' });
        closedCards.reopen(card.id);
        await audit({ kind: 'resume', harness: card.harness, session: card.ref, title: card.title, message: RESUME_MESSAGE, ok: true });
        refresh().catch(() => {});
        return send(res, 200, { ok: true, output: `Resumed. ${HARNESS_NAMES[card.harness]} was told to pick it back up.` });
      } catch (e) {
        await audit({ kind: 'resume', harness: card.harness, session: card.ref, title: card.title, message: RESUME_MESSAGE, ok: false, error: e.message });
        return send(res, 502, { error: `Not resumed: ${e.message}` });
      }
    }
    if (p === '/api/lane' && req.method === 'POST') {
      const { lane, action, confirm } = await readJson(req);
      if (confirm !== true) return send(res, 400, { error: 'Not confirmed.' });
      // Claude Code / Codex: re-check only (read the agent again); never stops or relaunches a session.
      if (action === 'check' && Object.hasOwn(LANES, lane)) {
        try { await refresh(); } catch { return send(res, 503, { error: 'AgentHub could not refresh the agent status.' }); }
        const info = getSnapshot().lanes[lane];
        await audit({ kind: 'recheck', harness: lane, message: info?.reason || '', ok: !!info?.connected });
        return send(res, 200, { ok: true, output: info?.why || info?.reason || 'No current status for this agent.' });
      }
      if (action !== 'restart' || !RESTARTABLE.has(lane)) return send(res, 400, { error: 'That agent has no gateway the board can restart.' });
      try {
        const output = await LANES[lane].mod.restartGateway();
        await audit({ kind: 'restart-gateway', harness: lane, message: output, ok: true });
        setTimeout(() => refresh().catch(() => {}), 5000);
        return send(res, 200, { ok: true, output });
      } catch (e) {
        await audit({ kind: 'restart-gateway', harness: lane, ok: false, error: e.message });
        return send(res, 502, { error: `Restart failed: ${e.message}` });
      }
    }
    if (p === '/api/preview' && req.method === 'POST') {
      const { id, link, refresh: again } = await readJson(req);
      const card = findCard(id || '');
      if (!card) return send(res, 404, { error: 'Session not on the board any more. Refresh.' });
      // Only links that are actually on the card can be rendered.
      if (!(card.links || []).includes(link)) return send(res, 400, { error: 'That link is not on this card.' });
      try {
        const meta = (!again && await preview.cached(link)) || await preview.capture(link);
        return send(res, 200, { ...meta, macOnly: preview.macOnly(link) });
      } catch (e) {
        return send(res, 502, { error: `No preview: ${e.message}` });
      }
    }
    if (p === '/api/preview-img' && req.method === 'GET') {
      const file = await preview.imageFile(url.searchParams.get('k') || '', url.searchParams.get('size'));
      if (!file) return send(res, 404, { error: 'No such preview' });
      return sendFile(res, file, 'image/png');
    }
    if (p === '/api/action' && req.method === 'POST') {
      const { id, kind, text, confirm, expectPrompt, expectText, images: imageIds, option, seen } = await readJson(req);
      const card = findCard(id || '');
      if (!card) return send(res, 404, { error: 'Session not on the board any more. Refresh.' });
      { const moved = cardMoved(card, seen); if (moved) return send(res, 409, { error: moved }); }
      if (!Object.hasOwn(ACTION_TEXT, kind)) return send(res, 400, { error: 'Unknown action' });
      // Approve with another "Yes…" row of a permission menu: only a row the card itself offers.
      const yesRow = option === undefined ? null : (card.approveOptions || []).find((o) => o.index === option);
      if (option !== undefined && (kind !== 'approve' || !yesRow)) return send(res, 409, { error: 'That option is not on the card any more. Nothing was pressed. Refresh.' });
      let images;
      try { images = resolveImages(UPLOADS_DIR, imageIds); } catch (e) { return send(res, 400, { error: e.message }); }
      if (images.length && kind === 'approve') return send(res, 400, { error: 'Images go with a reply, not an approval.' });
      if (!card.canReply || typeof LANES[card.harness].mod.send !== 'function') {
        return send(res, 409, { error: card.replyBlockedReason || 'This lane cannot receive replies from the board.' });
      }
      const body = String(text || '').trim();
      if ((kind === 'reply' || kind === 'changes') && !body) return send(res, 400, { error: 'Type a message first.' });
      if (body.length > 8000) return send(res, 400, { error: 'Message too long.' });
      if (confirm !== true) return send(res, 400, { error: 'Not confirmed.' });
      const message = ACTION_TEXT[kind](body);
      const request = card.approvalStyle === 'request';
      const logged = (expectPrompt && kind === 'approve' ? (request ? '[approved the pending request once]' : `[pressed ${yesRow ? `“${yesRow.label}”` : 'Yes'} on the approval menu]`)
        : expectPrompt && kind === 'changes' ? (request ? `[denied the pending request] ${message}` : `[pressed No on the approval menu] ${body}`) : message)
        + imagesLogged(images);
      try {
        const result = await LANES[card.harness].mod.send(card, { kind, message, images, expectPrompt: !!expectPrompt, expectText: String(expectText || ''), ...(yesRow ? { option: yesRow.index } : {}) });
        await audit({ kind, harness: card.harness, session: card.ref, title: card.title, message: logged, ok: true });
        refresh().catch(() => {});
        return send(res, 200, { ok: true, sent: logged, output: result?.output || '' });
      } catch (e) {
        await audit({ kind, harness: card.harness, session: card.ref, title: card.title, message: logged, ok: false, error: e.message });
        return send(res, 502, { error: `Not sent: ${e.message}` });
      }
    }
    // An image you add to a message (already shrunk by the page). Saved on this computer; the page gets back its id.
    if (p === '/api/upload' && req.method === 'POST') {
      let body;
      try { body = await readJson(req, Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 4096); } catch { return send(res, 413, { error: 'That image is too large (8 MB at most).' }); }
      try {
        return send(res, 200, { id: await saveImage(UPLOADS_DIR, body.data) });
      } catch (e) {
        return send(res, 400, { error: e.message });
      }
    }
    // Start a new chat with one agent (New chat button). Only connected agents and the board's own folders.
    if (p === '/api/new-chat' && req.method === 'POST') {
      const body = await readJson(req);
      const problem = checkNewChat(body, { connected: connectedLanes(), folders: getSnapshot().folders.map((f) => f.path) });
      if (problem) return send(res, 400, { error: problem });
      let images;
      try { images = resolveImages(UPLOADS_DIR, body.images); } catch (e) { return send(res, 400, { error: e.message }); }
      const agent = body.agent;
      const message = body.message.trim();
      const title = chatTitle(message);
      const lane = LANES[agent].mod;
      try {
        const folder = typeof body.folder === 'string' ? body.folder : '';
        const started = await lane.startSession({ title, message, images, cwd: folder });
        await audit({ kind: 'new-chat', harness: agent, session: started.ref || started.target || '', title, message: message + imagesLogged(images), ok: true, folder: body.folder || '' });
        refresh().catch(() => {});
        return send(res, 200, { ok: true, ref: started.ref || '', paneId: started.paneId || '', ...(started.output ? { output: String(started.output).slice(0, 4000) } : {}) });
      } catch (e) {
        await audit({ kind: 'new-chat', harness: agent, session: '', title, message: message + imagesLogged(images), ok: false, error: e.message, folder: body.folder || '' });
        return send(res, 502, { error: `Not started: ${e.message}` });
      }
    }

    // Make an empty project folder inside the projects folder (New chat's "New folder…"). Confirmed, named, never a path.
    if (p === '/api/project-folder' && req.method === 'POST') {
      const { name, confirm } = await readJson(req);
      if (confirm !== true) return send(res, 400, { error: 'Not confirmed.' });
      const made = createProjectFolder({ root: config.projectsRoot, name });
      if (made.error) { await audit({ kind: 'project-folder', message: `[new folder refused] ${String(name || '').slice(0, 80)}`, ok: false, error: made.error }); return send(res, 400, { error: made.error }); }
      forgetFolderList();
      await audit({ kind: 'project-folder', message: `[new project folder] ${name}`, ok: true });
      await refresh().catch(() => {});
      return send(res, 200, { ok: true, path: made.path });
    }

    // Answer a multiple-choice question on a card. The question must still be exactly what you saw.
    if (p === '/api/choose' && req.method === 'POST') {
      const body = await readJson(req);
      const card = findCard(body.id || '');
      if (!card) return send(res, 404, { error: 'Session not on the board any more. Refresh.' });
      const problem = checkChoice(card, body) || cardMoved(card, body.seen);
      if (problem) return send(res, 409, { error: problem });
      if (!card.canReply) return send(res, 409, { error: card.replyBlockedReason || 'This lane cannot receive answers from the board.' });
      const q = card.question;
      const lane = LANES[card.harness].mod;
      const picks = q.multi ? body.pick : [body.pick];
      const typed = typeof body.text === 'string' ? body.text.trim() : '';
      const logged = q.kind === 'reply' ? replyChoiceMessage(q, body.pick)
        : `[answered “${(q.text || 'the question').split('\n').pop()}”: ${typed ? `typed: ${typed}` : picks.map((i) => q.options[i]).join(', ')}]`;
      try {
        // The board's snapshot can be seconds old: re-read the chat now and send only if the agent's last message is
        // still the question you saw (not answered in the app/terminal, not moved on).
        if (q.kind === 'reply' && !stillAsking(await lane.messages(card, 6), q.expect)) {
          return send(res, 409, { error: 'The agent has moved on since you looked (answered or changed). Nothing was sent. Refresh.' });
        }
        if (q.kind === 'reply') await lane.send(card, { kind: 'reply', message: logged, expectPrompt: false, expectText: '' });
        else if (typeof lane.choose === 'function') await lane.choose(card, { pick: body.pick, text: typed });
        else throw new Error('This agent cannot answer questions from the board.');
        await audit({ kind: 'choose', harness: card.harness, session: card.ref, title: card.title, message: logged, ok: true });
        refresh().catch(() => {});
        return send(res, 200, { ok: true, sent: logged });
      } catch (e) {
        await audit({ kind: 'choose', harness: card.harness, session: card.ref, title: card.title, message: logged, ok: false, error: e.message });
        return send(res, 502, { error: `Not sent: ${e.message}` });
      }
    }
    return send(res, 404, { error: 'not found' });
  }

  // Read-only triage summary (plain text, for anyone with the PIN). No actions.
  if ((p === '/triage' || p === '/triage.txt') && req.method === 'GET') {
    if (!authed) return send(res, 401, 'PIN required: open the board once on this device and log in, then come back.');
    // A strict session needs the page's token on every read, which a plain address in a browser cannot send.
    if (!config.demo && SESSIONS.mode === 'strict') return send(res, 403, 'Not available while strict sessions are on. Use the board.');
    const snap = getSnapshot();
    if (p === '/triage.txt') return send(res, 200, triageText(snap));
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    });
    return res.end(triageHtml(snap));
  }
  if (p === '/robots.txt') return send(res, 200, 'User-agent: *\nDisallow: /\n');
  const icon = /^\/icons\/(\w+)\.png$/.exec(p);
  if (icon) {
    const file = (await iconsReady).get(icon[1]);
    return file ? sendFile(res, file, 'image/png') : send(res, 404, 'no icon');
  }
  return serveStatic(req, res, p);
}

// ---------- listeners ----------
const listeners = new Map(); // address -> server

function listenOn(address) {
  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (!e.status) console.error('[http]', e);
      if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : 'Server error' });
    });
  });
  server.on('error', (e) => {
    console.error(`[net] could not listen on ${address}:${config.port}: ${e.message}`);
    listeners.delete(address);
    // Without this computer's own address the board is useless, and a second copy would run its own scheduler
    // beside the first (planned Continues sent twice). Usually AgentHub is already running (the service).
    if (address === '127.0.0.1') {
      console.error(`[net] Port ${config.port} is taken: AgentHub is probably running already. Stopping this copy.`);
      process.exit(1);
    }
  });
  server.listen(config.port, address);
  listeners.set(address, server);
}

function reconcileListeners() {
  const wanted = wantedAddresses();
  for (const [addr, kind] of wanted) {
    if (!listeners.has(addr)) {
      listenOn(addr);
      console.log(`[net] listening on http://${addr}:${config.port}  (${kind})`);
    }
  }
  for (const [addr, server] of listeners) {
    if (!wanted.has(addr)) {
      server.close();
      listeners.delete(addr);
      console.log(`[net] address ${addr} went away; stopped listening on it`);
    }
  }
}

// Let the board start immediately. Only icon requests wait for the first conversion.
const iconsReady = buildIcons({ icons: config.icons, dir: path.join(config.dataDir, 'icons') })
  .catch((e) => { console.error('[icons]', e.message); return new Map(); });
reconcileListeners();
setInterval(reconcileListeners, 30000);
await readTailscale();
setInterval(readTailscale, 5 * 60000);

const addrs = wantedAddresses();
const lan = [...addrs].find(([, k]) => k === 'lan')?.[0];
const ts = [...addrs].find(([, k]) => k === 'tailscale')?.[0];
console.log(config.demo ? '\nAgentHub DEMO is running: made-up agents and chats, nothing real is read or changed' : '\nAgentHub is running');
console.log(`  This computer:   http://localhost:${config.port}`);
if (lan) console.log(`  Home WiFi:  http://${lan}:${config.port}`);
if (ts) console.log(`  Tailscale:  http://${ts}:${config.port}${tailscaleDns ? `  or  http://${tailscaleDns}:${config.port}` : ''}`);
if (tailscaleHttpsUrl) console.log(`  Tailscale HTTPS (mic works): ${tailscaleHttpsUrl}`);
console.log(PIN_HASH ? '  Log in with your PIN on every device, this computer included. Forgot it? npm run set-pin'
  : '  No PIN set yet: run  npm run set-pin  on this computer.');
console.log('');

warmShellPath(); // so Detect and the welcome never block the board on a login shell
// Agent versions take a login shell per agent: read them now and again before the 30-minute cache runs out, so
// Settings never waits for them.
if (!config.demo) {
  versions().catch(() => {});
  setInterval(() => versions({ fresh: true }).catch(() => {}), 25 * 60000).unref();
}
startPolling();
promotions?.onStartup().catch(() => console.error('[private release] Could not save the verification result.'));

// Planned Continues (lib/schedule.js): every 20 s, send those whose time has come, after reading the agents fresh so
// the board checks each chat as it is right now.
let sendingPlanned = false;
async function sendPlannedContinues() {
  if (sendingPlanned) return; // the last run is still going (a slow read): never two at once
  sendingPlanned = true;
  try { await sendDuePlans(); } finally { sendingPlanned = false; }
}
async function sendDuePlans() {
  if (!(await schedule.anyDue())) return;
  await refresh().catch(() => {});
  const done = await schedule.runDue({
    findCard,
    send: (card) => LANES[card.harness].mod.send(card, { kind: 'reply', message: CONTINUE_MESSAGE, images: [], expectPrompt: false, expectText: '' }),
    log: (plan, card, ok, why) => audit({ kind: 'schedule', harness: card?.harness || plan.harness, session: card?.ref || '', title: plan.title,
      message: ok ? `[planned Continue sent] ${CONTINUE_MESSAGE}` : `[planned Continue not sent] ${why}`, ok }),
  });
  if (done.length) refresh().catch(() => {});
}
setInterval(() => { sendPlannedContinues().catch((e) => console.error('[schedule] failed', e)); }, 20000);
