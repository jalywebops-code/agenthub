// AgentHub board UI. Vanilla JS, no build step. All data rendered with textContent.
import { activity, runningIndicator, agentIconKey, agentStatus, sessionLabel, sessionController, controllerCounts, foldApplies, pickAge, cardActions, boardLayout, newestFirst, effectiveView, COLUMNS, columnOf, DEFER_TEXT, RESUME_TEXT, CONTINUE_TEXT, createGoneCards } from './activity.js';
import { attachLogo } from './logo.js';

// Until the first board data arrives; then each agent's name comes from this install's setup (load()).
const HARNESS = { hermes: 'Hermes', openclaw: 'OpenClaw', claude: 'Claude Code', codex: 'Codex', muse: 'Muse Code', slack: 'Slack' };
// What each lane is, from the board data: 'claude' for every Claude Code account (they share Claude's mark, and are
// told apart by their accent colours and tag), else the agent itself.
const kindOf = (harness) => state.data?.lanes?.[harness]?.kind || harness;
const laneOf = (harness) => state.data?.lanes?.[harness] || {};
// Claude Code and Codex use tmux. Muse Code and ACP agents also need a project folder.
const runsInTmux = (harness) => ['claude', 'codex'].includes(kindOf(harness));
const runsInFolder = (harness) => runsInTmux(harness) || ['muse', 'acp'].includes(kindOf(harness));
const STATUS_LABEL = { blocked: 'Blocked', review: 'Review', update: 'Update', working: 'Running', idle: 'Idle', done: 'Done' };
const needsYou = (c) => (c.status === 'blocked' || c.status === 'review') && !c.closedAt;
const demoDots = new URLSearchParams(location.search).get('dots');
const demoPromotion = new URLSearchParams(location.search).get('promotion');

const state = {
  data: null,
  // This device's view (Cards / Compact / Columns); '' until it picks one (then Compact on a phone, Cards on a computer).
  view: (() => { try { return localStorage.getItem('agenthub_view') || ''; } catch { return ''; } })(),
  rowsOpen: new Set(), // compact rows you opened in place (kept across refreshes)
  needs: false,
  status: 'all',
  harness: 'all',
  q: '',
  openDone: new Set(),
  collapsed: new Set(), // projects you folded away (kept across refreshes)
  // This device's own time window ('' until it picks one), then the board default from Settings.
  deviceAge: (() => { try { return localStorage.getItem('agenthub_age') || ''; } catch { return ''; } })(),
  age: '7d',
  settings: null,
  opened: new Set(), // quiet projects you opened although Settings folds them
  mainOpen: new Set(), // projects you opened in the main view (they start folded there)
  commands: {}, // harness -> [{ name, description }]
  pillsKey: '',
  restarting: new Set(), // agents whose gateway the board is restarting right now (orange light)
  boardRestartUntil: 0, // while AgentHub itself restarts, a lost connection is a restart, not an outage
};

const $ = (id) => document.getElementById(id);
const sheet = $('sheet');
const sheetBody = $('sheetBody');

// ---------- tiny DOM helper ----------
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

function fmtDur(ms) {
  const m = Math.max(0, Math.floor(ms / 60000));
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m`;
  const hr = Math.floor(m / 60);
  if (hr < 24) return `${hr}h ${m % 60}m`;
  const d = Math.floor(hr / 24);
  return `${d}d ${hr % 24}h`;
}
const ago = (t) => (t ? (fmtDur(Date.now() - t) === 'just now' ? 'just now' : `${fmtDur(Date.now() - t)} ago`) : '');
/** Compact age for the status pill: "4m", "2h", "3d". */
const short = (t) => fmtDur(Date.now() - t).split(' ')[0].replace('just', 'now');
const when = (t) => new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
const folderName = (p) => (p ? p.replace(/\/+$/, '').split('/').pop() : '');

function toast(msg, ms = 3200) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), ms);
}

/**
 * A Claude account's short tag (its setup's `tag`, e.g. "WORK") as a small badge in the account's colour, on its button
 * and its cards; null for an agent without one.
 */
function acctBadge(k) {
  const tag = laneOf(k).tag;
  return tag ? h('span', { class: 'acct', 'aria-hidden': 'true' }, tag) : null;
}
/**
 * The agent's name where its tag badge is shown beside it. Claude Code: the default account (the plain `claude`
 * command, id "claude") is just "Claude", and so is any account with a tag (its badge says which one); an extra
 * account without a tag keeps its own name, so two accounts never look the same.
 */
function nameBesideTag(k) {
  const lane = laneOf(k);
  if ((lane.kind || kindOf(k)) === 'claude' && (k === 'claude' || lane.tag)) return 'Claude';
  if (lane.name === 'DeepSeek Harness' && agentIconKey(k, lane) === 'deepseek') return 'DeepSeek';
  return lane.name || HARNESS[k] || k;
}

/** The agent's local mark, or an initial if missing. */
// Icons that failed to load: drawn as the stand-in straight away after that, never requested again on each redraw.
const missingIcons = new Set();
function agentIcon(harness, cls = 'agent-icon', lane = laneOf(harness)) {
  const icon = agentIconKey(harness, lane);
  const fallback = ['antigravity', 'gemini', 'cursor', 'goose'].includes(icon) ? 'acp' : icon;
  const initial = fallback === 'acp' ? lane.name || HARNESS[harness] || icon : icon;
  const standIn = () => h('span', { class: `${cls} mark mark-${fallback}`, 'aria-hidden': 'true' }, initial[0].toUpperCase());
  if (icon === 'acp') return standIn();
  if (missingIcons.has(icon)) return standIn();
  const img = h('img', { class: cls, src: `/icons/${icon}.png`, alt: '', width: '20', height: '20', 'aria-hidden': 'true' });
  img.addEventListener('error', () => { missingIcons.add(icon); img.replaceWith(standIn()); }, { once: true });
  return img;
}

function cardController(c) {
  const owner = sessionController(c, state.data?.lanes);
  return owner && !isHidden(owner.agent) ? owner : null;
}

function sessionIcon(key, cls, owner) {
  const main = agentIcon(key, cls);
  if (!owner) return main;
  return h('span', { class: 'agent-stack', 'aria-hidden': 'true' }, main,
    agentIcon(owner.agent, 'controller-icon'));
}

function laneControllers(key) {
  if (state.boardHealth !== 'ok') return [];
  const health = laneStatus(key).health;
  if (['unknown', 'down', 'restarting'].includes(health)) return [];
  return controllerCounts(state.data.cards, key, state.data.lanes).filter((o) => !isHidden(o.agent));
}

function controllerSummary(owners) {
  return owners.map(({ count, kind, name }) => {
    const s = count === 1 ? '' : 's';
    if (kind === 'kanban') return `${count} ${name} builder${s}`;
    if (kind === 'delegation') return `${count} task${s} from ${name}`;
    return `${count} session${s} via ${name}`;
  }).join(' · ');
}

function controllerLine(key) {
  const owners = laneControllers(key);
  return h('p', { class: 'lane-line', 'data-controllers': key, hidden: !owners.length },
    owners.length ? agentIcon(owners[0].agent, 'pill-icon') : null, controllerSummary(owners));
}

// ---------- API ----------
// The token every action carries. The server hands it out only in the login answer; it is kept in this page's own
// storage (separate for each port), never in a cookie, so a cookie that leaks elsewhere can't be used to act.
const TOKEN_KEY = 'agenthub_action_token';
// Strict sessions (Settings → Security): the token lives in this page's memory only, never in storage.
function storedToken() {
  if (state.strict) return '';
  try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; }
}
function storeToken(token) {
  try { if (token && !state.strict) localStorage.setItem(TOKEN_KEY, token); else localStorage.removeItem(TOKEN_KEY); } catch { /* private mode */ }
}

async function api(path, opts = {}) {
  const open = path === '/api/login' || path === '/api/first-pin' || path === '/api/pair/claim' || path.startsWith('/api/webauthn/login');
  const acting = opts.method === 'POST' && !open && !state.demo;
  const headers = opts.body ? { 'Content-Type': 'application/json' } : {};
  if (acting) {
    const token = state.token || storedToken();
    if (!token) { showLogin('Enter your PIN once more to act from this device.'); throw new Error('PIN required'); }
    headers['X-AgentHub-Token'] = token;
  } else if (!open && (state.token || storedToken())) {
    headers['X-AgentHub-Token'] = state.token || storedToken(); // strict sessions want it on reads too
  }
  const res = await fetch(path, { ...opts, headers, credentials: 'same-origin' });
  if (res.status === 401 && !open) { state.token = ''; storeToken(''); showLogin(); throw new Error('PIN required'); }
  const data = await res.json().catch(() => ({}));
  if (res.status === 403 && data.relogin) {
    state.token = '';
    storeToken('');
    showLogin('Enter your PIN once more to act from this device.');
    throw new Error('PIN required');
  }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}
const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body) });

/**
 * How current the board is, shown as the ring around the refresh button (teal current, amber stale, red offline).
 * The words appear next to it only when something is wrong; the button's label always carries them.
 */
const freshnessWindow = () => (state.data?.refreshMs || 30000) * 2 + 15000;
function showHealth() {
  if (!state.data?.generatedAt) return;
  const age = Date.now() - state.data.generatedAt;
  if (age < freshnessWindow()) setHealth('ok', `Updated ${ago(state.data.generatedAt) || 'just now'}`);
  else setHealth('stale', age < 300000 ? `No new data for ${Math.round(age / 1000)} s` : `Updated ${ago(state.data.generatedAt)}`);
}

function setHealth(kind, text) {
  state.boardHealth = kind;
  const btn = $('refreshBtn');
  btn.dataset.health = kind;
  btn.title = `Refresh: read every agent now · ${text}`;
  btn.setAttribute('aria-label', `Refresh: read every agent now. ${text}`);
  $('updated').textContent = kind === 'ok' ? '' : text;
  if (state.data) renderAgentPills();
}

/**
 * A new version of the page (its files changed on the computer): reload once it is safe, never while you are typing,
 * have a sheet or card open, or are touching the board. An installed app keeps running the page it loaded, so without
 * this it would only update when you reload it yourself.
 */
function noticeNewVersion(version) {
  if (!version) return;
  if (!state.pageVersion) { state.pageVersion = version; return; }
  if (version === state.pageVersion || state.reloadWaiting) return;
  state.reloadWaiting = true;
  const tryReload = () => {
    const busy = sheet.open || $('login').open || touching || document.activeElement?.matches('textarea, input, select');
    if (busy) { setTimeout(tryReload, 5000); return; }
    location.reload();
  };
  tryReload();
}

/** `readNow`: have the server read every agent first (the page just opened, e.g. pulled to refresh). */
async function load({ readNow = false } = {}) {
  if (document.hidden || $('login').open) return;
  try {
    // "since": the board this page already shows. When nothing changed the server answers with no body (204), so
    // checking every 5 seconds costs almost nothing while the board itself only changes every 30.
    const have = !readNow && state.data?.generatedAt && state.data.age === state.age ? `&since=${state.data.generatedAt}:${state.age}` : '';
    const fresh = await api(`/api/board?age=${encodeURIComponent(state.age)}${have}${readNow ? '&fresh=1' : ''}`)
      .finally(() => { if (readNow) state.readingNow = false; });
    if (!fresh.generatedAt || fresh.generatedAt < state.data?.generatedAt) { showHealth(); return; }
    const before = state.data?.generatedAt;
    noticeNewVersion(fresh.version);
    state.data = fresh;
    if (fresh.welcome && !state.welcomeShown && !sheet.open) { state.welcomeShown = true; setTimeout(openWelcome, 300); }
    state.allCards = fresh.cards || [];
    if (!state.demo && !state.deviceChecked) { state.deviceChecked = true; checkDevices(); } // does this computer need to watch for new devices?
    noticeWaiting(state.allCards); // a chime and the tab count when something new needs you
    applyHidden();
    // Agent names come from this install's setup (e.g. each Claude account's own label).
    for (const [k, lane] of Object.entries(fresh.lanes || {})) if (lane.name) HARNESS[k] = lane.name;
    showHealth();
    renderSoon(); // new data: never redraw under a finger
    if (state.demo && demoPromotion && !state.releaseExampleShown && !sheet.open) {
      const example = state.allCards.find(isReleaseExample);
      if (example) {
        state.releaseExampleShown = true;
        if (demoPromotion === 'menu') openCard(example);
        else openPrivatePromotion(example);
      }
    }
    if (fresh.generatedAt !== before) {
      // The server waits 30 s after it finishes reading the agents, so one round is 30 s plus the reading time: the
      // gap between two boards measures it. A gap far off (a restart, a sleeping laptop) is ignored.
      const gap = before ? fresh.generatedAt - before : 0;
      const cycle = fresh.refreshMs || 30000;
      if (gap > cycle && gap < cycle * 2) state.roundMs = gap;
      startClock(!!before); // the server read every agent again: pulse (not on the first load) and go round again
    }
  } catch (e) {
    if (e.message === 'PIN required') return;
    if (Date.now() < state.boardRestartUntil) setHealth('restarting', 'Restarting AgentHub…');
    else setHealth('offline', `Offline: ${e.message}`);
  }
}

/**
 * The refresh button as a clock: a light green spark goes once round the ring, clockwise from 12 o'clock,
 * over one board round (30 s plus the time the server takes to read the agents, as measured), starting from when the
 * server last read them. As it reaches 12 the page asks for the new board at once, so new data lands with the spark
 * at 12; the ring then gives one faint pulse and the spark sets off again. If the server is late the spark waits at 12.
 * While the page itself asked for a read (Refresh, pull down, opening the page) the spark is the only thing that moves:
 * it speeds up from where it is and laps the ring (startSpin), then runs on to its countdown place (stopSpin).
 */
let clockCheck = 0;
let landing = null; // the spark's last stretch back to its countdown place, while it is on it
const LAP_MS = 900; // one lap of the ring while reading

/** The angle the countdown spark is at `ahead` ms from now (0 at 12 o'clock, 360 after one board round). */
function countdownAngle(ahead = 0) {
  const round = state.roundMs || (state.data?.refreshMs || 30000) + 2000;
  const elapsed = Math.min(round, Math.max(0, Date.now() + ahead - (state.data?.generatedAt || Date.now())));
  return (elapsed / round) * 360;
}
/** Where the spark is drawn right now, 0 to 360. */
const sparkNow = () => (parseFloat(getComputedStyle($('refreshBtn'), '::before').getPropertyValue('--sweep')) || 0) % 360;

function endLanding() {
  if (!landing) return;
  clearTimeout(landing.timer);
  landing = null;
  $('refreshBtn').classList.remove('landing');
}

/** A read the page asked for: the spark speeds up from where it is, round to 12, and keeps lapping until it lands. */
function startSpin() {
  const btn = $('refreshBtn');
  if (btn.classList.contains('reading')) return;
  const from = sparkNow(); // (read before the landing class goes: pressed again mid-landing, it carries on from there)
  endLanding();
  btn.style.setProperty('--from', `${from}deg`);
  btn.style.setProperty('--home', `${Math.round((1 - from / 360) * LAP_MS)}ms`);
  btn.classList.add('reading');
}

/**
 * The read is over: the spark carries on round, at the same speed, to where the countdown now is (just past 12 when
 * new data landed) and the countdown takes over from there, so it never jumps. `pulse`: the ring pulses as it arrives.
 */
function stopSpin(pulse = false) {
  const btn = $('refreshBtn');
  if (landing) { landing.pulse ||= pulse; return; }
  if (!btn.classList.contains('reading') || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    btn.classList.remove('reading');
    if (pulse) btn.classList.add('pulse');
    return;
  }
  const from = sparkNow();
  const ahead = (a) => (a <= from ? a + 360 : a);
  const ms = (to) => ((to - from) / 360) * LAP_MS;
  const to = ahead(countdownAngle(ms(ahead(countdownAngle())))); // where the countdown will be when the spark gets there
  btn.style.setProperty('--from', `${from}deg`);
  btn.style.setProperty('--to', `${to}deg`);
  btn.style.setProperty('--land', `${Math.round(ms(to))}ms`);
  btn.classList.add('landing');
  btn.classList.remove('reading');
  landing = { pulse, timer: setTimeout(() => {
    const withPulse = landing.pulse;
    endLanding();
    if (withPulse) btn.classList.add('pulse');
  }, ms(to)) };
}

function startClock(pulse = false) {
  const btn = $('refreshBtn');
  const round = state.roundMs || (state.data?.refreshMs || 30000) + 2000;
  const elapsed = Math.min(round, Math.max(0, Date.now() - (state.data?.generatedAt || Date.now())));
  btn.style.setProperty('--cycle', `${round}ms`);
  btn.style.setProperty('--elapsed', `${-elapsed}ms`);
  btn.classList.remove('clock', 'pulse');
  void btn.offsetWidth; // restart the animations
  btn.classList.add('clock');
  if (state.readingNow) return; // still waiting for the read the page asked for: the spark keeps lapping, no pulse yet
  stopSpin(pulse);
  clearTimeout(clockCheck);
  clockCheck = setTimeout(load, round - elapsed + 300); // look for the new board as the spark reaches 12
}

// ---------- login ----------
function showLogin(why = '') {
  $('loginError').textContent = why;
  if (!$('login').open) $('login').showModal();
  $('pin').focus();
  // A brand-new board has no PIN yet: on the computer itself you create it here (the welcome's first step).
  fetch('/api/hello').then((r) => r.json()).then((hello) => {
    state.strict = hello.session === 'strict';
    state.idleMinutes = hello.idleMinutes || 5;
    if (hello.needsPin) { createPinMode(hello.here); return; }
    // A passkey set up for this address: Face ID / Touch ID first, the PIN stays as the fallback.
    $('passkeyGo').hidden = !(hello.passkey && window.PublicKeyCredential && window.isSecureContext);
    if (state.strict && !why) $('loginNote').textContent = 'AgentHub is locked. Unlock it with your PIN' + ($('passkeyGo').hidden ? '.' : ' or this device.');
  }).catch(() => {});
}
let creatingPin = false;
function createPinMode(here) {
  creatingPin = here;
  $('loginTitle').textContent = here ? 'Welcome to AgentHub' : 'AgentHub has no PIN yet';
  $('loginNote').textContent = here
    ? 'First, choose the PIN every device will log in with: 8 to 12 digits. It is kept only as a scrambled copy on this computer.'
    : 'Open AgentHub on the computer it runs on (http://localhost:4400) to create its PIN, then log in here.';
  $('pin').hidden = !here;
  $('pin2').hidden = !here;
  $('loginGo').hidden = !here;
  $('pin').placeholder = 'New PIN (8–12 digits)';
  $('pin').setAttribute('autocomplete', 'new-password');
  $('loginGo').textContent = 'Create PIN';
}
// ---------- device identity (Settings → Trusted devices) ----------
// A random id and secret kept in this browser. The board keeps only a hash of the secret; with device trust on, a device
// it does not know has to be approved on the computer before it gets in.
const DEVICE_KEY = 'agenthub_device';
function deviceIdentity() {
  try {
    const d = JSON.parse(localStorage.getItem(DEVICE_KEY) || 'null');
    if (/^[a-f0-9]{32}$/.test(d?.id) && /^[a-f0-9]{64}$/.test(d?.secret)) return d;
  } catch { /* none yet */ }
  const hex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const d = { id: hex(16), secret: hex(32) };
  try { localStorage.setItem(DEVICE_KEY, JSON.stringify(d)); } catch { /* private mode: this visit only */ }
  return d;
}

/** The PIN was right but this device is new: show the words, wait for the computer to say yes (5 minutes at most). */
async function waitForApproval(res) {
  const note = $('loginNote');
  const was = note.textContent;
  $('pin').hidden = true;
  $('loginGo').hidden = true;
  note.textContent = `Waiting for approval on the computer AgentHub runs on. It shows these words: “${res.words}”. Approve it there only if they match.`;
  try {
    for (let i = 0; i < 160; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      const r = await post('/api/pair/claim', { pairId: res.pairId, claim: res.claim });
      if (r.state === 'approved') { state.token = r.token || ''; storeToken(state.token); return true; }
      if (r.state === 'rejected') throw new Error('The computer said no. Nothing was shared.');
      if (r.state === 'gone') throw new Error('The request ran out (it lasts 5 minutes). Enter your PIN to try again.');
    }
    throw new Error('Nobody approved it in time. Enter your PIN to try again.');
  } finally {
    note.textContent = was;
    $('pin').hidden = false;
    $('loginGo').hidden = false;
  }
}

/** A login (PIN or passkey) was accepted: keep its token (in memory only when strict), open the board. */
async function afterLogin(res) {
  if (res.pending) await waitForApproval(res);
  else { state.strict = res.session === 'strict'; state.token = res.token || ''; storeToken(state.token); }
  $('pin').value = '';
  $('login').close();
  armIdle();
  await loadSettings();
  load();
}

// ---------- passkeys and locking (Settings → Security) ----------
const b64uToBuf = (t) => { const s = t.replace(/-/g, '+').replace(/_/g, '/'); return Uint8Array.from(atob(s + '='.repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0)).buffer; };
const bufToB64u = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function unlockWithPasskey() {
  $('loginError').textContent = '';
  $('passkeyGo').disabled = true;
  try {
    const o = await post('/api/webauthn/login-options', {});
    const cred = await navigator.credentials.get({ publicKey: { challenge: b64uToBuf(o.challenge), rpId: o.rpId, userVerification: 'required', timeout: 60000,
      allowCredentials: o.allow.map((id) => ({ type: 'public-key', id: b64uToBuf(id) })) } });
    const r = cred.response;
    const res = await post('/api/webauthn/login', { id: bufToB64u(cred.rawId), clientDataJSON: bufToB64u(r.clientDataJSON), authenticatorData: bufToB64u(r.authenticatorData),
      signature: bufToB64u(r.signature), device: deviceIdentity() });
    await afterLogin(res);
  } catch (e) {
    $('loginError').textContent = e.name === 'NotAllowedError' ? 'Not unlocked. Try again, or use the PIN.' : e.message;
  } finally {
    $('passkeyGo').disabled = false;
  }
}
$('passkeyGo').addEventListener('click', unlockWithPasskey);

/** Lock: end this login on the server, forget the token, and wipe what the page shows. */
async function lockNow(why = 'AgentHub is locked.') {
  if (!state.token && !storedToken()) return;
  try { await post('/api/lock', {}); } catch { /* the page locks either way */ }
  state.token = '';
  storeToken('');
  state.data = null;
  state.allCards = [];
  if (sheet.open) sheet.close();
  $('board').replaceChildren();
  showLogin(why);
}
$('lockBtn').addEventListener('click', () => lockNow('AgentHub is locked.'));

// Strict sessions lock themselves: after the idle time with no touch or key, and after the page was out of sight that long.
let idleTimer = 0;
let hiddenAt = 0;
function armIdle() {
  clearTimeout(idleTimer);
  if (!state.strict || !state.token) return;
  idleTimer = setTimeout(() => lockNow('Locked after sitting idle.'), (state.idleMinutes || 5) * 60000);
}
for (const ev of ['pointerdown', 'keydown', 'touchstart', 'scroll']) document.addEventListener(ev, armIdle, { passive: true, capture: true });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenAt = Date.now(); return; }
  if (state.strict && state.token && hiddenAt && Date.now() - hiddenAt > (state.idleMinutes || 5) * 60000) lockNow('Locked while you were away.');
  hiddenAt = 0;
});

$('loginForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  $('loginError').textContent = '';
  try {
    if (creatingPin) {
      const pin = $('pin').value.trim();
      if (!/^\d{8,12}$/.test(pin)) { $('loginError').textContent = 'A PIN is 8 to 12 digits.'; return; }
      if (pin !== $('pin2').value.trim()) { $('loginError').textContent = 'The two PINs differ.'; return; }
      const made = await post('/api/first-pin', { pin });
      state.token = made.token || '';
      storeToken(state.token);
      creatingPin = false;
      $('login').close();
      await loadSettings();
      load();
      return;
    }
    const res = await post('/api/login', { pin: $('pin').value.trim(), device: deviceIdentity() });
    await afterLogin(res);
  } catch (e) {
    $('loginError').textContent = e.message;
  }
});
$('login').addEventListener('cancel', (ev) => ev.preventDefault());

// ---------- filters ----------
function filtered() {
  const q = state.q.toLowerCase();
  return (state.data?.cards || []).filter((c) => {
    // Closed cards only show under the "Closed" filter.
    if (state.status === 'closed') return !!c.closedAt;
    if (c.closedAt) return false;
    if (state.needs && !needsYou(c)) return false;
    if (state.status !== 'all' && c.status !== state.status) return false;
    if (state.harness !== 'all' && c.harness !== state.harness) return false;
    if (q) {
      const lane = laneOf(c.harness);
      const hay = [c.title, c.project, HARNESS[c.harness], lane.tag, sessionLabel(c, lane), cardController(c)?.caption,
        c.lastPrompt, c.lastReply, c.cwd].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

$('statusChips').addEventListener('click', (ev) => {
  const b = ev.target.closest('button'); if (!b) return;
  state.status = b.dataset.status;
  for (const x of $('statusChips').querySelectorAll('button')) x.setAttribute('aria-pressed', String(x.dataset.status === state.status));
  render();
});
$('search').addEventListener('input', (ev) => { state.q = ev.target.value; render(); });

// Computers (1100px+): search sits in the top bar, between the logo and the buttons (the agent row then holds only
// agents and can wrap onto a second row). Below that it stays in the filter row. One element, moved: what you typed
// stays, and Tab follows it.
const WIDE_HEADER = window.matchMedia('(min-width: 1100px)');
function placeSearch() {
  const box = document.querySelector('label.search');
  if (WIDE_HEADER.matches) $('updated').after(box);
  else $('glance').after(box);
}
WIDE_HEADER.addEventListener('change', placeSearch);
placeSearch();
// "/" jumps to search (when not typing somewhere already).
document.addEventListener('keydown', (ev) => {
  if (ev.key !== '/' || ev.metaKey || ev.ctrlKey || ev.altKey) return;
  if (ev.target.closest?.('input, textarea, select, [contenteditable], dialog')) return;
  ev.preventDefault();
  $('search').focus();
});

// At a glance: how many chats are blocked, to review, running and updates in the time window (for the chosen agent),
// each a button that shows only those; pressed again it shows everything.
const GLANCE = [['blocked', 'blocked'], ['review', 'to review'], ['working', 'running'], ['update', 'updates']];
function drawGlance() {
  const cards = (state.data?.cards || []).filter((c) => !c.closedAt && (state.harness === 'all' || c.harness === state.harness)
    && !isHidden(c.harness));
  $('glance').replaceChildren(...GLANCE.map(([status, word]) => {
    const n = cards.filter((c) => c.status === status).length;
    const on = state.status === status;
    return h('button', { type: 'button', class: `glance-item ${status}`, 'aria-pressed': String(on), disabled: !n && !on,
      title: on ? 'Show every status again' : `Show only ${word}`,
      onclick: () => $('statusChips').querySelector(`[data-status="${on ? 'all' : status}"]`)?.click() },
    h('span', { class: 'glance-dot', 'aria-hidden': 'true' }), h('b', {}, String(n)), ` ${word}`);
  }));
}

// Phones: the status and time dropdowns press the same chips a computer shows, so both always agree.
$('statusSelect').addEventListener('change', (ev) => $('statusChips').querySelector(`[data-status="${ev.target.value}"]`)?.click());
$('ageSelect').addEventListener('change', (ev) => $('ageChips').querySelector(`[data-age="${ev.target.value}"]`)?.click());
/** The dropdowns show the current choice; a status other than All gets an outline so a filter on is easy to see. */
function syncSelects() {
  $('statusSelect').value = state.status;
  $('statusSelect').classList.toggle('on', state.status !== 'all');
  $('ageSelect').value = state.age;
}

// How far back the board looks (Blocked and Running always show). Kept on this device; the server filters.
function showAge() {
  for (const b of $('ageChips').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.age === state.age));
  syncSelects();
}
$('ageChips').addEventListener('click', (ev) => {
  const b = ev.target.closest('button'); if (!b) return;
  state.age = b.dataset.age;
  state.deviceAge = state.age;
  try { localStorage.setItem('agenthub_age', state.age); } catch { /* private mode */ }
  showAge();
  load();
});
showAge();
$('newChat').addEventListener('click', () => openNewChat());
$('settingsBtn').addEventListener('click', () => openSettings());

// ---------- agent pills: filter + status light; the arrow on a pill opens the agent's menu ----------
function setHarness(key) {
  state.harness = key;
  render();
}

// ---------- agents hidden on this device ----------
// For screenshots: an agent hidden here loses its button, its cards and its place in New chat, Ask, Hand off and
// Have Hermes do it, on this device only. It keeps running and nothing is sent to it; other devices still show it.
// Hidden from its menu; shown again from Settings → On this device.
state.hidden = (() => { try { return new Set(JSON.parse(localStorage.getItem('agenthub_hidden') || '[]')); } catch { return new Set(); } })();
const isHidden = (key) => state.hidden.has(key);
/** The board's cards without those of agents hidden here (all of them stay in state.allCards). */
function applyHidden() {
  if (state.data) state.data.cards = (state.allCards || []).filter((c) => !isHidden(c.harness) && !isGone(c));
}

// ---------- a card you just answered leaves the board at once ----------
// The agent takes a moment to move on, and a card that hangs there makes you wonder whether it went through and send it
// twice (which costs tokens). So the card is taken off the board the moment you confirm. It stays away until the agent's
// own state changes (its activity moves), and for at most 20 seconds; if the send fails it comes straight back.
const gone = createGoneCards();
const isGone = (c) => gone.isGone(c);
function hideCardNow(c) {
  gone.hide(c);
  applyHidden();
  render();
}
function showCardAgain(c) {
  gone.show(c);
  applyHidden();
  render();
}
/** Appearance, style and logo motion take effect immediately on this device. */
function themeChoice() {
  const sel = h('select', { 'aria-label': 'Appearance' },
    ...[['system', 'Match this device'], ['light', 'Light'], ['dark', 'Dark']].map(([v, label]) => h('option', { value: v }, label)));
  sel.value = window.agenthubTheme?.choice() || 'system';
  sel.addEventListener('change', () => window.agenthubTheme?.set(sel.value));
  // Classic, or the embossed "tactile" look (public/tactile.css). Also this device only.
  const style = h('select', { 'aria-label': 'Style' },
    ...[['classic', 'Classic'], ['tactile', 'Tactile']].map(([v, label]) => h('option', { value: v }, label)));
  style.value = window.agenthubTheme?.style?.() || 'classic';
  style.addEventListener('change', () => window.agenthubTheme?.setStyle?.(style.value));
  window.addEventListener('agenthub-theme', (ev) => { sel.value = ev.detail.choice; style.value = ev.detail.style || 'classic'; });
  const logo = h('input', { type: 'checkbox', checked: window.agenthubTheme.playfulLogo(),
    'aria-labelledby': 'playful-logo-label', 'aria-describedby': 'playful-logo-help',
    onchange: (ev) => window.agenthubTheme.setPlayfulLogo(ev.target.checked) });
  const help = matchMedia('(prefers-reduced-motion: reduce)').matches
    ? 'Reduced motion is on. The logo still refreshes the board without animation.'
    : 'Tap the logo to bounce. Turn this off for a spin. Both refresh the board.';
  return [
    h('label', { class: 'nc-field' }, h('span', {}, 'Appearance'), sel),
    h('label', { class: 'nc-field' }, h('span', {}, 'Style'), style),
    h('div', { class: 'feature-block' }, h('label', { class: 'set-toggle' }, logo,
      h('span', {}, h('strong', { id: 'playful-logo-label' }, 'Playful logo'),
        h('span', { class: 'note', id: 'playful-logo-help' }, help)))),
  ];
}

/** One "Show <agent>" switch per agent (the All button's menu and Settings → On this device). */
function agentToggles() {
  return Object.keys(state.data?.lanes || {}).map((k) => h('label', { class: 'set-toggle' },
    h('input', { type: 'checkbox', checked: !isHidden(k), onchange: (ev) => setHidden(k, !ev.target.checked) }), h('span', {}, `Show ${HARNESS[k]}`)));
}

/** The arrow on the All button: choose which agents this board shows on this device. */
function openAllMenu() {
  openMenuSheet('Agents on this board',
    h('p', { class: 'note' }, 'On this device only. A hidden agent keeps running; nothing is sent to it.'),
    h('div', { class: 'set-section' }, ...agentToggles()),
    h('button', { type: 'button', onclick: () => sheet.close() }, 'Done'));
}

function setHidden(key, hide) {
  if (hide) state.hidden.add(key); else state.hidden.delete(key);
  try { localStorage.setItem('agenthub_hidden', JSON.stringify([...state.hidden])); } catch { /* private mode: this visit only */ }
  if (hide && state.harness === key) state.harness = 'all';
  applyHidden();
  render();
}

/**
 * A tap runs `onTap`; a click on the small arrow inside the button (`.pill-more`) runs `onMenu`. Nothing opens by
 * waiting: no press-and-hold timer. Right-click, the menu key, Shift+F10 and the Down arrow open it from the keyboard.
 */
function menuButton(el, onTap, onMenu) {
  el.addEventListener('click', (ev) => {
    if (ev.target.closest('.pill-more')) { ev.preventDefault(); onMenu(); return; }
    onTap();
  });
  el.addEventListener('contextmenu', (ev) => { ev.preventDefault(); onMenu(); });
  el.addEventListener('keydown', (ev) => {
    if (ev.key === 'ContextMenu' || (ev.shiftKey && ev.key === 'F10') || ev.key === 'ArrowDown') { ev.preventDefault(); onMenu(); }
  });
}
/** The arrow that opens a button's menu. */
const moreArrow = () => h('span', { class: 'pill-more', 'aria-hidden': 'true', title: 'Options' }, '▾');

const laneStatus = (key) => agentStatus(laneOf(key), {
  demo: state.demo, boardHealth: state.boardHealth, restarting: state.restarting.has(key),
  staleBefore: Date.now() - freshnessWindow(),
});

/** Update just the reading in an open menu or Settings, preserving edits and focus. */
function updateReading(node) {
  const { health, label, why } = laneStatus(node.dataset.reading);
  node.title = why;
  node.replaceChildren(h('span', { class: `light ${health}`, 'aria-hidden': 'true' }),
    h('span', {}, node.classList.contains('explain') ? `${label} · ${why}` : label));
}
function reading(key, explain = false) {
  const node = h('span', { class: `lane-reading muted${explain ? ' explain' : ''}`, 'data-reading': key });
  updateReading(node);
  return node;
}

function renderAgentPills() {
  const lanes = state.data.lanes || {};
  const controllers = Object.fromEntries(Object.keys(lanes).map((k) => [k, laneControllers(k)]));
  // Only rebuild when something visible changed, so a press in progress is never cut off by a refresh.
  const key = JSON.stringify([state.harness, state.boardHealth, [...state.hidden], controllers, Object.entries(lanes).map(([k, l]) => [k, l.name, agentIconKey(k, l), l.tag, l.accent, laneStatus(k), l.usage?.windows])]);
  const details = sheet.open && sheetBody.querySelector('[data-lane-details]');
  if (details && (key !== state.pillsKey || details.dataset.snapshot !== String(state.data.generatedAt))) {
    details.replaceWith(laneInfo(details.dataset.laneDetails));
  }
  if (key === state.pillsKey) { updateRunningIndicators(); return; }
  state.pillsKey = key;
  if (sheet.open) {
    sheetBody.querySelectorAll('[data-reading]').forEach(updateReading);
    sheetBody.querySelectorAll('[data-controllers]').forEach((node) => node.replaceWith(controllerLine(node.dataset.controllers)));
  }
  const hiddenNote = state.hidden.size ? ' Some agents are hidden on this device; open its options (the arrow) to show them.' : '';
  const all = h('button', { type: 'button', class: 'agent-pill', 'aria-pressed': String(state.harness === 'all'), 'aria-label': `All agents. Use the arrow to choose which agents this board shows.${hiddenNote}` }, 'All', moreArrow());
  menuButton(all, () => setHarness('all'), openAllMenu);
  const pills = Object.entries(lanes).filter(([k]) => !isHidden(k)).map(([k, lane]) => {
    const on = state.harness === k;
    // The light: can the board act on this agent right now (lib/health.js)? Hover or hold says why.
    const { health, label: word, why } = laneStatus(k);
    const used = usageText(lane.usage);
    const summary = controllerSummary(controllers[k]);
    const title = [`${lane.name} · ${word}`, summary, why, used].filter(Boolean).join('\n');
    const label = `${title} Tap to ${on ? 'show all agents' : `show only ${lane.name}`}. Use the arrow for options.`;
    const b = h('button', { type: 'button', class: `agent-pill${health === 'down' ? ' off' : ''}`, 'data-agent': k, 'data-kind': lane.kind, 'data-accent': lane.accent || null, 'aria-pressed': String(on), 'aria-label': label, title },
      sessionIcon(k, 'pill-icon', controllers[k][0]), h('span', { class: `light ${health}`, 'aria-hidden': 'true' }), h('span', { class: 'pill-name' }, nameBesideTag(k)), acctBadge(k), moreArrow());
    usageRing(b, lane.usage);
    menuButton(b, () => setHarness(on ? 'all' : k), () => openAgentMenu(k));
    return b;
  });
  ringSizer.disconnect(); // the old buttons go; the new ones with a usage ring are watched for their size
  $('agentPills').replaceChildren(all, ...pills);
  for (const b of pills) if (b.classList.contains('has-usage')) ringSizer.observe(b);
  updateRunningIndicators();
}

function laneRunning(key, counts = activity(state.data.cards).counts) {
  return runningIndicator(counts.get(key) || 0, {
    health: laneStatus(key).health, boardHealth: state.boardHealth, demo: state.demo, dots: demoDots,
  });
}

function updateRunDots(button, reading) {
  const value = reading ? String(reading.count) : '';
  if (button.dataset.running === value) return;
  button.dataset.running = value;
  button.dataset.working = reading?.count ? 'yes' : '';
  button.classList.toggle('glow', reading?.kind === 'glow');
  button.querySelector('.run-dots')?.remove();
  if (!button.dataset.baseTitle) {
    button.dataset.baseTitle = button.title;
    button.dataset.baseLabel = button.getAttribute('aria-label');
  }
  const description = reading?.count ? `${reading.label}. ` : '';
  button.title = description + button.dataset.baseTitle;
  button.setAttribute('aria-label', description + button.dataset.baseLabel);
  if (!reading?.count || reading.kind === 'glow') return;
  const dots = reading.kind === 'number' ? h('span', { class: 'run-number' }, reading.count)
    : Array.from({ length: reading.count }, () => h('span', { class: 'run-dot' }));
  button.append(h('span', { class: 'run-dots', 'aria-hidden': 'true' }, dots));
}

/** Update the existing buttons in place so a refresh cannot interrupt a press. */
function updateRunningIndicators() {
  const { counts } = activity(state.data.cards);
  for (const b of $('agentPills').querySelectorAll('[data-agent]')) {
    updateRunDots(b, laneRunning(b.dataset.agent, counts));
  }
  const menu = sheetBody.querySelector('[data-running-lane]');
  if (menu) {
    const running = laneRunning(menu.dataset.runningLane, counts);
    menu.hidden = !running;
    menu.textContent = running?.label || '';
  }
}

// ---------- cards ----------
function statusPill(c) {
  if (c.deferred) return h('span', { class: 'pill deferred', title: `Deferred ${ago(c.closedAt)}` }, 'Deferred');
  if (c.paused) return h('span', { class: 'pill deferred', title: `Paused at your request ${ago(c.lastActivity)}` }, 'Paused');
  if (c.needsApproval) return h('span', { class: 'pill approval' }, `Approval ${short(c.waitingSince || c.lastActivity)}`);
  if (c.status === 'blocked') return h('span', { class: 'pill blocked' }, `Blocked ${short(c.waitingSince)}`);
  if (c.status === 'review') return h('span', { class: 'pill review' }, `Review ${short(c.waitingSince)}`);
  // A status report with nothing for you to do: shown in its project, not in Needs you.
  if (c.status === 'update') return h('span', { class: 'pill update' }, `Update ${short(c.waitingSince)}`);
  return h('span', { class: `pill ${c.status}`, title: ago(c.lastActivity) }, STATUS_LABEL[c.status]);
}

/**
 * A piece of card text that is cut short on the board. Tapping it opens the whole card over the board (openCard), where
 * it shows in full; the card on the board never grows. `key` is "<card id>:<part>"; `onChange(true, el)` swaps in the
 * long text where there is one.
 */
function keepOpen(el, key, onChange = () => {}) {
  el.dataset.expandable = '';
  el.showAll = () => { el.classList.add('open'); onChange(true, el); };
  el.addEventListener('click', (ev) => {
    if (el.closest('.card.full')) return;
    ev.stopPropagation();
    openCardById(key.slice(0, key.lastIndexOf(':')));
  });
  return el;
}

/** One card over the board, everything in full, with its usual buttons. Closes with ✕ / Esc / a tap outside. */
function openCard(c) {
  const el = cardEl(c);
  el.classList.add('full');
  for (const part of el.querySelectorAll('[data-expandable]')) part.showAll?.();
  openSheet(`${state.demo ? 'Demo · ' : ''}${HARNESS[c.harness]}${c.project ? ` · ${c.project}` : ''}`, el);
  sheet.classList.add('card-sheet');
  // Open at the end: the question and the buttons, with the latest of the chat just above them.
  sheetBody.scrollTop = sheetBody.scrollHeight;
}
function openCardById(id) {
  const c = (state.data?.cards || []).find((x) => x.id === id);
  if (c) openCard(c);
}

/** Card text is clamped; tapping it shows the rest. */
function clampable(el, key) {
  el.setAttribute('title', 'Tap to show more');
  return keepOpen(el, key);
}

/** The end of the agent's last message (where its question is); tap to see more of it. */
function replyBlock(c) {
  const end = c.replyEnd || c.lastReply;
  if (!end) return null;
  const expandable = (cls, text) => keepOpen(h('p', { class: cls, title: 'Tap to show more' }, text), `${c.id}:reply`,
    (open, el) => { el.textContent = open ? plain(c.lastReply) || text : text; });
  // The turns before the last reply, dimmed, so a big card shows how the chat got here (only cards that need you
  // carry them). The card opens scrolled to its end, so the newest words are always in view.
  const earlier = (c.earlier || []).map((t) => h('p', { class: `turn ${t.role}` }, t.role === 'you' ? `You: ${plain(t.text)}` : plain(t.text)));
  // What the agent is asking, found near the end of its reply, comes last in bold; its closing line (a file it
  // attached, "Next step: …") follows in grey. Option questions show their own text in the question block instead.
  if (c.ask && !c.question) {
    // The closing line is shown only when it is a different paragraph from the question (e.g. an attached file).
    const askEnd = c.ask.slice(-40);
    const tail = !end.includes(askEnd) && !c.ask.includes(end.replace(/^…/, '')) ? h('p', { class: 'msg after' }, plain(end)) : null;
    // Above the question: the rest of the reply before it, or (when the question can't be found in the reply)
    // the paragraph a short question points back to.
    const lead = beforeAsk(c.lastReply, c.ask) || c.askContext;
    const context = lead ? clampable(h('p', { class: 'msg ask-context' }, plain(lead)), `${c.id}:context`) : null;
    return h('div', { class: 'card-text' }, earlier, context, expandable('msg reply asks', plain(c.ask)), tail);
  }
  return h('div', { class: 'card-text' }, earlier, earlier.length ? null : youLine(c, end),
    expandable('msg reply', plain(upToEnd(c.lastReply, end))));
}

/** The agent's reply before its question (the question itself is shown in bold under it); '' when not found. */
function beforeAsk(full, ask) {
  const head = ask.replace(/^…/, '').trim().slice(0, 40);
  const at = (full || '').lastIndexOf(head);
  return at > 0 ? full.slice(0, at).trim() : '';
}

/**
 * The agent's message up to the paragraph the card is about (`end`), so a big card shows what led up to it.
 * Anything after it (a trailing code block, a sign-off, a "Review: file" line) stays for the tap.
 */
function upToEnd(full, end) {
  const core = end.replace(/^…/, '').trim().slice(-60);
  const at = (full || '').lastIndexOf(core);
  return at === -1 ? end : full.slice(0, at + core.length);
}

/** Card text fills the card and shows its END (where the agent's point is); the top fades when there is more above. */
function showTextEnds(root) {
  // Compact rows that wait on you show the end of the agent's words; the top fades when some of it is cut.
  for (const el of root.querySelectorAll('.row-line.ends')) el.classList.toggle('clipped', el.firstElementChild.offsetHeight > el.clientHeight + 1);
  for (const el of root.querySelectorAll('.card-text')) {
    el.scrollTop = el.scrollHeight;
    el.classList.toggle('clipped', el.scrollTop > 0);
    // Tapping the text opens the whole card over the board (openCard); so do Enter and Space when it has focus.
    const full = !!el.closest('.card.full');
    const open = () => openCardById(el.closest('article.card')?.dataset.id);
    el.onclick = full ? null : open;
    el.onkeydown = full ? null : (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); open(); } };
    if (full) { el.removeAttribute('tabindex'); el.removeAttribute('role'); } else {
      el.tabIndex = 0;
      el.setAttribute('role', 'button');
      el.setAttribute('aria-label', `Open “${el.closest('article.card')?.querySelector('.title-text')?.textContent || 'this chat'}” in full`);
    }
  }
}
window.addEventListener('resize', () => showTextEnds($('board')));

/** A short reply ("Cat selected.") only makes sense next to what you sent: show your last message on one grey line. */
function youLine(c, end) {
  if (c.question || end.length > 80 || !(c.lastPrompt || '').trim()) return null;
  return h('p', { class: 'msg you' }, `You: ${plain(c.lastPrompt).replace(/\s+/g, ' ').trim()}`);
}

/**
 * An approval waiting on you: what it asks, in bold, and what it would do (the command or file) in a box that wraps.
 * Falls back to the raw menu text when the question can't be picked out.
 */
function approvalBlock(c) {
  if (c.request?.ask) {
    const detail = c.request.detail ? h('pre', { class: 'request-detail', title: 'Tap to show all' }, c.request.detail) : null;
    if (detail) keepOpen(detail, `${c.id}:request`);
    const long = (c.request.detail || '').split('\n').length > 8;
    return [h('p', { class: 'msg asks' }, c.request.ask), detail,
      long ? h('p', { class: 'note' }, 'Long: tap the box to see all of it. The full screen is shown before you approve.') : null];
  }
  // A screen that can't be summarised: its last lines (the question and the options sit at the bottom), all of it
  // when the card is opened.
  const lines = String(c.pendingPrompt || '').split('\n').filter((l) => !/^… \(earlier lines cut/.test(l));
  let from = lines.findLastIndex((l) => /\?\s*$/.test(l));
  if (from === -1) from = Math.max(0, lines.length - 4);
  const tail = `${from > 0 ? '…\n' : ''}${lines.slice(from).join('\n')}`;
  const label = isMenu(c) ? 'On screen: ' : 'Asks to: ';
  const text = h('span', {}, tail);
  return keepOpen(h('p', { class: 'msg menu', title: 'Tap to show more' }, h('b', {}, label), text), `${c.id}:prompt`,
    (open) => { text.textContent = open ? c.pendingPrompt : tail; });
}

/**
 * A permission menu's other ways to say yes ("Yes, and don't ask again for …", "Yes, and switch to auto mode"), as
 * quiet buttons under the request. Approve stays the plain Yes; each of these goes through the same confirm step.
 */
function approveChoices(c) {
  if (!c.approveOptions?.length || c.question || c.closedAt || !cardActions(c).includes('approve')) return null;
  return h('div', { class: 'question approve-options', role: 'group', 'aria-label': 'Other ways to approve' },
    c.approveOptions.map((o) => h('button', { type: 'button', class: 'opt', title: `Approve with: ${o.label}`, onclick: () => openConfirmApprove(c, o) },
      h('span', { class: 'opt-label' }, plain(o.label)))));
}

const plain = (t) => String(t || '').replace(/\*\*|__|`/g, '');

/** A multiple-choice question as option buttons. Every tap goes through a confirm sheet; nothing is sent on the tap. */
function questionBlock(c) {
  const q = c.question;
  if (!q) return null;
  if (q.unsupported) {
    return h('div', { class: 'question' },
      q.text ? h('p', { class: 'q-text' }, plain(q.text)) : null,
      h('p', { class: 'note' }, `This menu can't be answered from the board (${q.unsupported}). Answer it in the terminal.`),
      h('button', { type: 'button', class: 'ghost', onclick: () => openSheet(`Screen · ${c.title}`, fullScreen(c)) }, 'Show screen'));
  }
  const blocked = !c.canReply;
  const why = blocked ? c.replyBlockedReason : '';
  const showText = q.text && !(c.replyEnd || '').includes(q.text);
  const items = q.options.map((label, i) => ({ label, i })).filter(({ i }) => i !== q.freeText);
  const keyOf = (i, n) => (q.kind === 'reply' && q.keys[i] ? q.keys[i] : String(n + 1));
  const head = showText ? h('p', { class: 'q-text' }, plain(q.text)) : null;
  if (q.multi) {
    // Ticks live in state (per card and question), so the board's refresh every few seconds never clears them.
    state.ticks ||= new Map();
    const tkey = `${c.id}|${q.expect}`;
    const ticked = state.ticks.get(tkey) || new Set();
    const boxes = items.map(({ label, i }) => h('label', { class: 'opt multi' },
      h('input', { type: 'checkbox', value: String(i), disabled: blocked, checked: ticked.has(i),
        onchange: (ev) => {
          const set = state.ticks.get(tkey) || new Set();
          if (ev.target.checked) set.add(i); else set.delete(i);
          state.ticks.set(tkey, set);
        } }),
      h('span', { class: 'opt-label' }, plain(label))));
    const send = h('button', { type: 'button', class: 'opt-send', disabled: blocked, title: why || 'Send the ticked choices',
      onclick: () => {
        const picks = boxes.map((b) => b.querySelector('input')).filter((x) => x.checked).map((x) => Number(x.value));
        if (!picks.length) { toast('Tick at least one choice'); return; }
        openChoose(c, picks);
      } }, 'Send choices');
    return h('div', { class: 'question', role: 'group', 'aria-label': plain(q.text) || 'Question' }, head, ...boxes, send);
  }
  return h('div', { class: 'question', role: 'group', 'aria-label': plain(q.text) || 'Question' },
    head,
    ...items.map(({ label, i }, n) => h('button', { type: 'button', class: 'opt', disabled: blocked, title: why || `Answer: ${plain(label)}`, onclick: () => openChoose(c, i) },
      h('span', { class: 'opt-n', 'aria-hidden': 'true' }, `${keyOf(i, n)}`), h('span', { class: 'opt-label' }, plain(label)))),
    q.kind === 'reply' ? h('button', { type: 'button', class: 'opt other', disabled: blocked, onclick: () => openCompose(c, 'reply') }, 'Something else…') : null,
    q.kind === 'menu' && q.freeText !== -1
      ? h('button', { type: 'button', class: 'opt other', disabled: blocked, onclick: () => openTypeAnswer(c) },
        /^Tell /i.test(q.options[q.freeText]) ? `${q.options[q.freeText]}…` : 'Type my own answer…')
      : null);
}

/** Your own words into a terminal menu's free-text row ("Type something", "Tell Claude what to change"). */
function openTypeAnswer(c) {
  const q = c.question;
  const ta = h('textarea', { rows: '4', maxlength: '2000', 'aria-label': 'Your answer', placeholder: 'Your answer…' });
  const suggest = c.canReply ? suggestControl(ta, { label: 'Suggest an answer', body: () => ({ id: c.id, purpose: 'answer' }) }) : null;
  const next = h('button', { type: 'button', class: 'primary' }, 'Next');
  next.addEventListener('click', () => {
    const text = ta.value.trim();
    if (!text) { toast('Type your answer first'); return; }
    openSheet(`Answer · ${c.title}`,
      confirmStep({
        intro: `This types your answer into ${HARNESS[c.harness]}'s question in “${c.title}” and submits it. The agent will act on it.`,
        preview: `Question: ${(q.text || '').split('\n').pop()}\n\nYour answer: ${text}`,
        label: 'Send answer',
        card: c,
        back: () => openTypeAnswer(c),
        act: async () => {
          await post('/api/choose', { id: c.id, pick: q.freeText, text, expect: q.expect, seen: c.seen, confirm: true });
          sheet.close();
          toast(`Answered in ${HARNESS[c.harness]}`);
          setTimeout(load, 1500);
        },
      }),
      fullScreen(c));
  });
  openSheet(`Your answer · ${c.title}`, h('p', { class: 'q-text' }, plain(q.text)), ta, suggest,
    h('div', { class: 'row' }, h('button', { type: 'button', onclick: () => sheet.close() }, 'Cancel'), next));
  setTimeout(() => ta.focus(), 50);
}

/** Answer a question: its choices when the agent gave some, otherwise a reply box. Nothing is sent from here. */
function openAnswer(c) {
  if (c.question && !c.question.unsupported) {
    const showsOwnText = c.question.text && !(c.replyEnd || '').includes(c.question.text);
    openSheet(`Answer · ${c.title}`, showsOwnText ? null : h('p', { class: 'q-text' }, plain(c.question.text || c.ask || '')), questionBlock(c));
    return;
  }
  if (c.decisions?.length >= 2 && c.canReply) { openDecisions(c, []); return; }
  openCompose(c, 'reply');
}

/**
 * A list of decisions ("1. Commit? 2. Delete the folder?"), one at a time: Yes, No, Skip or a typed answer, with Back.
 * After the last one, every answer goes as ONE reply, through the usual confirm step. Nothing is sent before that.
 */
function openDecisions(c, answers, at = 0) {
  const list = c.decisions;
  const d = list[at];
  const choose = (answer) => {
    const next = [...answers];
    next[at] = answer;
    if (at + 1 < list.length) openDecisions(c, next, at + 1);
    else reviewDecisions(c, next);
  };
  const ta = h('textarea', { rows: '3', maxlength: '2000', 'aria-label': `Your answer to ${d.label}`, placeholder: 'Or type your answer…' });
  ta.value = answers[at] && !['Yes', 'No'].includes(answers[at]) ? answers[at] : '';
  const suggest = c.canReply ? suggestControl(ta, { label: 'Suggest an answer', body: () => ({ id: c.id, purpose: 'answer' }) }) : null;
  const err = h('p', { class: 'error', role: 'alert' });
  const pick = (label) => h('button', { type: 'button', class: `opt${answers[at] === label ? ' picked' : ''}`, onclick: () => choose(label) },
    h('span', { class: 'opt-label' }, label));
  openSheet(`Answer · ${c.title}`,
    h('p', { class: 'step-count' }, `Decision ${at + 1} of ${list.length}`),
    h('p', { class: 'decision-text' }, plain(`${d.n}. ${d.text}`)),
    h('div', { class: 'question' }, pick('Yes'), pick('No')),
    ta,
    suggest,
    err,
    h('div', { class: 'row' },
      at > 0 ? h('button', { type: 'button', onclick: () => openDecisions(c, answers, at - 1) }, 'Back') : h('button', { type: 'button', onclick: () => sheet.close() }, 'Cancel'),
      h('button', { type: 'button', onclick: () => choose('') }, 'Skip'),
      h('button', { type: 'button', class: 'primary', onclick: () => {
        const text = ta.value.trim();
        if (!text) { err.textContent = 'Pick Yes or No, type an answer, or Skip.'; return; }
        choose(text);
      } }, 'Next')));
}

/** All the decisions answered: one reply, shown in full before it is sent. */
function reviewDecisions(c, answers) {
  const lines = c.decisions.map((d, k) => (answers[k] ? `${d.n}. ${d.label}: ${answers[k]}` : null)).filter(Boolean);
  if (!lines.length) { toast('Every decision was skipped, so there is nothing to send'); openDecisions(c, answers, c.decisions.length - 1); return; }
  const text = lines.join('\n');
  openSheet(`Answer · ${c.title}`, confirmBlock(c, 'reply', text, text, () => openDecisions(c, answers, c.decisions.length - 1)));
}

/** Confirm sheet for an answer: shows exactly what will be pressed or sent. */
function openChoose(c, pick) {
  const q = c.question;
  const picks = Array.isArray(pick) ? pick : [pick];
  const labels = picks.map((i) => q.options[i]);
  // Always name what is being answered: the approval request, the question, or the menu.
  const asked = q.kind === 'approval' ? (c.pendingPrompt || q.text) : q.text;
  const action = q.kind === 'reply' ? `Send: ${q.keys[pick]}) ${q.options[pick]}`
    : q.kind === 'menu' && q.multi ? `Tick: ${labels.join(', ')}, then Submit (you'll confirm the review screen next)`
      : q.kind === 'menu' ? `Press “${labels[0]}” on the menu` : `Answer: ${labels.join(', ')}`;
  const preview = asked ? `${q.kind === 'approval' ? 'Request' : 'Question'}: ${asked}\n\n${action}` : action;
  openSheet(`Answer · ${c.title}`,
    confirmStep({
      intro: `This answers ${HARNESS[c.harness]}'s question in “${c.title}”. The agent will act on it.`,
      preview,
      label: 'Send answer',
      card: c,
      act: async () => {
        await post('/api/choose', { id: c.id, pick, expect: q.expect, seen: c.seen, confirm: true });
        state.ticks?.delete(`${c.id}|${q.expect}`);
        sheet.close();
        toast(`Answered in ${HARNESS[c.harness]}`);
        setTimeout(load, 1500);
      },
    }),
    q.kind === 'menu' ? fullScreen(c) : null);
}

function linksRow(c) {
  if (!c.links?.length) return null;
  return h('div', { class: 'links' }, c.links.map((link) => {
    const shot = c.previews?.[link];
    return h('button', { type: 'button', class: 'link', onclick: () => openPreview(c, link), title: `Preview ${link}` },
      shot ? h('img', { class: 'thumb', src: `/api/preview-img?k=${shot.key}&t=${shot.takenAt}`, alt: '', loading: 'lazy', width: '48', height: '34' }) : h('span', { class: 'link-icon', 'aria-hidden': 'true' }, '↗'),
      h('span', { class: 'link-text' }, link.replace(/^https?:\/\//, '').replace(/^\/Users\/[^/]+/, '~')),
      h('span', { class: 'link-action' }, shot ? 'View' : 'Preview'));
  }));
}

function handoffLine(c) {
  if (!c.handoff) return null;
  if (c.handoff.role === 'from') return h('p', { class: 'handoff' }, `Handed off to ${HARNESS[c.handoff.to.harness]} · ${when(c.handoff.at)}`);
  return h('p', { class: 'handoff to' }, `From ${HARNESS[c.handoff.from.harness]} · ${when(c.handoff.at)}`);
}

/** "3:12 PM", with the day when it isn't today ("Fri 9:02 AM"). */
function clockTime(t) {
  const d = new Date(t);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`;
}

/** A usage limit, and the Continue planned for it: paused until when, or what happened at the planned time. */
function limitLine(c) {
  const s = c.scheduled;
  if (s?.state === 'waiting') return h('p', { class: 'limit-line planned' }, `Continues at ${clockTime(s.at)}${s.why ? `, ${s.why}` : ''}`);
  if (s?.state === 'sent') return h('p', { class: 'limit-line' }, `Continued at ${clockTime(s.doneAt)} ✓`);
  if (s && (s.state === 'skipped' || s.state === 'failed')) return h('p', { class: 'limit-line problem' }, `Didn't continue at ${clockTime(s.doneAt)}: ${s.reason}`);
  if (!c.limit) return null;
  const reset = c.limit.resetsAt ? (c.limit.resetsAt > Date.now() ? `resets ${clockTime(c.limit.resetsAt)}` : `reset at ${clockTime(c.limit.resetsAt)}`) : 'no reset time given';
  return h('p', { class: 'limit-line' }, `Paused · ${c.limit.label} · ${reset}`);
}

/** One tap: the board will send Continue at the reset (the server does it, so the page can be closed). */
async function planContinue(c, btn) {
  btn.disabled = true;
  try {
    await post('/api/schedule', { id: c.id, confirm: true });
    load();
  } catch (e) {
    btn.disabled = false;
    toast(e.message);
  }
}

async function cancelPlan(c, btn) {
  btn.disabled = true;
  try {
    await post('/api/schedule/cancel', { id: c.id });
    load();
  } catch (e) {
    btn.disabled = false;
    toast(e.message);
  }
}

/** A task another agent does for this chat: who is on it, or who it is for, and whether the result went back. */
function delegationLine(c) {
  const d = c.delegation;
  if (!d) return null;
  const done = d.state === 'done' ? ` · result sent ${when(d.sentAt)}` : '';
  if (d.role === 'from') return h('p', { class: 'handoff' }, d.state === 'done' ? `${HARNESS[d.to.harness]} did a task for this${done}` : `${HARNESS[d.to.harness]} is on it · ${when(d.at)}`);
  return h('p', { class: 'handoff to' }, `Task from ${HARNESS[d.from.harness]} · ${d.from.title}${done}`);
}

/** The same session and account line in Cards, Compact, Columns and an opened chat. */
function sessionLine(c) {
  const lane = laneOf(c.harness);
  const where = c.readOnly || (c.project && c.project !== 'No project' ? c.project : folderName(c.cwd) || c.project);
  const label = sessionLabel(c, lane);
  const owner = cardController(c);
  return h('span', { class: 'session-line' },
    state.demo ? h('span', { class: 'sample-tag', title: 'Fictional chat on the demo board' }, 'Sample') : null,
    h('span', { class: 'session-source', title: label }, label), acctBadge(c.harness),
    owner ? h('span', { class: 'controller-name' }, owner.caption) : null,
    where ? h('span', { class: 'where', title: c.cwd || where }, where) : null);
}

function cardLabel(c) {
  const lane = laneOf(c.harness);
  return [state.demo && 'Sample chat', c.title, sessionLabel(c, lane), lane.kind === 'claude' && (lane.tag || lane.name), cardController(c)?.caption, c.project,
    c.needsApproval ? 'needs approval' : STATUS_LABEL[c.status]].filter(Boolean).join(', ');
}

function cardEl(c) {
  return h('article', { class: `card ${c.needsApproval ? 'approval' : c.status}${c.status === 'working' && !c.closedAt ? ' glow' : ''}`, 'data-id': c.id, 'data-agent': c.harness, 'data-kind': kindOf(c.harness), 'data-accent': laneOf(c.harness).accent || null, 'aria-label': cardLabel(c) },
    h('header', { class: 'card-head' },
      sessionIcon(c.harness, 'agent-icon', cardController(c)),
      h('div', { class: 'head-text' },
        h('h3', { class: 'title', title: c.title }, h('span', { class: 'title-text' }, c.title))),
      statusPill(c),
      c.deferred ? null : c.closedAt
        ? h('button', { type: 'button', class: 'x', 'aria-label': `Reopen ${c.title} on the board`, title: 'Reopen on the board', onclick: () => reopen(c) }, '↺')
        : h('button', { type: 'button', class: 'x', 'aria-label': `Close or end ${c.title}`, title: 'Close or end this chat', onclick: () => openClose(c) }, '×')),
    sessionLine(c),
    c.status === 'working' && !c.closedAt ? workingLine(c) : null,
    replyBlock(c),
    // What it asks you to approve comes last, in a callout right above the buttons: the chat leads up to it.
    c.pendingPrompt && !c.question ? h('div', { class: 'ask-callout' },
      state.demo ? h('p', { class: 'sample-notice' }, 'Sample approval. No command will run.') : null, approvalBlock(c)) : null,
    approveChoices(c),
    c.question?.kind === 'approval' ? h('div', { class: 'ask-callout' }, clampable(h('p', { class: 'msg menu' }, h('b', {}, 'Asks to: '), c.pendingPrompt), `${c.id}:prompt`)) : null,
    questionBlock(c),
    linksRow(c),
    handoffLine(c),
    delegationLine(c),
    limitLine(c),
    c.note ? h('p', { class: 'note' }, c.note) : null,
    // Read-only session that is waiting on you: say why there is no Answer here.
    !c.canReply && ['blocked', 'review'].includes(c.status) && c.replyBlockedReason ? h('p', { class: 'note' }, c.replyBlockedReason) : null,
    // A deferred card (in Closed) is picked back up with Resume; everything else gets its usual buttons.
    actionsRow(c, c.deferred ? ['resume', 'details'] : cardActions(c)),
  );
}

// The buttons that lead a card when they come first (filled in their colour); the rest stay quiet.
const PRIMARY_ACTIONS = new Set(['approve', 'answer', 'review', 'continue', 'continue-at', 'result', 'resume']);
// Kept behind "⋯": rarely the next step, and phones need the room for bigger buttons.
const OVERFLOW_ACTIONS = new Set(['defer', 'details']);

/**
 * A card's buttons: its main action first (filled), the others quiet, Defer and Details in the "⋯" menu. The menu
 * also ends the chat when the board can (the same confirm step the × button leads to).
 */
function actionsRow(c, keys) {
  const shown = keys.filter((k) => !OVERFLOW_ACTIONS.has(k));
  const more = keys.filter((k) => OVERFLOW_ACTIONS.has(k));
  if (c.promotion || isReleaseExample(c)) more.push('promote');
  if (more.length && c.canEnd && !c.closedAt) more.push('end');
  const buttons = shown.map((k, i) => {
    const b = actionButton(c, k);
    if (i === 0 && PRIMARY_ACTIONS.has(k)) b.classList.add('primary-action');
    return b;
  });
  if (more.length) buttons.push(moreButton(c, more));
  return h('div', { class: 'actions' }, buttons);
}

/** The "⋯" button: opens a small menu of the card's other actions. */
function moreButton(c, keys) {
  const btn = h('button', { type: 'button', class: 'more-btn', 'aria-haspopup': 'menu', 'aria-expanded': 'false',
    'aria-label': `More actions for ${c.title}`, title: 'More actions' }, '⋯');
  btn.addEventListener('click', (ev) => { ev.stopPropagation(); toggleMoreMenu(btn, c, keys); });
  return btn;
}

// The one open "⋯" menu. While it is open the board doesn't redraw (that would close it under you); a redraw that
// comes in meanwhile happens when it closes.
let openMenu = null;
function toggleMoreMenu(btn, c, keys) {
  if (openMenu?.btn === btn) { closeMoreMenu(true); return; }
  closeMoreMenu(false);
  const items = keys.map((k) => {
    const item = actionButton(c, k);
    item.setAttribute('role', 'menuitem');
    item.addEventListener('click', () => closeMoreMenu(false));
    return item;
  });
  const menu = h('div', { class: 'more-menu', role: 'menu', 'aria-label': `More actions for ${c.title}` }, items);
  btn.after(menu);
  btn.setAttribute('aria-expanded', 'true');
  openMenu = { menu, btn };
  items[0]?.focus();
}
function closeMoreMenu(focusButton) {
  if (!openMenu) return;
  const { menu, btn } = openMenu;
  openMenu = null;
  menu.remove();
  btn.setAttribute('aria-expanded', 'false');
  if (focusButton) btn.focus();
  if (redrawWaiting) { redrawWaiting = false; render(); }
}
document.addEventListener('click', (ev) => {
  if (openMenu && !openMenu.menu.contains(ev.target) && ev.target !== openMenu.btn) closeMoreMenu(false);
});
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && openMenu) { ev.preventDefault(); ev.stopPropagation(); closeMoreMenu(true); }
}, true);

/** A running card's body: how long it has been at it, and what you last asked. */
function workingLine(c) {
  const asked = plain(c.lastPrompt).replace(/\s+/g, ' ').trim();
  return h('p', { class: 'working-line' }, h('span', { class: 'working-dot', 'aria-hidden': 'true' }),
    h('span', {}, `Working${c.lastActivity ? ` · ${fmtDur(Date.now() - c.lastActivity)}` : ''}`),
    asked && !c.lastReply ? h('span', { class: 'working-ask' }, ` · ${asked}`) : null);
}

/** One card button (which ones a card gets: `cardActions`). */
function actionButton(c, key) {
  const pending = !!c.pendingPrompt;
  switch (key) {
    case 'promote': return h('button', { type: 'button', title: 'Review the private release and its checks', onclick: () => openPrivatePromotion(c) },
      releaseActive(lastRelease()) ? 'Release progress' : 'Approve & Promote');
    case 'answer': return h('button', { type: 'button', class: 'answer', title: 'Answer the question', onclick: () => openAnswer(c) }, 'Answer');
    case 'approve': return h('button', { type: 'button', class: 'approve', title: 'Tell the agent to go ahead', onclick: () => openConfirmApprove(c) }, 'Approve');
    case 'continue': return continueButton(c);
    case 'continue-at': return h('button', { type: 'button', class: 'continue-btn', title: `Send Continue two minutes after the ${c.limit.label} resets (you can cancel until then)`,
      onclick: (ev) => planContinue(c, ev.currentTarget) }, `Continue at ${clockTime(c.limit.continueAt)}`);
    case 'unschedule': return h('button', { type: 'button', title: 'Do not send the planned Continue', onclick: (ev) => cancelPlan(c, ev.currentTarget) }, 'Cancel');
    case 'review': return h('button', { type: 'button', class: 'review-btn', title: 'Look at what the agent made, then say if it is good', onclick: () => openReview(c) }, 'Review');
    case 'changes': return h('button', { type: 'button', title: 'Ask for changes', onclick: () => openCompose(c, 'changes') }, 'Changes');
    case 'reply': return h('button', { type: 'button', disabled: pending, title: pending ? 'Answer the approval first' : 'Reply (mic and / commands available)', onclick: () => openCompose(c, 'reply') }, 'Reply');
    case 'ask': return h('button', { type: 'button', class: 'ask', title: 'Ask any agent about this, without acting', onclick: () => openAsk(c) }, 'Ask');
    case 'defer': return h('button', { type: 'button', class: 'defer', title: 'Not now: tell the agent to hold off and move this card to Closed', onclick: () => openDefer(c) }, 'Defer');
    case 'result': return h('button', { type: 'button', class: 'approve', title: `Send what ${HARNESS[c.harness]} did back to the chat that asked`, onclick: () => openSendResult(c) }, `Send result to ${HARNESS[c.delegation.from.harness]}`);
    case 'end': return h('button', { type: 'button', class: 'end-chat', title: `End this chat in ${HARNESS[c.harness]} (you confirm first)`, onclick: () => openEnd(c) }, 'End chat…');
    case 'resume': return h('button', { type: 'button', class: 'approve', disabled: !c.canReply, title: c.canReply ? 'Tell the agent to pick this back up' : c.replyBlockedReason, onclick: () => openResume(c) }, 'Resume');
    default: return h('button', { type: 'button', onclick: () => openDetails(c) }, 'Details');
  }
}

// Never rebuild the cards under a finger: a redraw between touching and lifting can move the cards,
// and the tap then lands on another card's text (opening it) instead of the button that was pressed. A redraw that
// comes in while the board is being touched waits until 400 ms after the finger lifts (a scroll counts as lifting).
// Only redraws for new data wait (renderSoon); a redraw you asked for (open a project, Show more) happens at once.
let touching = false;
let redrawWaiting = false;
$('board').addEventListener('pointerdown', () => { touching = true; });
const lifted = () => {
  if (!touching) return;
  setTimeout(() => {
    touching = false;
    if (redrawWaiting) { redrawWaiting = false; render(); }
  }, 400);
};
function renderSoon() {
  if (touching || openMenu) { redrawWaiting = true; return; }
  render();
}
document.addEventListener('pointerup', lifted);
document.addEventListener('pointercancel', lifted);

function render() {
  const focus = focusSpot();
  drawBoard();
  showTextEnds($('board'));
  restoreFocus(focus);
}

/** Where keyboard focus is on the board (its card and the button's label), so a redraw can put it back. */
function focusSpot() {
  const el = document.activeElement;
  const card = el?.closest?.('#board article.card');
  if (!card) return null;
  return { id: card.dataset.id, label: el.getAttribute('aria-label') || el.textContent, tag: el.tagName };
}
function restoreFocus(spot) {
  if (!spot || document.activeElement?.closest?.('#board article.card')) return;
  const card = [...$('board').querySelectorAll('article.card')].find((a) => a.dataset.id === spot.id);
  const target = card && [...card.querySelectorAll(spot.tag)].find((el) => (el.getAttribute('aria-label') || el.textContent) === spot.label);
  (target || card)?.focus({ preventScroll: true });
}

function drawBoard() {
  syncSelects();
  const view = applyView();
  if (!state.data) return;
  renderAgentPills();
  drawGlance();
  const all = state.data.cards || [];

  const cards = filtered();
  const board = $('board');
  board.replaceChildren();
  if (!state.data.generatedAt) { board.append(skeletonCards('Reading every agent for the first time…')); return; }
  if (!cards.length) {
    board.append(h('p', { class: 'empty' }, state.status === 'closed' ? 'Nothing is closed.' : state.needs ? 'Nothing needs you right now.' : 'No sessions match these filters.'));
    return;
  }
  if (state.status === 'closed') {
    board.append(h('section', { class: 'group', 'aria-label': 'Closed' },
      h('h2', {}, 'Closed on the board', h('span', { class: 'gcount' }, `${cards.length} · reopen with ↺, or they come back on their own when something new happens`)),
      h('div', { class: 'cards' }, cards.map(listCard))));
    return;
  }
  // Columns (computers): one column per status, in place of the sections below.
  if (view === 'columns') {
    board.append(columnsBoard(cards));
    return;
  }
  // The Needs you button: just that list.
  if (state.needs) {
    board.append(needsSection(newestFirst(cards)));
    return;
  }
  // The main view (layout A): everything that needs you on top, then every project folded to one line.
  if (foldApplies(state)) {
    const { needs, recent, projects } = boardLayout(cards);
    board.append(needs.length ? needsSection(needs) : allClear(recent));
    if (recent.length) board.append(recentSection(recent));
    board.append(h('h2', { class: 'projects-title' }, 'Projects'));
    for (const p of projects) board.append(projectSection(p.name, p.all, p));
    return;
  }
  // Filtered views (a status chip, an agent, a search): every card inside its project, as before.
  // Projects with Blocked first, then Review, then Running, then the most recent activity; "No project" last.
  const groups = new Map();
  for (const c of cards) {
    if (!groups.has(c.project)) groups.set(c.project, []);
    groups.get(c.project).push(c);
  }
  const has = (list, st) => list.some((c) => c.status === st);
  const rank = (name, list) => [name === 'No project' ? 1 : 0, has(list, 'blocked') ? 0 : 1, has(list, 'review') ? 0 : 1,
    has(list, 'working') ? 0 : 1, -Math.max(...list.map((c) => c.lastActivity || 0))];
  const order = [...groups.entries()].sort(([an, al], [bn, bl]) => {
    const a = rank(an, al); const b = rank(bn, bl);
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
    return an.localeCompare(bn);
  });
  for (const [project, inGroup] of order) board.append(projectSection(project, inGroup));
}

/** Cards per screen: the 3 / 4 / 6 switch on a computer; on a phone two per screen, so two screens' worth. */
function perScreen() {
  if (document.documentElement.dataset.view !== 'cards') return 10; // short rows: ten more at a time
  return WIDE.matches ? Number(document.documentElement.dataset.grid || 4) : 4;
}

/**
 * Active: everything else that moved in the last day (running, updates, recently quiet), newest first. It fills one
 * screen; Show more adds another screen's worth (kept across the 5-second refresh, reset on reload).
 */
function recentSection(list) {
  const shown = Math.max(state.recentShown || 0, perScreen());
  const more = list.length - shown;
  // Stalled chats (Update: stopped with a report, nothing asked) can all be pushed on at once.
  const stalled = list.filter((c) => c.status === 'update' && c.canReply);
  return h('section', { class: 'group recent-list', 'aria-label': 'Active' },
    h('h2', { class: 'recent-title' }, 'Active', h('span', { class: 'gcount' }, `${list.length} in the last day`),
      stalled.length > 1 ? h('button', { type: 'button', class: 'continue-all', title: 'Tell every stalled chat to keep going until it needs you', onclick: () => openContinueAll(stalled) }, `Continue all (${stalled.length})`) : null),
    h('div', { class: 'cards' }, list.slice(0, shown).map(listCard)),
    more > 0 ? h('button', { type: 'button', class: 'ghost more', onclick: () => { state.recentShown = shown + perScreen(); render(); } },
      `Show ${Math.min(more, perScreen())} more`) : null);
}

/** Nothing needs you: a calm tile in place of the Needs you section, with what is still going on. */
function allClear(recent) {
  const running = recent.filter((c) => c.status === 'working').length;
  const updates = recent.filter((c) => c.status === 'update').length;
  const rest = [running && `${running} running`, updates && `${updates} with an update`].filter(Boolean).join(' · ');
  return h('section', { class: 'all-clear', 'aria-label': 'Needs you' },
    h('span', { class: 'all-clear-mark', 'aria-hidden': 'true' }, '✓'),
    h('div', {}, h('p', { class: 'all-clear-title' }, 'All clear'),
      h('p', { class: 'all-clear-note' }, rest ? `Nothing needs you. ${rest}.` : 'Nothing needs you right now.')));
}

/** Placeholder cards while the first read of every agent is under way. */
function skeletonCards(label) {
  const one = () => h('div', { class: 'card skeleton', 'aria-hidden': 'true' },
    h('div', { class: 'sk-line sk-title' }), h('div', { class: 'sk-line' }), h('div', { class: 'sk-line sk-short' }), h('div', { class: 'sk-buttons' }));
  return h('div', { class: 'skeleton-board', role: 'status', 'aria-label': label },
    h('p', { class: 'sr-only' }, label), h('div', { class: 'cards' }, one(), one(), one(), one()));
}

// ---------- views: Cards, Compact, Columns ----------
const WIDE = window.matchMedia('(min-width: 760px)');
WIDE.addEventListener('change', () => { if (state.data) render(); });

/** Sets the page to the view in use (CSS and the View buttons follow it) and returns it. */
function applyView() {
  const view = effectiveView(state.view, WIDE.matches);
  document.documentElement.dataset.view = view;
  for (const b of $('viewChips').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.view === view));
  return view;
}

/** A card in a list: the big card in Cards, else a short row (opened in place, back to the full card, when tapped). */
function listCard(c) {
  if (effectiveView(state.view, WIDE.matches) === 'cards') return cardEl(c);
  return state.rowsOpen.has(c.id) ? openRow(c) : compactRow(c, false);
}

function toggleRow(id) {
  if (state.rowsOpen.has(id)) state.rowsOpen.delete(id); else state.rowsOpen.add(id);
  render();
}

/** A compact row opened in place: the full card with its buttons, and a Collapse bar on top. */
function openRow(c) {
  const el = cardEl(c);
  el.classList.add('inline-open');
  el.prepend(h('button', { type: 'button', class: 'ghost collapse-btn', 'aria-label': `Collapse ${c.title}`, onclick: () => toggleRow(c.id) }, '▴ Collapse'));
  return el;
}

/** What the agent last said that matters: its question or approval request, else the end of its reply, on one line. */
function rowSaid(c) {
  // An approval: what would run, then the question (a row that waits on you shows the end, so the question always shows).
  const request = c.request?.ask ? [c.request.detail, c.request.ask].filter(Boolean).join(' · ') : '';
  const text = c.question?.text || request || (c.pendingPrompt && `Asks to: ${c.pendingPrompt}`) || c.ask || c.replyEnd || c.lastReply
    || (c.resumeOnReply && c.note)
    || (c.status === 'working' ? `Working${c.lastActivity ? ` · ${fmtDur(Date.now() - c.lastActivity)}` : ''}` : '');
  return plain(text).replace(/\s+/g, ' ').trim();
}

/**
 * One short row: icon, title, status, what you asked, what the agent answered. The row is one button (tap to open).
 * A card that waits on you shows the END of what the agent said (where its question is) and, under the row, the
 * card's own buttons (Answer, Approve, Reply…), so it can be dealt with without opening it. `inColumn`: shows the
 * folder, opens the full card over the board (a column is too narrow to open it in place), and keeps only Approve.
 */
function compactRow(c, inColumn) {
  const asked = plain(c.lastPrompt).replace(/\s+/g, ' ').trim();
  const said = rowSaid(c);
  const waits = (needsYou(c) || c.needsApproval) && !c.closedAt;
  const approve = inColumn && waits && c.needsApproval && cardActions(c).includes('approve') ? actionButton(c, 'approve') : null;
  approve?.classList.add('row-approve');
  const buttons = waits && !inColumn ? actionsRow(c, cardActions(c)) : null;
  buttons?.classList.add('row-actions');
  const main = h('button', { type: 'button', class: 'row-main', 'aria-expanded': inColumn ? null : 'false',
    'aria-label': `${cardLabel(c)}. ${inColumn ? 'Open' : 'Expand'}`,
    onclick: () => (inColumn ? openCard(c) : toggleRow(c.id)) },
  h('span', { class: 'row-head' }, sessionIcon(c.harness, 'agent-icon', cardController(c)),
    h('span', { class: 'row-title' }, c.title), statusPill(c)),
  sessionLine(c),
  asked ? h('span', { class: 'row-line you' }, `You: ${asked}`) : null,
  said ? h('span', { class: `row-line said${waits ? ' ends' : ''}` }, h('span', {}, said)) : null);
  return h('article', { class: `card compact ${c.needsApproval ? 'approval' : c.status}`, 'data-id': c.id, 'data-agent': c.harness,
    'data-kind': kindOf(c.harness), 'data-accent': laneOf(c.harness).accent || null }, main, approve, buttons);
}

/** Computers: one column per status (Blocked, Review, Update, Running, Idle & done); the page scrolls. */
function columnsBoard(cards) {
  const foldDone = state.settings?.foldDone !== false && state.status !== 'done' && !state.q;
  const byColumn = new Map(COLUMNS.map(([key]) => [key, []]));
  let doneHidden = 0;
  for (const c of newestFirst(cards)) {
    const key = columnOf(c);
    if (key === 'quiet' && c.status === 'done' && foldDone) { doneHidden++; continue; }
    byColumn.get(key).push(c);
  }
  return h('div', { class: 'columns' }, COLUMNS.map(([key, title]) => {
    const list = byColumn.get(key);
    return h('section', { class: `column col-${key}`, 'aria-label': title },
      h('h2', { class: 'column-head' }, title, h('span', { class: 'gcount' }, String(list.length))),
      h('div', { class: 'column-body' },
        list.length ? list.map((c) => compactRow(c, true)) : h('p', { class: 'note' }, 'Nothing here'),
        key === 'quiet' && doneHidden ? h('p', { class: 'note' }, `${doneHidden} done hidden`) : null));
  }));
}

/** Every Blocked / Review card, across projects and agents, in one list: what moved last is on top. */
function needsSection(list) {
  return h('section', { class: 'group needs-list', 'aria-label': 'Needs you' },
    h('h2', { class: 'needs-title' }, 'Needs you', h('span', { class: 'gcount' }, String(list.length))),
    h('div', { class: 'cards' }, list.map(listCard)));
}

const COUNT_WORDS = [['blocked', 'blocked'], ['review', 'review'], ['update', 'update'], ['working', 'running'], ['idle', 'idle'], ['done', 'done']];

/** "2 blocked · 1 review · 9 idle" as coloured spans (zero counts left out). */
function countSpans(list) {
  return COUNT_WORDS.map(([st, word]) => [list.filter((c) => c.status === st).length, word, st])
    .filter(([n]) => n).map(([n, word, st]) => h('span', { class: `count ${st}` }, `${n} ${word}`));
}

/** A project in the main view: folded until you open it; its Blocked / Review cards are in Needs you above. */
function mainProject(project, inGroup, { cards, above }) {
  const open = state.mainOpen.has(project);
  const head = h('button', { type: 'button', class: 'project-head', 'aria-expanded': String(open),
    onclick: () => { if (open) state.mainOpen.delete(project); else state.mainOpen.add(project); render(); } },
  h('span', { class: 'project-name' }, project), h('span', { class: 'project-counts' }, countSpans(inGroup)),
  h('span', { class: 'chev', 'aria-hidden': 'true' }, open ? '▾' : '▸'));
  if (!open) return h('section', { class: 'group folded', 'aria-label': project }, h('h2', {}, head));
  const foldDone = state.settings?.foldDone !== false && !state.openDone.has(project);
  const shown = foldDone ? cards.filter((c) => c.status !== 'done') : cards;
  const doneCount = cards.length - shown.length;
  return h('section', { class: 'group', 'aria-label': project },
    h('h2', {}, head),
    above ? h('p', { class: 'note' }, `${above} waiting on you: in Needs you above.`) : null,
    shown.length ? h('div', { class: 'cards' }, shown.map(listCard)) : null,
    doneCount ? h('button', { type: 'button', class: 'ghost more', onclick: () => { state.openDone.add(project); render(); } }, `Show ${doneCount} done`) : null,
    !foldDone && state.openDone.has(project)
      ? h('button', { type: 'button', class: 'ghost more', onclick: () => { state.openDone.delete(project); render(); } }, 'Hide done') : null,
  );
}

/**
 * One project: a header with its counts (tap to fold away) and its cards in server order (Blocked first).
 * `main` (the main view): { cards, above } — the project starts folded, shows only the cards not already in Needs you,
 * and its header says how many of its cards are up there.
 */
function projectSection(project, inGroup, main = null) {
  if (main) return mainProject(project, inGroup, main);
  const counts = countSpans(inGroup);
  // Settings can start quiet projects (nothing Blocked, Review or Running) folded; your own taps win.
  const quiet = !inGroup.some((c) => ['blocked', 'review', 'working'].includes(c.status));
  const foldedByDefault = !!state.settings?.foldQuietProjects && quiet && !state.opened.has(project);
  const folded = (state.collapsed.has(project) || foldedByDefault) && foldApplies(state);
  const head = h('button', { type: 'button', class: 'project-head', 'aria-expanded': String(!folded),
    onclick: () => {
      if (folded) { state.collapsed.delete(project); state.opened.add(project); } else { state.collapsed.add(project); state.opened.delete(project); }
      render();
    } },
  h('span', { class: 'project-name' }, project), h('span', { class: 'project-counts' }, counts), h('span', { class: 'chev', 'aria-hidden': 'true' }, folded ? '▸' : '▾'));
  if (folded) return h('section', { class: 'group folded', 'aria-label': project }, h('h2', {}, head));
  // Finished sessions fold away unless asked for, so live work stays on screen.
  const foldDone = state.settings?.foldDone !== false && state.status !== 'done' && !state.q && !state.openDone.has(project);
  const shown = foldDone ? inGroup.filter((c) => c.status !== 'done') : inGroup;
  const doneCount = inGroup.length - shown.length;
  return h('section', { class: 'group', 'aria-label': project },
    h('h2', {}, head),
    shown.length ? h('div', { class: 'cards' }, shown.map(listCard)) : null,
    doneCount ? h('button', { type: 'button', class: 'ghost more', onclick: () => { state.openDone.add(project); render(); } }, `Show ${doneCount} done`) : null,
    !foldDone && state.openDone.has(project) && state.status !== 'done'
      ? h('button', { type: 'button', class: 'ghost more', onclick: () => { state.openDone.delete(project); render(); } }, 'Hide done') : null,
  );
}

// ---------- sheets ----------
// Only the board menus get shortcuts. Every chat and confirmation uses the plain sheet.
function openMenuSheet(title, ...content) {
  openSheet(title, ...content);
  $('lockBtn').hidden = state.demo || !(state.token || storedToken());
  $('sheetQuick').hidden = false;
}

function openSheet(title, ...content) {
  sheet.classList.remove('card-sheet'); // a card opened over the board is wide; every other sheet is not
  $('sheetQuick').hidden = true;
  $('sheetTitle').textContent = title;
  sheetBody.replaceChildren(...content.flat().filter(Boolean));
  if (!sheet.open) sheet.showModal();
  focusSheet();
}

/**
 * Where focus lands in a sheet: its first text box, else the sheet itself (so Tab starts at the top). Never a button:
 * a stray Enter must not approve or send anything.
 */
function focusSheet() {
  const field = sheetBody.querySelector('textarea, input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"])');
  if (field && !field.disabled) { field.focus({ preventScroll: true }); return; }
  sheetBody.tabIndex = -1;
  sheetBody.focus({ preventScroll: true });
}

/**
 * A two-step confirm: shows what will happen, runs `act` on the button (default "Send now"). `tone`: 'go' (green:
 * approve, continue, resume), 'danger' (red: end, remove) or nothing (purple). The button says what it does.
 */
function confirmStep({ intro, preview, images = [], label = 'Send now', tone = '', act, back, card = null }) {
  const err = h('p', { class: 'error', role: 'alert' });
  const go = h('button', { type: 'button', class: `primary${tone ? ` ${tone}` : ''}` }, label);
  go.addEventListener('click', async () => {
    go.disabled = true;
    const was = go.textContent;
    go.textContent = 'Working…';
    if (card) hideCardNow(card); // answered: off the board now, back only if the send fails
    try {
      await act();
    } catch (e) {
      if (card) showCardAgain(card);
      err.textContent = e.message;
      go.disabled = false;
      go.textContent = was;
    }
  });
  // What will happen in the amber box; the buttons below it, outside.
  return h('div', { class: 'confirm-step' },
    h('div', { class: 'confirm' },
      h('p', {}, intro),
      preview ? h('div', { class: 'bubble you' }, preview) : null,
      imageThumbs(images)),
    err,
    h('div', { class: 'row' }, back ? h('button', { type: 'button', onclick: back }, 'Back') : h('button', { type: 'button', onclick: () => sheet.close() }, 'Cancel'), go),
  );
}

// ---------- private release ----------
// The demo link only simulates a release in this page. It never sends a promotion request.
const isReleaseExample = (c) => state.demo && demoPromotion && c.harness === 'claude-work' && c.status === 'review' && !c.closedAt;
const samplePlan = { repo: 'example/board-private', commit: '7c90fab1cd34a89e16ce31b905df280c16b774de',
  summary: 'feat: keep drafts available offline', changes: '1 commit · 6 files changed, 84 insertions, 12 deletions',
  phone: true, toStage: true, toMain: true };
const releaseSteps = [
  ['test', 'Run the test suite'], ['privacy', 'Check for private data'], ['push', 'Push the approved feature commit'],
  ['stage', 'Merge feature → stage'], ['main', 'Merge stage → main'], ['install', 'Update the private board'],
  ['restart', 'Restart AgentHub'], ['verify', 'Verify the installed files'],
];
const lastRelease = () => state.demo ? state.exampleRelease : state.data?.privateRelease;
const releaseActive = (r) => ['running', 'restarting'].includes(r?.status);
const releaseTitle = () => state.demo ? 'Demo · Private release' : 'Private release';
const releaseRequest = (body) => post('/api/private-promotion', body);

function sampleProgress() {
  const r = state.exampleRelease;
  const index = Math.floor((Date.now() - r.startedAt) / 850);
  r.step = releaseSteps[index]?.[0] || 'verified';
  if (r.step === 'verified') r.status = 'succeeded';
  return r;
}

function releaseIdentity(plan) {
  return h('div', { class: 'release-id' },
    h('strong', {}, plan.repo),
    plan.summary ? h('span', {}, plan.summary) : null,
    h('code', {}, plan.commit),
    plan.changes ? h('small', {}, plan.changes) : null);
}

async function openPrivatePromotion(c) {
  if (releaseActive(lastRelease())) return openReleaseStatus(lastRelease());
  const loading = h('p', { role: 'status' }, 'Checking the private repository and live installation…');
  openSheet(releaseTitle(), loading);
  try {
    const plan = state.demo ? samplePlan : await releaseRequest({ op: 'preview', id: c.id, stamp: c.promotion });
    if (!sheet.open || !loading.isConnected) return;
    const steps = h('ol', { class: 'release-plan' },
      h('li', {}, 'Run tests and the privacy check.'),
      plan.feature !== plan.commit ? h('li', {}, 'Push to feature.') : null,
      plan.toStage ? h('li', {}, 'Merge feature → stage by PR after checks pass.') : null,
      plan.toMain ? h('li', {}, plan.toStage ? 'Repeat for stage → main.' : 'Merge stage → main by PR after checks pass.') : null,
      h('li', {}, 'Install main, restart and verify ', plan.phone ? 'the Mac and phone addresses.' : 'this board.'));
    const confirm = confirmStep({
      intro: state.demo ? 'Simulation only. No files, branches or services will change.' : 'Approve this commit for your private board?',
      preview: h('div', { class: 'release-preview' }, releaseIdentity(plan), steps,
        h('p', { class: 'note' }, 'Stops on a failed check. Public publishing requires a separate decision.')),
      label: 'Approve & Promote', tone: 'go',
      act: async () => {
        let release;
        if (state.demo) {
          state.exampleRelease = { ...samplePlan, startedAt: Date.now(), status: 'running', step: 'test' };
          release = sampleProgress();
        } else {
          const result = await releaseRequest({ op: 'start', id: c.id, ticket: plan.ticket, confirm: true });
          release = result.release;
          if (state.data) state.data.privateRelease = release;
        }
        if (sheet.open && confirm.isConnected) openReleaseStatus(release);
      },
    });
    confirm.classList.add('release-confirm');
    openSheet(releaseTitle(), confirm);
  } catch (e) {
    if (!sheet.open || !loading.isConnected) return;
    openSheet(releaseTitle(), h('p', { class: 'error', role: 'alert' }, e.message),
      h('button', { type: 'button', onclick: () => sheet.close() }, 'Back to board'));
  }
}

function openReleaseStatus(initial) {
  const status = h('p', { class: 'release-status', role: 'status', 'aria-live': 'polite' });
  const list = h('ol', { class: 'release-plan' });
  const note = h('p', { class: 'note' });
  const done = h('button', { type: 'button', onclick: () => sheet.close() }, 'Close');
  openSheet(releaseTitle(), releaseIdentity(initial), status, list, note, done);
  let lastContact = Date.now();
  let lastVersion = '';
  function draw(r) {
    const success = r.status === 'succeeded', failed = r.status === 'failed';
    const steps = releaseSteps.filter(([step]) => ({ push: r.push, stage: r.toStage, main: r.toMain })[step] !== false);
    const index = steps.findIndex(([step]) => step === r.step);
    const message = success ? (r.phone ? 'Mac and phone addresses verified.' : 'Private board verified.')
      : failed ? 'Stopped. ' + r.error : (steps[index]?.[1] || 'Checking progress') + '…';
    const next = (state.demo ? 'Simulation · ' : '') + message;
    const version = [next, r.stagePr, r.mainPr].join('|');
    if (lastVersion === version && status.textContent === next) return;
    lastVersion = version;
    status.textContent = next;
    status.className = 'release-status ' + (success ? 'passed' : failed ? 'error' : '');
    list.replaceChildren(...steps.map(([step, label], i) => {
      const number = r[step + 'Pr'];
      const marker = (success || i < index) ? '✓' : i === index ? (failed ? '×' : '›') : '·';
      return h('li', { 'aria-current': i === index ? 'step' : null },
        h('span', { class: 'release-mark', 'aria-hidden': 'true' }, marker), label,
        number ? h('a', { href: `https://github.com/${r.repo}/pull/${number}`, target: '_blank', rel: 'noopener noreferrer' }, `PR #${number}`) : null);
    }));
    note.textContent = state.demo ? 'Sample progress only. Nothing is being published.'
      : releaseActive(r) ? 'You can close this and check progress in Settings → AgentHub.'
        : success ? 'Refresh the board to pick up the changes. The public repository is unchanged.' : 'Review completed steps before starting a new release.';
    done.textContent = releaseActive(r) ? 'Close' : 'Done';
  }
  async function poll() {
    if (!sheet.open || !status.isConnected) return;
    try {
      const r = state.demo ? sampleProgress() : (await releaseRequest({ op: 'status' })).release;
      if (!sheet.open || !status.isConnected) return;
      if (!r || r.id !== initial.id) {
        status.textContent = 'This release is no longer current. Reopen the latest result in Settings → AgentHub.';
        return;
      }
      lastContact = Date.now();
      if (!state.demo && state.data) state.data.privateRelease = r;
      draw(r);
      if (!releaseActive(r)) return;
    } catch (e) {
      if (e.message === 'PIN required' || !status.isConnected) return;
      if (Date.now() - lastContact > 60000) {
        status.textContent = 'Could not reconnect. Check the board service and reopen Settings → AgentHub for the result.';
        return;
      }
      status.textContent = 'Reconnecting to AgentHub…';
    }
    setTimeout(poll, state.demo ? 850 : 2000);
  }
  draw(initial);
  if (releaseActive(initial)) setTimeout(poll, state.demo ? 850 : 1200);
}

// ---------- agent menu (the arrow on a pill) ----------
// ---------- plan usage (lib/usage.js) ----------
/** "Session 10% used · resets 6:10 PM · Week 4% used · resets Sat 12:59 PM", or '' when there is no reading. */
function usageText(u) {
  if (!u?.windows?.length) return '';
  return u.windows.map((w) => `${w.name} ${w.used}% used${w.resetsAt ? ` · resets ${clockTime(w.resetsAt)}` : ''}`).join(' · ');
}

/**
 * The agent button's outline as a gauge: it drains clockwise from 12 o'clock as the tighter window (session or week)
 * fills; green, amber from 75% used, red from 90%. No reading, no ring. Drawn as a path around the pill, so the
 * length shown is the share left (an angle from the middle would misread a wide pill).
 */
const SVG_NS = 'http://www.w3.org/2000/svg';
const ringSizer = new ResizeObserver((entries) => { for (const e of entries) shapeRing(e.target); });
function usageRing(btn, u) {
  if (!u?.windows?.length) return;
  const used = Math.max(...u.windows.map((w) => w.used));
  btn.classList.add('has-usage');
  if (used >= 90) btn.classList.add('usage-high');
  else if (used >= 75) btn.classList.add('usage-warn');
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'usage-ring');
  svg.setAttribute('aria-hidden', 'true');
  for (const part of ['track', 'fill']) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('class', part);
    p.setAttribute('pathLength', '100');
    svg.append(p);
  }
  svg.lastChild.setAttribute('stroke-dasharray', `${100 - used} 100`);
  btn.prepend(svg);
}
/**
 * The button's outline, from 12 o'clock clockwise, for its current size and its own corner radius (a round pill in
 * the classic style, rounder or squarer corners in another style), so the gauge always sits on the button's edge.
 */
function shapeRing(btn) {
  const svg = btn.querySelector('.usage-ring');
  const w = btn.offsetWidth;
  const hgt = btn.offsetHeight;
  if (!svg || !w || !hgt) return;
  const s = 1; // half the stroke: the line sits on the button's edge
  const radius = parseFloat(getComputedStyle(btn).borderTopLeftRadius) || 0;
  const r = Math.max(0, Math.min(radius, hgt / 2, w / 2) - s);
  const d = [`M ${w / 2} ${s}`, `H ${w - s - r}`, `A ${r} ${r} 0 0 1 ${w - s} ${s + r}`, `V ${hgt - s - r}`,
    `A ${r} ${r} 0 0 1 ${w - s - r} ${hgt - s}`, `H ${s + r}`, `A ${r} ${r} 0 0 1 ${s} ${hgt - s - r}`, `V ${s + r}`,
    `A ${r} ${r} 0 0 1 ${s + r} ${s}`, 'Z'].join(' ');
  svg.setAttribute('viewBox', `0 0 ${w} ${hgt}`);
  for (const p of svg.children) p.setAttribute('d', d);
}
// A new style can change the buttons' corners: redraw every gauge.
window.addEventListener('agenthub-theme', () => requestAnimationFrame(() => {
  for (const btn of document.querySelectorAll('.agent-pill.has-usage')) shapeRing(btn);
}));

function laneInfo(key) {
  const lane = laneOf(key);
  const controllers = controllerSummary(laneControllers(key));
  const running = laneRunning(key);
  const cards = (state.data.cards || []).filter((c) => c.harness === key);
  const count = (s) => cards.filter((c) => c.status === s).length;
  const health = laneStatus(key).health;
  const demo = health === 'demo';
  return h('dl', { class: 'kv', 'data-lane-details': key, 'data-snapshot': state.data.generatedAt },
    h('dt', {}, 'Status'), h('dd', {}, reading(key, true)),
    controllers ? [h('dt', {}, 'Linked agents'), h('dd', {}, controllers)] : null,
    lane.command ? [h('dt', {}, 'Program'), h('dd', {}, lane.command)] : null,
    !demo && lane.checkedAt ? [h('dt', {}, 'Checked'), h('dd', {}, new Date(lane.checkedAt).toLocaleString())] : null,
    h('dt', {}, 'On the board'), h('dd', {}, `${cards.length} sessions · ${count('blocked')} blocked · ${count('review')} to review · ${running ? running.count + ' running' : 'Activity unavailable'}`),
    lane.usage ? [h('dt', {}, demo ? 'Sample usage' : 'Plan usage'), h('dd', {}, usageText(lane.usage) || `No reading: ${lane.usage.why}`)] : null,
    !demo && health !== 'unknown' && health !== 'restarting' && lane.reason && lane.reason !== lane.why
      ? [h('dt', {}, 'Last report'), h('dd', {}, lane.reason)] : null,
    !demo && runsInTmux(key)
      ? [h('dt', {}, 'Replies'), h('dd', {}, 'Use New chat to start a session in tmux. Desktop app chats and other sessions outside tmux are read-only.')] : null);
}

function openAgentMenu(key) {
  const lane = state.data.lanes[key];
  const on = state.harness === key;
  const running = laneRunning(key);
  openMenuSheet(lane.name,
    lane.command ? h('p', { class: 'lane-line', 'data-accent': lane.accent || null }, acctBadge(key), 'Program', h('code', {}, lane.command)) : null,
    h('p', { class: 'lane-line' }, agentIcon(key, 'pill-icon'), reading(key, true)),
    h('p', { class: 'lane-line', 'data-running-lane': key, hidden: !running }, running?.label || ''),
    controllerLine(key),
    h('div', { class: 'menu-list' },
      h('button', { type: 'button', onclick: () => { setHarness(on ? 'all' : key); sheet.close(); } }, on ? 'Show all agents' : `Show only ${lane.name}`),
      h('button', { type: 'button', onclick: () => openSheet(`${lane.name} · details`, laneInfo(key), h('button', { type: 'button', onclick: () => openAgentMenu(key) }, 'Back')) }, 'View details'),
      h('button', { type: 'button', title: 'Its button and cards leave this board on this device (for screenshots). It keeps running.', onclick: () => {
        setHidden(key, true);
        sheet.close();
        toast('Hidden on this device. Use the arrow on All to show it again.');
      } }, 'Hide from this board'),
      lane.canRestart ? h('button', { type: 'button', class: 'danger', onclick: () => openRestart(key) }, 'Restart gateway…') : null));
}

function openRestart(key) {
  const lane = state.data.lanes[key];
  openSheet(`Restart ${lane.name} gateway`, confirmStep({
    intro: `This restarts the ${lane.name} gateway service on the computer. Any ${lane.name} chat that is running right now is interrupted, and the ${lane.name} app reconnects on its own. It takes 10–60 seconds.`,
    label: 'Restart now',
    back: () => openAgentMenu(key),
    act: async () => {
      // Orange light from the tap until the board has looked again after the restart.
      state.restarting.add(key);
      renderAgentPills();
      try {
        const { output } = await post('/api/lane', { lane: key, action: 'restart', confirm: true });
        openSheet(`${lane.name} gateway restarted`, h('div', { class: 'bubble' }, output || 'Restarted.'), h('button', { type: 'button', onclick: () => sheet.close() }, 'Close'));
      } finally {
        setTimeout(() => { state.restarting.delete(key); renderAgentPills(); load(); }, 6000);
      }
    },
  }));
}

// ---------- close / end ----------
const END_HOW = {
  hermes: 'ends the chat in Hermes, the same as closing it there. It stays in Hermes\'s history and can be reopened.',
  openclaw: 'archives the chat in OpenClaw. You can unarchive it there.',
  codex: 'types /exit in its terminal. The session is saved; resume it later with codex resume.',
};

/** What End chat does for this agent; every Claude Code account resumes with its own command. */
function endHow(harness) {
  if (kindOf(harness) === 'claude') return `types /exit in its terminal. The session is saved; resume it later with ${laneOf(harness).command || 'claude'} --resume.`;
  return END_HOW[harness] || END_HOW[kindOf(harness)] || '';
}

/** Defer: tell the agent to hold off (Esc first on a terminal menu) and move the card to Closed. Confirmed first. */
function openDefer(c) {
  const menu = !!c.pendingPrompt && runsInTmux(c.harness);
  openSheet(`Defer · ${c.title}`, confirmStep({
    intro: `This tells ${HARNESS[c.harness]} to hold off${menu ? ' (Esc closes the menu on screen first)' : ''} and moves the card to Closed. It comes back when you write in this chat again, or when you tap Resume.`,
    preview: DEFER_TEXT,
    label: 'Defer',
    act: async () => {
      // The menu you saw: if the card shows a different one by now, the server presses nothing.
      const { output } = await post('/api/defer', { id: c.id, confirm: true, seen: c.seen, expectPrompt: !!c.pendingPrompt, expectText: c.question?.expect || c.pendingPrompt || '' });
      sheet.close();
      toast(output);
      load();
    },
  }));
}

/** Resume a deferred card: tell the agent to pick it back up and put the card back on the board. Confirmed first. */
function openResume(c) {
  openSheet(`Resume · ${c.title}`, confirmStep({
    intro: `This tells ${HARNESS[c.harness]} to pick this back up and puts the card back on the board.`,
    preview: RESUME_TEXT,
    label: 'Resume', tone: 'go',
    act: async () => {
      const { output } = await post('/api/resume', { id: c.id, confirm: true, seen: c.seen });
      sheet.close();
      toast(output);
      load();
    },
  }));
}

async function reopen(c) {
  try {
    await post('/api/reopen', { id: c.id });
    toast('Reopened');
    load();
  } catch (e) { toast(e.message); }
}

function openClose(c) {
  const err = h('p', { class: 'error', role: 'alert' });
  const closeBtn = h('button', { type: 'button', class: 'primary' }, 'Close on this board');
  closeBtn.addEventListener('click', async () => {
    closeBtn.disabled = true;
    try {
      await post('/api/close', { id: c.id, mode: 'board' });
      sheet.close();
      toast('Closed. It comes back if anything new happens.');
      load();
    } catch (e) { err.textContent = e.message; closeBtn.disabled = false; }
  });
  const endBtn = h('button', { type: 'button', class: 'danger', disabled: !c.canEnd }, `End chat in ${HARNESS[c.harness]}…`);
  endBtn.addEventListener('click', () => openEnd(c, () => openClose(c)));
  openSheet(`Close · ${c.title}`,
    h('p', {}, h('b', {}, 'Close on this board'), ' hides this card. Nothing is sent to the agent, and the card comes back by itself if the chat has new activity. Find closed cards under the “Closed” filter.'),
    h('p', {}, h('b', {}, `End chat in ${HARNESS[c.harness]}`), ` ${endHow(c.harness)}`),
    c.canEnd ? null : h('p', { class: 'note' }, c.status === 'done' ? 'This chat has already ended.' : (c.status === 'working' ? 'The agent is working right now.' : (c.replyBlockedReason || 'The board cannot reach this chat to end it.')) + ' You can still close it on this board.'),
    err,
    h('div', { class: 'menu-list' }, closeBtn, endBtn));
}

/** End the chat in its agent: says how, and does it only on the confirm button. `back`: where Back leads (else Cancel). */
function openEnd(c, back) {
  openSheet(`End · ${c.title}`, confirmStep({
    intro: `This ${endHow(c.harness)} It also closes the card here.`,
    label: 'End chat', tone: 'danger',
    back,
    act: async () => {
      const { output } = await post('/api/close', { id: c.id, mode: 'end', confirm: true });
      sheet.close();
      toast(output || 'Ended');
      setTimeout(load, 1500);
    },
  }));
}

// ---------- details ----------
function cardHeader(c) {
  const owner = cardController(c);
  return h('dl', { class: 'kv' },
    state.demo ? [h('dt', {}, 'Board'), h('dd', {}, 'Demo · Sample project and conversation')] : null,
    h('dt', {}, 'Agent'), h('dd', {}, HARNESS[c.harness]),
    h('dt', {}, 'Session type'), h('dd', {}, sessionLabel(c, laneOf(c.harness))),
    owner ? [h('dt', {}, owner.kind === 'delegation' ? 'Task from' : 'Launched by'),
      h('dd', {}, owner.kind === 'kanban' ? 'Hermes Kanban worker' : owner.name)] : null,
    h('dt', {}, 'Project'), h('dd', {}, c.project),
    h('dt', {}, 'Status'), h('dd', {}, `${c.needsApproval ? 'Needs approval' : STATUS_LABEL[c.status]}${c.status === 'blocked' || c.status === 'review' ? ` for ${fmtDur(Date.now() - c.waitingSince)}` : ''}`),
    h('dt', {}, 'Last activity'), h('dd', {}, c.lastActivity ? `${new Date(c.lastActivity).toLocaleString()} (${ago(c.lastActivity)})` : 'unknown'),
    c.cwd ? [h('dt', {}, 'Folder'), h('dd', {}, c.cwd)] : null,
    c.model ? [h('dt', {}, 'Model'), h('dd', {}, c.model)] : null,
    c.source ? [h('dt', {}, 'Source'), h('dd', {}, c.source)] : null,
    h('dt', {}, 'Session'), h('dd', {}, c.ref),
    !c.canReply ? [h('dt', {}, 'Replies'), h('dd', {}, c.replyBlockedReason)] : null,
  );
}

function handoffHistory(c) {
  const ho = c.handoff;
  if (!ho) return null;
  if (ho.role === 'from') {
    return h('div', { class: 'bubble handoff-note' },
      h('span', { class: 'who' }, `Handoff · ${when(ho.at)}`),
      `Handed off to ${HARNESS[ho.to.harness]}${ho.to.target ? ` (tmux ${ho.to.target})` : ''}. ${HARNESS[ho.to.harness]} owns this task now.\n\nTask: ${ho.task}\n\n`,
      ho.notified ? `${HARNESS[c.harness]} was told to stop.` : `${HARNESS[c.harness]} could not be told to stop: ${ho.notifyError}`);
  }
  return h('div', { class: 'bubble handoff-note' },
    h('span', { class: 'who' }, `Handoff · ${when(ho.at)}`),
    `You handed this over from ${HARNESS[ho.from.harness]} session “${ho.from.title}”.\n\nTask: ${ho.task}`);
}

async function openDetails(c) {
  const list = h('div', {}, h('p', { class: 'muted' }, 'Loading recent messages…'));
  const canHandOff = !c.pendingPrompt && c.handoff?.role !== 'from';
  openSheet(c.title,
    h('div', { class: 'row' },
      h('button', { type: 'button', class: 'ask', onclick: () => openAsk(c) }, 'Ask an agent…'),
      h('button', { type: 'button', disabled: !canHandOff, title: canHandOff ? 'Give this task to another agent' : (c.pendingPrompt ? 'Answer the approval first' : 'Already handed off'), onclick: () => openHandoff(c) }, 'Hand off…'),
      c.harness === HELPER ? null : h('button', { type: 'button', disabled: !!delegateBlocked(c), title: delegateBlocked(c) || `${HARNESS[HELPER]} does one thing this chat asked you to do, then you send the result back`, onclick: () => openDelegate(c) }, `Have ${HARNESS[HELPER]} do it…`)),
    cardHeader(c), handoffHistory(c), linksRow(c), list);
  try {
    const { messages, screen } = await api(`/api/messages?id=${encodeURIComponent(c.id)}`);
    if (screen) sheetBody.append(h('h3', {}, 'Terminal now (tmux)'), h('pre', { class: 'screen' }, screen.split('\n').slice(-25).join('\n')));
    list.replaceWith(h('div', { class: 'thread' }, messages.length
      ? messages.map((m) => h('div', { class: `bubble ${m.role}` }, h('span', { class: 'who' }, `${m.role === 'you' ? 'You' : HARNESS[c.harness]}${m.ts ? ` · ${new Date(m.ts).toLocaleString()}` : ''}`), m.text))
      : h('p', { class: 'muted' }, 'No readable messages.')));
  } catch (e) {
    list.replaceWith(h('p', { class: 'error' }, e.message));
  }
}

// ---------- link previews ----------
async function openPreview(c, link, retake = false, extra = null) {
  const box = h('div', {}, h('p', { class: 'muted' }, retake || !c.previews?.[link] ? 'Taking a screenshot on the computer… (5–20 seconds)' : 'Loading…'));
  openSheet('Preview', h('p', { class: 'muted link-full' }, link), box);
  try {
    const meta = await post('/api/preview', { id: c.id, link, refresh: retake });
    c.previews = { ...(c.previews || {}), [link]: { key: meta.key, takenAt: meta.takenAt } };
    const full = `/api/preview-img?k=${meta.key}&size=full&t=${meta.takenAt}`;
    box.replaceChildren(
      h('a', { href: full, target: '_blank', rel: 'noopener', class: 'shot-link', title: 'Open the full-size screenshot' },
        h('img', { class: 'shot', src: full, alt: `Screenshot of ${link}` })),
      h('p', { class: 'note' }, `Screenshot taken ${ago(meta.takenAt)}.${meta.macOnly ? ' This link only opens on the computer (it is local), so the screenshot is what you can see from here. Tap it for full size.' : ' Tap it for full size.'}`),
      h('div', { class: 'row' },
        !meta.macOnly ? h('a', { class: 'button primary', href: link, target: '_blank', rel: 'noopener noreferrer' }, 'Open page') : null,
        h('button', { type: 'button', onclick: () => openPreview(c, link, true, extra) }, 'Retake')),
      extra);
  } catch (e) {
    box.replaceChildren(h('p', { class: 'error' }, e.message), extra);
  }
}

// ---------- Continue: push an agent that stopped with a report and asks nothing ----------
const UNDO_MS = 5000;
const SENT_MS = 4000; // how long the button says "Sent" before the card shows the agent at work
const pendingContinue = new Map(); // card id -> { timer, at }
const continued = new Map(); // card id -> when its Continue went

/** Send the Continue message to one chat. */
function sendContinue(c) {
  return post('/api/action', { id: c.id, kind: 'reply', text: CONTINUE_TEXT, confirm: true, expectPrompt: false, expectText: '', seen: c.seen });
}

/**
 * The Continue button, in place on its card (no pop-ups). Tapped, it becomes Undo with a green fill that
 * drains over the 5 seconds; tapping Undo cancels and it is Continue again. Once sent it says Sent for a moment, then
 * the card shows the agent at work. A redraw keeps the countdown where it was.
 */
function continueButton(c) {
  const pending = pendingContinue.get(c.id);
  if (pending) {
    const left = Math.max(0, UNDO_MS - (Date.now() - pending.at));
    const b = h('button', { type: 'button', class: 'continue-btn counting', title: 'Sending in a moment: tap to cancel',
      'aria-label': `Continue goes in ${Math.ceil(left / 1000)} seconds. Tap to undo.`, onclick: () => undoContinue(c, b) }, 'Undo');
    b.style.setProperty('--undo-ms', `${UNDO_MS}ms`);
    b.style.setProperty('--undo-at', `${left - UNDO_MS}ms`);
    return b;
  }
  const sentAt = continued.get(c.id);
  if (sentAt && Date.now() - sentAt < SENT_MS) {
    return h('button', { type: 'button', class: 'continue-btn sent', disabled: true, 'aria-label': 'Continue sent' }, h('span', { class: 'sent-tick', 'aria-hidden': 'true' }, '✓'), 'Sent');
  }
  const b = h('button', { type: 'button', class: 'continue-btn', title: 'Tell the agent to keep going until it needs you (5 seconds to undo)', onclick: () => continueWithUndo(c, b) }, 'Continue');
  return b;
}

/** One tap: the Continue message goes after 5 seconds unless Undo is pressed. */
function continueWithUndo(c, btn) {
  if (pendingContinue.has(c.id)) return;
  const timer = setTimeout(async () => {
    pendingContinue.delete(c.id);
    try {
      await sendContinue(c);
      continued.set(c.id, Date.now());
      swapContinue(c);
      setTimeout(() => { continued.delete(c.id); renderSoon(); }, SENT_MS);
      setTimeout(load, 1500);
    } catch (e) {
      swapContinue(c);
      toast(`Continue not sent: ${e.message}`);
    }
  }, UNDO_MS);
  pendingContinue.set(c.id, { timer, at: Date.now() });
  btn.replaceWith(continueButton(c));
}

function undoContinue(c, btn) {
  clearTimeout(pendingContinue.get(c.id)?.timer);
  pendingContinue.delete(c.id);
  btn.replaceWith(continueButton(c));
}

/** Redraw the Continue button on this card, wherever it is on the board now. */
function swapContinue(c) {
  for (const card of document.querySelectorAll('article.card')) {
    if (card.dataset.id !== c.id) continue;
    card.querySelector('.continue-btn')?.replaceWith(continueButton(c));
  }
}

/** Continue all: every Update card the board can reply to, after one confirm that lists them. */
function openContinueAll(list) {
  openSheet(`Continue ${list.length} chats`, confirmStep({
    intro: `Sends this to each chat below. Each agent carries on until it needs you, then stops and says what it needs.`,
    preview: `${CONTINUE_TEXT}\n\nTo: ${list.map((c) => `${c.title} (${HARNESS[c.harness]})`).join('; ')}`,
    label: `Continue all ${list.length}`, tone: 'go',
    act: async () => {
      const failed = [];
      for (const c of list) {
        try { await sendContinue(c); continued.set(c.id, Date.now()); } catch (e) { failed.push(`${c.title}: ${e.message}`); }
      }
      // Each card that went says Sent for a moment, in place (no pop-up).
      render();
      setTimeout(() => { for (const c of list) continued.delete(c.id); renderSoon(); }, SENT_MS);
      if (!failed.length) sheet.close();
      else {
        openSheet('Continue all', h('p', {}, `Sent to ${list.length - failed.length} of ${list.length}. Not sent:`),
          h('ul', {}, failed.map((f) => h('li', {}, f))), h('button', { type: 'button', onclick: () => sheet.close() }, 'Close'));
      }
      setTimeout(load, 1500);
    },
  }));
}

// ---------- Review: the agent handed over work to look at ----------
const ASK_FOR_LINK = 'Please send me the link (or the local file path) to what you want me to review. If it only runs on your machine, start the preview and give me its localhost address.';

/** After looking: say it's good, or ask for changes. Nothing is sent without the usual confirm step. */
function reviewVerdict(c) {
  return h('div', { class: 'review-verdict' },
    h('p', { class: 'note' }, 'When you have looked:'),
    h('div', { class: 'row' },
      h('button', { type: 'button', class: 'approve', onclick: () => openSheet(`Review · ${c.title}`, confirmBlock(c, 'reply', 'I reviewed it. Looks good.', 'I reviewed it. Looks good.', () => openReview(c))) }, 'Looks good'),
      h('button', { type: 'button', onclick: () => openCompose(c, 'changes') }, 'Needs changes…')));
}

/**
 * Review: the page or file the agent wants checked. One link opens straight into its screenshot; several are listed;
 * none means the agent didn't say where it is, so the sheet offers to ask for it.
 */
function openReview(c) {
  const links = c.links || [];
  if (links.length === 1) { openPreview(c, links[0], false, reviewVerdict(c)); return; }
  if (links.length > 1) {
    openSheet(`Review · ${c.title}`, h('p', { class: 'note' }, 'The agent shared these. Tap one to see it.'), linksRow(c), reviewVerdict(c));
    return;
  }
  openSheet(`Review · ${c.title}`,
    h('p', {}, 'The agent says this is ready to look at, but its messages don\'t include a link or file to open.'),
    h('div', { class: 'row' },
      h('button', { type: 'button', class: 'primary', onclick: () => openSheet(`Review · ${c.title}`, confirmBlock(c, 'reply', ASK_FOR_LINK, ASK_FOR_LINK, () => openReview(c))) }, 'Ask for the link')),
    reviewVerdict(c));
}

// ---------- Ask Agent ----------
/** Agents the board can use right now (connected, and not hidden on this device). */
function connectedAgents() {
  // A lane of existing threads (Slack) can't answer a side question or take a handoff.
  return Object.entries(state.data.lanes || {}).filter(([k, l]) => l.connected && !l.threadsOnly && !isHidden(k)).map(([k]) => k);
}

function openAsk(c) {
  const agents = connectedAgents().filter((k) => state.data.lanes[k].canAsk !== false); // some agents offer no read-only question
  const select = h('select', { 'aria-label': 'Agent to ask' },
    agents.map((k) => h('option', { value: k, selected: k === c.harness }, `${HARNESS[k]}${k === c.harness ? ' (owns this session)' : ''}`)));
  const sideRadio = h('input', { type: 'radio', name: 'askMode', value: 'side', checked: true });
  const inRadio = h('input', { type: 'radio', name: 'askMode', value: 'session' });
  const inLabel = h('label', { class: 'radio' }, inRadio, h('span', {}, h('b', {}, 'In this session'), ' — sent as a normal message; the agent may act on it'));
  const inNote = h('p', { class: 'note' });
  const syncMode = () => {
    const ok = select.value === c.harness && c.canReply && !c.pendingPrompt;
    inRadio.disabled = !ok;
    inLabel.classList.toggle('disabled', !ok);
    const why = ok ? '' : (select.value !== c.harness ? `Only ${HARNESS[c.harness]} owns this session` : (c.replyBlockedReason || 'Answer the approval first'));
    inLabel.title = why;
    inNote.textContent = why; // shown as text too: phones can't show a tooltip
    if (!ok) sideRadio.checked = true;
  };
  select.addEventListener('change', syncMode);
  const ta = h('textarea', { 'aria-label': 'Your question', placeholder: 'e.g. What is this waiting on, and is it safe to approve?' });
  const suggest = suggestControl(ta, { label: 'Suggest a question', body: () => ({ id: c.id, purpose: 'ask' }) });
  const err = h('p', { class: 'error', role: 'alert' });
  const ask = h('button', { type: 'button', class: 'primary' }, 'Ask');
  const out = h('div', { class: 'answer-area' });
  ask.addEventListener('click', async () => {
    const q = ta.value.trim();
    err.textContent = '';
    if (!q) { err.textContent = 'Type a question first.'; return; }
    const agent = select.value;
    if (inRadio.checked) { askInSession(c, q, out); return; }
    ask.disabled = true;
    ta.value = ''; // the question is on screen below; the box is ready for the follow-up
    drawThread(`${HARNESS[agent]} is thinking… (usually 5–60 seconds)`);
    try {
      const { answer } = await post('/api/ask', { id: c.id, agent, question: q, thread: thread.slice(-4).map(({ q: tq, a }) => ({ q: tq, a })) });
      thread.push({ q, a: answer, agent });
      drawThread();
      ta.placeholder = 'Ask a follow-up…';
    } catch (e) {
      ta.value = q; // keep what you typed so it can be sent again
      drawThread();
      out.append(h('p', { class: 'error' }, e.message));
    } finally {
      ask.disabled = false;
      ta.focus();
    }
  });
  // The side chat as a conversation: each question and answer stays on screen; ask again below to follow up. Posting an
  // answer into the session is an option on an answer, never the only way on.
  const thread = [];
  function drawThread(thinking = '') {
    const canPost = c.canReply && !c.pendingPrompt;
    const shown = thread.map((t) => [
      h('div', { class: 'bubble you' }, h('span', { class: 'who' }, 'You'), t.q),
      h('div', { class: 'bubble' }, h('span', { class: 'who' }, `${HARNESS[t.agent]} · side chat (nothing was changed)`), t.a),
      h('div', { class: 'row' },
        canPost ? h('button', { type: 'button', onclick: () => postAnswer(c, t.agent, t.q, t.a) }, 'Post to this session…') : null,
        h('button', { type: 'button', onclick: async () => { await navigator.clipboard?.writeText(t.a).catch(() => {}); toast('Answer copied'); } }, 'Copy')),
    ]).flat();
    out.replaceChildren(...shown,
      thinking ? h('p', { class: 'muted', role: 'status' }, thinking) : null,
      !thinking && thread.length && !canPost ? h('p', { class: 'note' }, c.pendingPrompt ? 'Answer the approval before posting into this session.' : c.replyBlockedReason) : null);
  }
  openSheet(`Ask · ${c.title}`,
    h('label', { class: 'field' }, h('span', {}, 'Ask'), select),
    h('fieldset', { class: 'modes' }, h('legend', { class: 'sr-only' }, 'Where to ask'),
      h('label', { class: 'radio' }, sideRadio, h('span', {}, h('b', {}, 'Side chat'), ' — answers only, nothing is changed')),
      inLabel,
      inNote),
    ta, suggest, err, h('div', { class: 'row' }, ask), out);
  syncMode();
  ta.focus();
}

/** Relay a side-chat answer into the card's own session (two taps, like any send). */
function postAnswer(c, agent, q, answer) {
  const text = `${HARNESS[agent]} was asked from AgentHub: ${q}\n\n${HARNESS[agent]}'s answer:\n${answer}`;
  openSheet(`Post · ${c.title}`, confirmBlock(c, 'reply', text, text));
}

/** Ask the owning agent inside its own session (two taps), then wait for its next reply. */
function askInSession(c, q, out) {
  out.replaceChildren(confirmStep({
    intro: `This sends your question to ${HARNESS[c.harness]} session “${c.title}” as a normal message. The agent may act on it.`,
    preview: q,
    back: () => out.replaceChildren(),
    act: async () => {
      const sentAt = Date.now() - 5000;
      const res = await post('/api/action', { id: c.id, kind: 'reply', text: q, confirm: true, expectPrompt: false, expectText: '', seen: c.seen });
      if (res.output) { out.replaceChildren(h('div', { class: 'bubble' }, h('span', { class: 'who' }, HARNESS[c.harness]), res.output)); return; }
      out.replaceChildren(h('p', { class: 'muted' }, `Sent. Waiting for ${HARNESS[c.harness]}'s reply…`));
      for (let i = 0; i < 45 && sheet.open; i++) {
        await new Promise((r) => setTimeout(r, 4000));
        const { messages } = await api(`/api/messages?id=${encodeURIComponent(c.id)}`).catch(() => ({ messages: [] }));
        const reply = [...messages].reverse().find((m) => m.role === 'agent' && m.ts && m.ts > sentAt);
        if (reply) { out.replaceChildren(h('div', { class: 'bubble' }, h('span', { class: 'who' }, `${HARNESS[c.harness]} · ${new Date(reply.ts).toLocaleTimeString()}`), reply.text)); return; }
      }
      if (sheet.open) out.replaceChildren(h('p', { class: 'note' }, 'No reply yet. It will show on the card when it arrives.'));
    },
  }));
}

// ---------- hand off ----------
function openHandoff(c) {
  const targets = connectedAgents().filter((k) => k !== c.harness);
  if (!targets.length) { openSheet('Hand off', h('p', {}, 'No other agent is connected right now.')); return; }
  const to = h('select', { 'aria-label': 'Hand off to' }, targets.map((k) => h('option', { value: k }, HARNESS[k])));
  const folders = [...(c.cwd ? [{ label: `This session's folder · ${folderName(c.cwd)}`, path: c.cwd }] : []), ...(state.data.folders || []).filter((f) => f.path !== c.cwd)];
  const folder = h('select', { 'aria-label': 'Folder to work in' }, folders.map((f) => h('option', { value: f.path }, f.label)));
  const folderField = h('label', { class: 'field' }, h('span', {}, 'Folder'), folder);
  const needsFolder = () => runsInFolder(to.value);
  const sync = () => { folderField.hidden = !needsFolder(); };
  to.addEventListener('change', sync);
  const ta = h('textarea', { 'aria-label': 'Task for the new owner', placeholder: 'What should it do? e.g. Finish the pricing page, then run the tests.' });
  const suggest = suggestControl(ta, { label: 'Suggest a task', body: () => ({ id: c.id, purpose: 'handoff', to: to.value }) });
  const err = h('p', { class: 'error', role: 'alert' });
  const next = h('button', { type: 'button', class: 'primary' }, 'Review…');
  const form = h('div', {},
    h('p', { class: 'muted' }, `The new agent gets this session's project, your last request, the last output and your task, and takes ownership. ${HARNESS[c.harness]} is told to stop. Ownership moves; it is never shared.`),
    h('label', { class: 'field' }, h('span', {}, 'Hand off to'), to), folderField, ta, suggest, err, h('div', { class: 'row' }, next));
  next.addEventListener('click', () => {
    const task = ta.value.trim();
    if (!task) { err.textContent = 'Say what the new owner should do.'; return; }
    const target = to.value;
    const cwd = needsFolder() ? folder.value : (c.cwd || '');
    if (needsFolder() && !cwd) { err.textContent = 'Pick a folder to work in.'; return; }
    form.replaceWith(confirmStep({
      intro: `AgentHub starts a new ${HARNESS[target]} session${needsFolder() ? ` in ${cwd}` : ''}${runsInTmux(target) ? ' using tmux' : ''} to take over the task. It then asks ${HARNESS[c.harness]} to stop working on “${c.title}”.`,
      preview: `Task for ${HARNESS[target]}:\n${task}`,
      label: 'Hand off now',
      back: () => openHandoff(c),
      act: async () => {
        const { record } = await post('/api/handoff', { id: c.id, to: target, task, folder: cwd, confirm: true, seen: c.seen });
        sheet.close();
        toast(record.notified ? `Handed off to ${HARNESS[target]}` : `Handed off to ${HARNESS[target]}; ${HARNESS[c.harness]} could not be told to stop`);
        setTimeout(load, 1500);
      },
    }));
  });
  openSheet(`Hand off · ${c.title}`, form);
  sync();
}

// ---------- have another agent do it (lib/delegate.js) ----------
// One task this chat asked you to do (run something, grant something) goes to a helper agent; the chat keeps its
// task. The server takes any agent; the page offers Hermes only for now.
const HELPER = 'hermes';

/** Why this chat can't use the helper right now ('' = it can). The server checks again (cannotDelegate). */
function delegateBlocked(c) {
  if (isHidden(HELPER)) return `${HARNESS[HELPER]} is hidden on this device (Settings → On this device).`;
  if (!connectedAgents().includes(HELPER)) return `${HARNESS[HELPER]} isn't running right now.`;
  if (c.handoff?.role === 'from') return 'This task was handed off; it belongs to another agent now.';
  if (c.pendingPrompt) return 'It is waiting on an approval: answer or deny that first.';
  if (!['blocked', 'review', 'update'].includes(c.status)) return 'Only for a chat that is waiting on you.';
  return '';
}

function openDelegate(c, draft = '') {
  const helper = HELPER;
  const ta = h('textarea', { 'aria-label': `Task for ${HARNESS[helper]}`, placeholder: `What should ${HARNESS[helper]} do?` });
  // Prefilled with what the agent asked for; you edit it. What you leave here is the helper's only instruction.
  ta.value = draft || c.ask || c.lastReply || '';
  const suggest = suggestControl(ta, { label: 'Suggest a task', body: () => ({ id: c.id, purpose: 'delegate', to: helper }) });
  const folders = [...(c.cwd ? [{ label: `This session's folder · ${folderName(c.cwd)}`, path: c.cwd }] : []), ...(state.data.folders || []).filter((f) => f.path !== c.cwd)];
  const folder = h('select', { 'aria-label': 'Folder to work in' }, folders.map((f) => h('option', { value: f.path }, f.label)));
  const err = h('p', { class: 'error', role: 'alert' });
  const next = h('button', { type: 'button', class: 'primary' }, 'Review…');
  const form = h('div', {},
    h('p', { class: 'muted' }, `${HARNESS[helper]} starts a new chat and does only what this box says. Trim it to the one thing to do. ${HARNESS[c.harness]} keeps its task and is told nothing; when ${HARNESS[helper]} is done, its card offers to send the result back here.`),
    ta,
    suggest,
    folders.length ? h('label', { class: 'field' }, h('span', {}, 'Folder'), folder) : null,
    err, h('div', { class: 'row' }, next));
  next.addEventListener('click', async () => {
    const task = ta.value.trim();
    if (!task) { err.textContent = `Say what ${HARNESS[helper]} should do.`; return; }
    const cwd = folders.length ? folder.value : '';
    next.disabled = true;
    try {
      // The exact first message the helper will get, so nothing is sent unseen.
      const { prompt } = await post('/api/delegate', { id: c.id, to: helper, task, folder: cwd, preview: true });
      form.replaceWith(confirmStep({
        intro: `This starts a new ${HARNESS[helper]} chat with the message below. Anything it needs permission for shows here as usual.`,
        preview: prompt,
        label: `Send to ${HARNESS[helper]}`,
        back: () => openDelegate(c, task),
        act: async () => {
          await post('/api/delegate', { id: c.id, to: helper, task, folder: cwd, confirm: true });
          sheet.close();
          toast(`${HARNESS[helper]} is on it`);
          setTimeout(load, 1500);
        },
      }));
    } catch (e) {
      err.textContent = e.message;
      next.disabled = false;
    }
  });
  openSheet(`Have ${HARNESS[helper]} do it · ${c.title}`, form);
}

/** The helper finished: check its report, then send it to the chat that asked (as your reply). */
function openSendResult(c, draft = '', shown = null) {
  const d = c.delegation;
  const fromName = HARNESS[d.from.harness];
  // The asking chat as this sheet shows it (kept through Back): a send is bound to exactly this card.
  const from = shown || (state.allCards || []).find((x) => x.id === d.from.id); // even when its agent is hidden on this device
  const ta = h('textarea', { 'aria-label': `Result for ${fromName}` });
  ta.value = draft || d.result;
  const copy = h('button', { type: 'button', onclick: () => navigator.clipboard?.writeText(ta.value).then(() => toast('Copied')).catch(() => toast('Copy not available here')) }, 'Copy');
  // Can't send: say why and offer the text to paste by hand.
  const blocked = !from ? `The chat that asked (“${d.from.title}”) is not on the board any more.`
    : !from.canReply ? from.replyBlockedReason || `The board cannot send to that ${fromName} chat.`
      : from.pendingPrompt ? `${fromName} is showing an approval right now. Answer that first, then send the result.` : '';
  const err = h('p', { class: 'error', role: 'alert' }, blocked ? `${blocked} Copy the report and paste it there.` : '');
  const next = h('button', { type: 'button', class: 'primary', disabled: !!blocked }, 'Review…');
  const form = h('div', {},
    h('p', { class: 'muted' }, `${HARNESS[c.harness]}'s report for ${fromName} “${d.from.title}”. Edit it if you like; it is sent as your reply.`),
    d.resultFound ? null : h('p', { class: 'note' }, `${HARNESS[c.harness]} didn't mark a RESULT section, so this is the end of its last reply.`),
    ta,
    // A chat others can write in (it carries a fingerprint): show where it stands now, since the send is tied to it.
    from?.seen ? h('p', { class: 'muted' }, `Where “${d.from.title}” stands now:`) : null,
    from?.seen ? h('div', { class: 'bubble' }, h('span', { class: 'who' }, fromName), from.lastReply || from.lastPrompt || '(nothing yet)') : null,
    from?.seen && from.note ? h('p', { class: 'note' }, from.note) : null,
    err, h('div', { class: 'row' }, copy, next));
  next.addEventListener('click', () => {
    const text = ta.value.trim();
    if (!text) { err.textContent = 'Type a message first.'; return; }
    form.replaceWith(confirmStep({
      intro: `This sends the message below to ${fromName} chat “${d.from.title}”. The agent will act on it.`,
      preview: text,
      label: `Send to ${fromName}`,
      back: () => openSendResult(c, text, from),
      act: async () => {
        await post('/api/delegate/result', { id: c.id, text, confirm: true, seen: from?.seen });
        sheet.close();
        toast(`Result sent to ${fromName}`);
        setTimeout(load, 1500);
      },
    }));
  });
  openSheet(`Send result · ${d.from.title}`, form);
}

// ---------- approve / changes / reply ----------
/** A terminal approval menu (tmux) needs the full screen shown; a structured request (Hermes) is complete as is. */
function isMenu(c) { return !!c.pendingPrompt && c.approvalStyle !== 'request'; }

/** What an approval menu asks, as short as it can be told: the request itself (what would run, then the question)
 *  when the card could pick it out of the screen, else the menu as it stands on screen. */
function approvalSummary(c) {
  return c.request?.ask ? [c.request.detail, c.request.ask].filter(Boolean).join('\n\n') : c.pendingPrompt;
}

/**
 * The menu as the card read it, without its option rows and footer: they are shown as the choices instead. The
 * options are the last numbered list on the screen, so a "1." inside the request itself is never taken for them, and
 * the note that earlier lines were cut stays.
 */
function menuWithoutOptions(c) {
  const lines = String(c.pendingPrompt || '').split('\n');
  const at = lines.findLastIndex((l) => /^\s*[❯›]?\s*1[.)]\s/.test(l));
  return (at === -1 ? lines : lines.slice(0, at)).join('\n').trim();
}

/** `option`: one of the menu's other "Yes…" rows (card.approveOptions) to press in place of the plain Yes. */
function openConfirmApprove(c, option = null) {
  const menu = isMenu(c);
  const rows = menu ? c.approveOptions || [] : [];
  // A permission menu with more than one way to say yes: the ways as a multiple choice, each row in the menu's own
  // words and in full. The screen is folded away only when the card could pick the request out of it.
  if (rows.length) {
    let picked = option ? option.index : -1;
    const group = h('div', { class: 'question approve-options', role: 'radiogroup', 'aria-label': 'How to approve' });
    const all = [{ index: -1, label: c.approveYes || 'Yes' }, ...rows];
    // The buttons are built once and marked in place, so the one you pressed keeps the keyboard focus.
    const buttons = all.map((o) => h('button', { type: 'button', role: 'radio', class: 'opt', onclick: () => { picked = o.index; paint(); } },
      h('span', { class: 'opt-label' }, o.label)));
    const paint = () => buttons.forEach((b, i) => {
      b.setAttribute('aria-checked', String(all[i].index === picked));
      b.classList.toggle('picked', all[i].index === picked);
    });
    paint();
    group.append(...buttons);
    const body = menuWithoutOptions(c);
    const step = confirmBlock(c, 'approve', c.request?.ask ? approvalSummary(c) : body, '', undefined, [], () => rows.find((o) => o.index === picked) || null);
    step.querySelector('.confirm').after(group);
    openSheet(`Approve · ${c.title}`, step, fullScreen(c));
    return;
  }
  const preview = !c.pendingPrompt ? 'Approved. Go ahead.'
    : menu ? `Press “${option ? option.label : 'Yes'}” on this approval menu:\n\n${approvalSummary(c)}`
      : `Approve this request once (it will ask again next time):\n\n${c.pendingPrompt}`;
  openSheet(`Approve · ${c.title}`, confirmBlock(c, 'approve', preview, '', undefined, [], option), menu ? fullScreen(c) : null);
}

/**
 * For terminal menus: the whole terminal screen, so nothing above the menu is hidden. It is folded away when the
 * card already tells what the menu asks (the request or the question was read off the screen), so the confirm step
 * stays short; one tap opens it. When the card could not read the menu, it is shown open: read it before you answer.
 * It opens at its end, where the menu is.
 */
function fullScreen(c, { typed = false } = {}) {
  // `typed`: you already wrote your own message in a box above, so the screen stays folded however well the card read the
  // menu (you read the card to write it); one tap still opens it.
  const told = typed || !!c.request?.ask || (!!c.question && !c.question.unsupported);
  const body = h('div', {}, h('p', { class: 'muted' }, 'Loading the full terminal screen…'));
  let loaded = false;
  const fill = () => {
    if (loaded) return;
    loaded = true;
    api(`/api/messages?id=${encodeURIComponent(c.id)}`)
      .then(({ screen }) => {
        const pre = h('pre', { class: 'screen', tabindex: '0', 'aria-label': 'Terminal screen' }, screen || '(empty)');
        body.replaceChildren(pre);
        pre.scrollTop = pre.scrollHeight;
      })
      .catch((e) => body.replaceChildren(h('p', { class: 'error' }, `Could not load the full screen: ${e.message}. Check the terminal before approving.`)));
  };
  const fold = h('details', { class: 'screen-fold' },
    h('summary', {}, told ? 'Full terminal screen (last 80 lines)' : 'Full terminal screen (last 80 lines): read before you answer'), body);
  fold.addEventListener('toggle', () => { if (fold.open) fill(); });
  if (!told) { fold.open = true; fill(); }
  return fold;
}

const CONFIRM_LABEL = { approve: 'Approve', changes: 'Send changes', reply: 'Send reply' };
function confirmBlock(c, kind, preview, text, back, images = [], optionOrGetter = null) {
  return confirmStep({
    label: CONFIRM_LABEL[kind] || 'Send now',
    tone: kind === 'approve' ? 'go' : '',
    card: c,
    intro: c.pendingPrompt
      ? `This answers the approval ${isMenu(c) ? 'menu' : 'request'} in ${HARNESS[c.harness]} session “${c.title}”${withImages(images)}. The agent will act on it.`
      : `This sends the message below to ${HARNESS[c.harness]} session “${c.title}”${withImages(images)}. The agent will act on it.`,
    preview,
    images,
    back,
    act: async () => {
      const option = typeof optionOrGetter === 'function' ? optionOrGetter() : optionOrGetter;
      const res = await post('/api/action', { id: c.id, kind, text, confirm: true, expectPrompt: !!c.pendingPrompt, expectText: c.pendingPrompt || '', seen: c.seen,
        ...(images.length ? { images: images.map((i) => i.id) } : {}), ...(option ? { option: option.index } : {}) });
      if (res.output) {
        // A slash command the agent answered right away (Hermes): show what it printed.
        openSheet(`${text.split(/\s/)[0]} · ${HARNESS[c.harness]}`, h('div', { class: 'bubble' }, res.output), h('button', { type: 'button', onclick: () => sheet.close() }, 'Close'));
      } else {
        sheet.close();
        toast(`Sent to ${HARNESS[c.harness]}`);
      }
      setTimeout(load, 1500);
    },
  });
}

async function commandsFor(harness) {
  if (!state.commands[harness]) {
    const { commands } = await api(`/api/commands?harness=${harness}`);
    state.commands[harness] = commands;
  }
  return state.commands[harness];
}

/** Typing "/" in the reply box lists that agent's own slash commands; tapping one inserts it. */
function slashHelper(c, ta) {
  return slashList(ta, `${HARNESS[c.harness]} commands`, () => commandsFor(c.harness)).list;
}

/**
 * The "/" list under a box: `label` names it for screen readers, `getCommands()` gives [{ name, description }].
 * Typing "/" and letters narrows it; tapping one puts it in the box.
 */
function slashList(ta, label, getCommands) {
  const list = h('div', { class: 'slash-list', role: 'listbox', 'aria-label': label, hidden: true });
  const update = async () => {
    const m = /^\/([\w:-]*)$/.exec(ta.value);
    if (!m) { list.hidden = true; return; }
    let cmds;
    try { cmds = await getCommands(); } catch (e) { list.replaceChildren(h('p', { class: 'note' }, e.message)); list.hidden = false; return; }
    const q = `/${m[1]}`.toLowerCase();
    const hits = cmds.filter((x) => x.name.toLowerCase().startsWith(q)).slice(0, 8);
    list.replaceChildren(...hits.map((x) => h('button', { type: 'button', role: 'option', class: 'slash-item',
      onclick: () => { ta.value = `${x.name} `; list.hidden = true; ta.focus(); } },
    h('b', {}, x.name), h('span', {}, x.description))));
    list.hidden = !hits.length;
  };
  ta.addEventListener('input', update);
  return { list, update };
}

/** The dictation button for a textarea (null when this browser can't dictate here), and whether it can. */
function micFor(ta) {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const canMic = !!SR && window.isSecureContext;
  let rec = null;
  const stopMic = () => rec?.stop();
  const label = h('span', {}, 'Mic');
  const mic = canMic ? h('button', { type: 'button', class: 'mic accent-btn', 'aria-pressed': 'false', 'aria-describedby': 'micNotice' }, icon('mic'), label) : null;
  if (mic) {
    mic.addEventListener('click', () => {
      if (rec) { stopMic(); return; }
      rec = new SR();
      rec.lang = 'en-US';
      rec.interimResults = false;
      rec.continuous = true;
      rec.onresult = (ev) => {
        for (let i = ev.resultIndex; i < ev.results.length; i++) {
          if (ev.results[i].isFinal) ta.value = `${ta.value}${ta.value && !ta.value.endsWith(' ') ? ' ' : ''}${ev.results[i][0].transcript.trim()}`;
        }
      };
      rec.onerror = (ev) => toast(`Browser dictation failed (${ev.error}). You can still type.`);
      rec.onend = () => {
        sheet.removeEventListener('close', stopMic);
        rec = null;
        mic.setAttribute('aria-pressed', 'false');
        label.textContent = 'Mic';
      };
      try { rec.start(); }
      catch { rec = null; toast('Browser dictation could not start. You can still type.'); return; }
      sheet.addEventListener('close', stopMic, { once: true });
      mic.setAttribute('aria-pressed', 'true');
      label.textContent = 'Stop mic';
    });
  }
  return { mic, canMic, stopMic };
}

// Small line icons for the message box's buttons (16px, drawn with the text colour).
const ICONS = {
  image: ['M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z', 'M9 11a2 2 0 1 0 0-4 2 2 0 0 0 0 4z', 'm21 15-5-5L5 21'],
  mic: ['M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z', 'M19 10v2a7 7 0 0 1-14 0v-2', 'M12 19v3'],
  sparkle: ['M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z', 'M19 3v4', 'M21 5h-4'],
  send: ['M22 2 11 13', 'M22 2l-7 20-4-9-9-4z'],
};
function icon(name) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  for (const [k, v] of Object.entries({ class: 'btn-icon', viewBox: '0 0 24 24', width: '16', height: '16', fill: 'none', stroke: 'currentColor',
    'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v);
  for (const d of ICONS[name]) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

function micNote(canMic) {
  if (canMic) return h('p', { class: 'note', id: 'micNotice' },
    'Mic uses browser dictation. Your browser may send audio to Google, Apple, or another speech service. You can type instead.');
  return h('p', { class: 'note' }, window.isSecureContext
    ? 'This browser has no built-in dictation. Use your keyboard mic.'
    : 'Built-in mic needs the HTTPS (Tailscale) address. Your keyboard mic works here.');
}

// ---------- Images on a message ----------
const MAX_IMAGES = 4;
const IMAGE_SIDE = 1600; // longest side after shrinking: phone screenshots stay readable, uploads stay small
const IMAGE_QUALITY = 0.82;

/** A photo or screenshot as a smaller JPEG data: URL (white behind any transparency). */
async function shrinkImage(file) {
  let bitmap;
  try { bitmap = await createImageBitmap(file); } catch { throw new Error(`${file.name || 'That file'} could not be opened as an image.`); }
  const scale = Math.min(1, IMAGE_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  return canvas.toDataURL('image/jpeg', IMAGE_QUALITY);
}

/**
 * The Image button and the thumbnails under a message box. Each image is shrunk and saved on the computer as soon as it
 * is picked, so Review only has ids to send. `start`: images already added (going Back from the review step).
 */
function imagePicker(start = []) {
  const added = [...start]; // [{ id, url }]
  let busy = 0;
  const input = h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true });
  const button = h('button', { type: 'button', class: 'img-add accent-btn', 'aria-label': 'Add an image or screenshot' }, icon('image'), h('span', {}, 'Image'));
  const list = h('div', { class: 'img-list', 'aria-live': 'polite' });
  const draw = () => {
    list.replaceChildren(...added.map((img, i) => h('div', { class: 'img-thumb' },
      h('img', { src: img.url, alt: `Added image ${i + 1}` }),
      h('button', { type: 'button', class: 'img-remove', 'aria-label': `Remove image ${i + 1}`,
        onclick: () => { added.splice(i, 1); draw(); } }, '×'))),
    ...(busy ? [h('p', { class: 'note' }, `Adding ${busy} image${busy > 1 ? 's' : ''}…`)] : []));
    button.disabled = added.length + busy >= MAX_IMAGES;
  };
  button.addEventListener('click', () => input.click());
  input.addEventListener('change', async () => {
    const files = [...input.files].slice(0, MAX_IMAGES - added.length - busy);
    if (input.files.length > files.length) toast(`At most ${MAX_IMAGES} images per message`);
    input.value = '';
    busy += files.length;
    draw();
    await Promise.all(files.map(async (file) => {
      try {
        const url = await shrinkImage(file);
        const { id } = await post('/api/upload', { data: url });
        added.push({ id, url });
      } catch (e) {
        if (e.message !== 'PIN required') toast(`Image not added: ${e.message}`);
      } finally {
        busy -= 1;
        draw();
      }
    }));
  });
  draw();
  return {
    button: h('span', { class: 'img-add-wrap' }, button, input),
    list,
    images: () => [...added],
    busy: () => busy > 0,
  };
}

/** Small read-only thumbnails for a review step. */
const imageThumbs = (images) => (images.length
  ? h('div', { class: 'img-list' }, images.map((img, i) => h('div', { class: 'img-thumb' }, h('img', { src: img.url, alt: `Image ${i + 1}` }))))
  : null);
const withImages = (images) => (images.length ? ` with ${images.length === 1 ? 'an image' : `${images.length} images`}` : '');

// ---------- Settings ----------
const AGE_LABEL = { today: 'Today', '7d': '7 days', '30d': '30 days', all: 'All' };

/** Settings: board defaults, agents (connection, version, restart / re-check), AgentHub restart, PIN. */
// ---------- Settings: sections in order of priority, each one folds open or shut ----------
// Agents (are they working, on or off, models, paths) → Board (what you see) → Suggestions and usage → Projects →
// Phone access → Security → AgentHub (restart). Which sections are open is remembered while the page is open.
const CLAUDE_MODELS = ['sonnet', 'opus', 'haiku'];

/** One folding section of Settings. */
function settingsGroup(id, title, subtitle, ...content) {
  // Which sections are open is remembered on this device; the Agents list starts folded (it used to open by itself, late).
  state.settingsOpen ||= (() => { try { return new Set(JSON.parse(localStorage.getItem('agenthub_settings_open') || '[]')); } catch { return new Set(); } })();
  const d = h('details', { class: 'set-group', open: state.settingsOpen.has(id) },
    h('summary', {}, h('span', { class: 'set-group-title' }, title), h('span', { class: 'set-group-sub' }, subtitle)),
    h('div', { class: 'set-group-body' }, ...content));
  d.addEventListener('toggle', () => {
    if (d.open) state.settingsOpen.add(id); else state.settingsOpen.delete(id);
    try { localStorage.setItem('agenthub_settings_open', JSON.stringify([...state.settingsOpen])); } catch { /* private mode: this visit only */ }
  });
  return d;
}

// ---------- "you are needed" alerts (Settings → Notifications) ----------
// While the page is open: a two-note chime when a chat newly needs you, and the count in the tab title and app badge.
// With the page closed, the server tells you: a Mac notification, Web Push or ntfy (lib/notify.js). Words only: a count.
const CHIME_KEY = 'agenthub_chime';
const chimeOn = () => { try { return localStorage.getItem(CHIME_KEY) !== 'off'; } catch { return true; } };
let audioCtx = null;
// Browsers only let a page make sound after you have touched it once: the first touch wakes the speaker.
document.addEventListener('pointerdown', () => { try { audioCtx ||= new (window.AudioContext || window.webkitAudioContext)(); audioCtx.resume?.(); } catch { /* no audio here */ } }, { once: true, capture: true });
function chime(force = false) {
  if (!force && !chimeOn()) return false;
  try {
    audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    audioCtx.resume?.();
    const t = audioCtx.currentTime;
    for (const [freq, at] of [[880, 0], [1175, 0.17]]) {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t + at);
      gain.gain.exponentialRampToValueAtTime(0.25, t + at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + at + 0.4);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(t + at);
      osc.stop(t + at + 0.45);
    }
    return audioCtx.state === 'running';
  } catch { return false; }
}
const BASE_TITLE = document.title.replace(/^\(\d+\)\s*/, '');
function noticeWaiting(cards) {
  const ids = new Set(cards.filter((c) => (c.status === 'blocked' || c.status === 'review') && !c.closedAt).map((c) => c.id));
  const first = !state.waitingIds; // the first look only learns what is already waiting
  const fresh = [...ids].filter((id) => !state.waitingIds?.has(id));
  state.waitingIds = ids;
  document.title = ids.size ? `(${ids.size}) ${BASE_TITLE}` : BASE_TITLE;
  try { if (ids.size) navigator.setAppBadge?.(ids.size); else navigator.clearAppBadge?.(); } catch { /* no badge here */ }
  if (!first && fresh.length) chime();
}

async function pushState() {
  const ok = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && window.isSecureContext;
  if (!ok) return { ok: false, on: false };
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = await reg?.pushManager.getSubscription();
  return { ok: true, on: !!sub && Notification.permission === 'granted', sub };
}

function notifySettings() {
  const box = h('div', { class: 'devices' }, h('p', { class: 'muted' }, 'Loading…'));
  const draw = async () => {
    let d;
    try { d = await api('/api/notify'); } catch { box.replaceChildren(h('p', { class: 'error' }, 'Could not load the alert settings.')); return; }
    const push = await pushState().catch(() => ({ ok: false, on: false }));
    const post2 = async (body) => { try { return await post('/api/notify', { ...body, confirm: true }); } catch (e) { toast(e.message); return null; } };

    const sound = h('input', { type: 'checkbox', checked: chimeOn() });
    sound.addEventListener('change', () => { try { localStorage.setItem(CHIME_KEY, sound.checked ? 'on' : 'off'); } catch { /* private mode */ } });
    const hear = h('button', { type: 'button', onclick: () => toast(chime(true) ? 'That is the chime.' : 'No sound: touch the page once, check the volume and the silent switch.') }, 'Play the chime');

    const pushBtn = h('button', { type: 'button', class: push.on ? '' : 'primary', disabled: !push.ok }, push.on ? 'Turn off alerts to this device' : 'Turn on alerts to this device');
    pushBtn.addEventListener('click', async () => {
      pushBtn.disabled = true;
      try {
        if (push.on) {
          await post2({ action: 'unsubscribe', endpoint: push.sub.endpoint });
          await push.sub.unsubscribe();
          toast('Alerts to this device are off.');
        } else {
          const perm = await Notification.requestPermission();
          if (perm !== 'granted') throw new Error('Notifications are blocked for this site: allow them in the browser settings, then try again.');
          const reg = await navigator.serviceWorker.register('/sw.js');
          await navigator.serviceWorker.ready;
          const sub = (await reg.pushManager.getSubscription()) || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBuf(d.publicKey) });
          const j = sub.toJSON();
          const ua = navigator.userAgent;
          const name = `${/iPhone|iPad/.test(ua) ? 'iPhone/iPad' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : 'Device'} · ${/Edg\//.test(ua) ? 'Edge' : /Firefox/.test(ua) ? 'Firefox' : /Chrome|CriOS/.test(ua) ? 'Chrome' : 'Safari'}`;
          const r = await post2({ action: 'subscribe', endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth, name });
          if (!r) { await sub.unsubscribe(); throw new Error('The board did not accept this device.'); }
          toast('Alerts to this device are on. Send a test to check.');
        }
      } catch (e) { toast(e.message); }
      draw();
    });

    const macBox = h('input', { type: 'checkbox', checked: d.mac, disabled: !d.fromThisComputer || !d.macAvailable });
    macBox.addEventListener('change', async () => { await post2({ action: 'mac', on: macBox.checked }); draw(); });

    const url = h('input', { type: 'text', class: 'path-input', value: d.ntfy.url, placeholder: 'http://100.64.0.5:2586', 'aria-label': 'ntfy address', disabled: !d.fromThisComputer, autocapitalize: 'off', spellcheck: 'false' });
    const topic = h('input', { type: 'text', class: 'path-input', value: d.ntfy.topic, placeholder: 'a-hard-to-guess-topic', 'aria-label': 'ntfy topic', disabled: !d.fromThisComputer, autocapitalize: 'off', spellcheck: 'false' });
    const ntfyOn = h('input', { type: 'checkbox', checked: d.ntfy.enabled, disabled: !d.fromThisComputer });
    const saveNtfy = h('button', { type: 'button', disabled: !d.fromThisComputer }, 'Save ntfy');
    saveNtfy.addEventListener('click', async () => { if (await post2({ action: 'ntfy', enabled: ntfyOn.checked, url: url.value.trim(), topic: topic.value.trim() })) { toast('Saved.'); draw(); } });

    const out = h('p', { class: 'note', role: 'status', 'aria-live': 'polite' });
    const test = h('button', { type: 'button', class: 'primary' }, 'Send a test alert');
    test.addEventListener('click', async () => {
      test.disabled = true;
      out.textContent = 'Sending…';
      const r = await post2({ action: 'test' });
      const lines = r ? Object.entries(r.results || {}).map(([k, v]) => `${k.replace(/^push:/, 'push to ')}: ${v}`) : [];
      out.textContent = r ? (lines.length ? lines.join(' · ') : 'Nothing is switched on to send to. Turn on a channel above.') : '';
      test.disabled = false;
    });

    box.replaceChildren(
      h('p', { class: 'note' }, 'Every alert says only how many are waiting on you ("2 waiting on you"). Never a title, a path or anything an agent said.'),
      h('h3', {}, 'On this device'),
      h('label', { class: 'radio' }, sound, h('span', {}, 'Play a chime when something new needs you (while AgentHub is open here). The tab title and app badge also show the count.')), hear,
      push.ok
        ? h('p', { class: 'note' }, 'Alerts to this device work with AgentHub closed, with the device\'s own notification sound. They are delivered through your browser maker\'s push service (Apple, Google, Mozilla or Microsoft), which sees that an alert was sent, never what it says.')
        : h('p', { class: 'note' }, 'Alerts to this device need AgentHub opened at its HTTPS address (Tailscale “…ts.net”) or localhost. On an iPhone or iPad, first add AgentHub to the Home Screen (Share → Add to Home Screen) and open it from there.'),
      pushBtn,
      h('h3', {}, 'On the computer AgentHub runs on'),
      h('label', { class: 'radio' }, macBox, h('span', {}, d.macAvailable ? 'A Mac notification with a chime, even with no browser open' : 'Mac notifications are only available when AgentHub runs on a Mac')),
      h('h3', {}, 'Your own ntfy server (optional)'),
      h('p', { class: 'note' }, 'Sends the same words to a topic on an ntfy server you run, so the ntfy app on your phone makes the sound. Anyone who knows the topic can read the alerts: keep it secret.'),
      h('label', { class: 'field' }, h('span', {}, 'Address'), url), h('label', { class: 'field' }, h('span', {}, 'Topic'), topic),
      h('label', { class: 'radio' }, ntfyOn, h('span', {}, 'Send alerts to ntfy')), saveNtfy,
      d.fromThisComputer ? null : h('p', { class: 'note' }, 'The Mac alert and ntfy are set on the computer AgentHub runs on.'),
      h('h3', {}, `Devices getting alerts: ${d.devices.length}`),
      ...d.devices.map((x) => h('p', { class: 'note' }, x.name)),
      test, out);
  };
  draw();
  return box;
}

// ---------- passkeys and strict sessions ----------
function sessionSettings() {
  const box = h('div', { class: 'devices' }, h('p', { class: 'muted' }, 'Loading…'));
  const draw = async () => {
    let d;
    try { d = await api('/api/session'); } catch { box.replaceChildren(h('p', { class: 'error' }, 'Could not load the session settings.')); return; }
    const canKey = !!window.PublicKeyCredential && window.isSecureContext;
    const name = h('input', { type: 'text', class: 'path-input', maxlength: '40', value: 'This device', 'aria-label': 'Name for this passkey' });
    const add = h('button', { type: 'button', class: 'primary', disabled: !canKey }, 'Set up Face ID / Touch ID here');
    const pinBox = h('input', { type: 'password', inputmode: 'numeric', autocomplete: 'current-password', class: 'path-input', 'aria-label': 'Your PIN, to set up a passkey', placeholder: 'Your PIN' });
    add.addEventListener('click', async () => {
      add.disabled = true;
      try {
        const o = await post('/api/webauthn/register-options', { pin: pinBox.value });
        pinBox.value = '';
        const cred = await navigator.credentials.create({ publicKey: {
          challenge: b64uToBuf(o.challenge), rp: { name: 'AgentHub', id: o.rpId }, user: { id: b64uToBuf(o.user), name: 'agenthub', displayName: 'AgentHub' },
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }], attestation: 'none', timeout: 60000,
          authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'preferred' },
          excludeCredentials: o.exclude.map((id) => ({ type: 'public-key', id: b64uToBuf(id) })) } });
        await post('/api/webauthn/register', { clientDataJSON: bufToB64u(cred.response.clientDataJSON), attestationObject: bufToB64u(cred.response.attestationObject), name: name.value.trim() });
        toast('Set up. Next time you can unlock with this device.');
      } catch (e) {
        toast(e.name === 'NotAllowedError' ? 'Not set up: it was cancelled.' : e.message);
      }
      draw();
    });
    const keys = d.passkeys.map((k) => h('div', { class: 'device' },
      h('span', {}, `${k.name}${k.here ? '' : ' · set up at another address'}`),
      h('span', { class: 'note' }, k.lastUsed ? `last used ${new Date(k.lastUsed).toLocaleDateString()}` : 'not used yet'),
      h('button', { type: 'button', class: 'danger', onclick: () => openSheet('Remove a passkey', confirmStep({
        intro: `This removes “${k.name}”. You can still unlock with the PIN.`, label: 'Remove', tone: 'danger', back: () => openSettings(),
        act: async () => { await post('/api/session', { action: 'remove', id: k.id, confirm: true }); sheet.close(); toast('Removed.'); },
      })) }, 'Remove…')));
    const mode = h('select', { 'aria-label': 'How long a login lasts' },
      h('option', { value: 'legacy', selected: d.mode === 'legacy' }, 'Standard: stay logged in on this device for a year'),
      h('option', { value: 'strict', selected: d.mode === 'strict' }, 'Strict: locks itself; unlock with Face ID, Touch ID or the PIN'));
    mode.disabled = d.mode === 'strict' && !d.fromThisComputer;
    mode.addEventListener('change', () => {
      const next = mode.value;
      openSheet('Logins', confirmStep({
        intro: next === 'strict'
          ? 'Every device is signed out, this one included, and logs in again. From then on a login lives only in this program\'s memory (restarting AgentHub locks everything), the page keeps its key in memory only, and AgentHub locks after it sits idle or out of sight. Unlock with Face ID, Touch ID or the PIN.'
          : 'Every device is signed out and logs in again, then stays logged in for a year, as before.',
        label: 'Switch and sign in again',
        back: () => openSettings(),
        act: async () => {
          const r = await post('/api/session', { action: 'mode', mode: next, confirm: true });
          state.strict = r.session === 'strict';
          state.token = r.token || '';
          storeToken(state.token);
          armIdle();
          sheet.close();
          toast(next === 'strict' ? 'Strict sessions are on.' : 'Back to year-long logins.');
        },
      }));
      mode.value = d.mode;
    });
    const idle = h('select', { 'aria-label': 'Lock after sitting idle', disabled: !d.fromThisComputer }, d.idleChoices.map((m) => h('option', { value: String(m), selected: m === d.idleMinutes }, m === 60 ? '1 hour' : `${m} minute${m > 1 ? 's' : ''}`)));
    idle.addEventListener('change', async () => {
      try { await post('/api/session', { action: 'idle', minutes: Number(idle.value), confirm: true }); state.idleMinutes = Number(idle.value); armIdle(); toast('Saved.'); } catch (e) { toast(e.message); }
    });
    box.replaceChildren(
      h('p', { class: 'muted' }, 'Unlock with Face ID or Touch ID'),
      canKey
        ? h('p', { class: 'note' }, `Works at this address only (${d.rpId}). It needs the HTTPS address (Tailscale “…ts.net”) or localhost, not a plain number address.`)
        : h('p', { class: 'note' }, 'This page can\'t use Face ID or Touch ID here: open AgentHub at its Tailscale HTTPS address (…ts.net) or at localhost.'),
      ...keys,
      d.passkeys.length ? null : h('p', { class: 'note' }, 'No passkey is set up yet.'),
      h('label', { class: 'field' }, h('span', {}, 'Name'), name), h('label', { class: 'field' }, h('span', {}, 'PIN (asked again so a stolen login cannot add one)'), pinBox), add,
      h('label', { class: 'field' }, h('span', {}, 'Logins'), mode),
      d.mode === 'strict' && !d.fromThisComputer ? h('p', { class: 'note' }, 'Going back to year-long logins is done on the computer AgentHub runs on.') : null,
      h('label', { class: 'field' }, h('span', {}, 'Lock after sitting idle'), idle),
      d.fromThisComputer ? null : h('p', { class: 'note' }, 'The idle time is set on the computer AgentHub runs on.'),
      d.mode === 'strict' ? h('button', { type: 'button', onclick: () => { sheet.close(); lockNow('AgentHub is locked.'); } }, 'Lock now') : null);
  };
  draw();
  return box;
}

// ---------- trusted devices ----------
const MODE_TEXT = {
  off: 'Off: the PIN is enough on any device (how AgentHub has always worked).',
  warn: 'Warn: a device AgentHub does not know can still log in with the PIN, and it is written to the log.',
  enforce: 'On: a new device needs your yes on this computer after the PIN. Devices you approved stay approved when you change the PIN.',
};

/** Ask the board who is trusted and who is waiting; remembers whether this computer should watch for requests. */
async function checkDevices() {
  try {
    const d = await api('/api/devices');
    state.devicePoll = d.mode === 'enforce' && d.fromThisComputer;
    return d;
  } catch { return null; }
}

function deviceSettings() {
  const box = h('div', { class: 'devices' }, h('p', { class: 'muted' }, 'Loading…'));
  const draw = async () => {
    const d = await checkDevices();
    if (!d) { box.replaceChildren(h('p', { class: 'error' }, 'Could not load the devices.')); return; }
    const here = d.fromThisComputer;
    const mode = h('select', { 'aria-label': 'Device trust', disabled: !here }, ['off', 'warn', 'enforce'].map((m) => h('option', { value: m, selected: m === d.mode }, { off: 'Off', warn: 'Warn', enforce: 'On (approve new devices)' }[m])));
    const note = h('p', { class: 'note' }, MODE_TEXT[d.mode]);
    mode.addEventListener('change', () => {
      const next = mode.value;
      openSheet('Trusted devices', confirmStep({
        intro: next === 'enforce'
          ? 'Every other device is signed out. Next time each logs in with the PIN, it waits until you say yes here on this computer. This computer stays logged in. If you get locked out, run npm run devices-reset in Terminal on this computer.'
          : next === 'warn' ? 'Devices AgentHub does not know can still log in, and each one is written to the log.' : 'Any device with the PIN can log in again.',
        label: 'Save',
        back: () => openSettings(),
        act: async () => {
          const r = await post('/api/devices', { action: 'mode', mode: next, device: deviceIdentity(), confirm: true });
          if (r.token) { state.token = r.token; storeToken(r.token); }
          sheet.close();
          toast(`Device trust: ${next === 'enforce' ? 'on' : next}`);
        },
      }));
      mode.value = d.mode;
    });
    const decide = async (action, extra) => {
      try { await post('/api/devices', { action, ...extra, confirm: true }); } catch (e) { toast(e.message); }
      draw();
    };
    const waiting = d.waiting.map((w) => h('div', { class: 'device waiting' },
      h('p', {}, h('b', {}, 'A new device is asking to log in: '), `${w.name}${w.where ? ` (${w.where})` : ''}`),
      h('p', { class: 'fingerprint' }, w.words),
      h('p', { class: 'note' }, 'Approve only if this device shows the same words. If you are not logging in anywhere right now, reject it.'),
      h('div', { class: 'row' }, h('button', { type: 'button', onclick: () => decide('reject', { pairId: w.pairId }) }, 'Reject'), h('button', { type: 'button', class: 'primary', onclick: () => decide('approve', { pairId: w.pairId }) }, 'Approve'))));
    const list = d.devices.map((x) => h('div', { class: 'device' },
      h('span', {}, `${x.name}${x.id === d.thisDevice ? ' · this device' : ''}`),
      h('span', { class: 'note' }, x.lastSeen ? `last used ${new Date(x.lastSeen).toLocaleDateString()}` : ''),
      here ? h('button', { type: 'button', class: 'danger', onclick: () => openSheet('Revoke a device', confirmStep({
        intro: `This signs ${x.name} out and makes it ask for your approval again.`, label: 'Revoke', tone: 'danger', back: () => openSettings(),
        act: async () => { await post('/api/devices', { action: 'revoke', id: x.id, confirm: true }); sheet.close(); toast('Revoked.'); },
      })) }, 'Revoke…') : null));
    box.replaceChildren(
      h('label', { class: 'field' }, h('span', {}, 'Device trust'), mode), note,
      here ? null : h('p', { class: 'note' }, 'Approving and revoking devices is done on the computer AgentHub runs on.'),
      ...waiting,
      d.devices.length ? h('p', { class: 'muted' }, 'Trusted devices') : h('p', { class: 'muted' }, 'No devices are trusted yet. They are added when you approve one, or when this computer logs in with device trust on.'),
      ...list);
  };
  draw();
  return box;
}

// A new device waiting for a yes: tell the person at the computer, once per request, wherever they are in the app.
const toldAbout = new Set();
setInterval(async () => {
  if (!state.devicePoll || document.hidden || $('login').open) return;
  const d = await checkDevices();
  const fresh = d?.waiting?.filter((w) => !toldAbout.has(w.pairId)) || [];
  fresh.forEach((w) => toldAbout.add(w.pairId));
  if (fresh.length) toast('A new device is asking to log in. Open Settings → Trusted devices.', 15000);
}, 8000);

/** A part of Settings that fills itself once the setup (and anything else it needs) has loaded. */

function settingsPart(cls, promise, fill) {
  const box = h('div', { class: cls }, h('p', { class: 'muted' }, 'Loading…'));
  promise.then((data) => fill(box, data)).catch((e) => box.replaceChildren(h('p', { class: 'error' }, e.message)));
  return box;
}

/** Show the value only to the page that just issued it. Never save it with the board's login. */
function wakeSettings(on, local) {
  const change = (enable) => {
    const label = !enable ? 'Revoke wake token' : on ? 'Replace wake token' : 'Create wake token';
    const intro = !enable ? 'Anything using this token will lose access immediately.'
      : (on ? 'The old token will stop working immediately. ' : '') + 'Anyone with the new token can check how many chats are waiting, even when the board is locked.';
    const step = confirmStep({
      intro, label, tone: on ? 'danger' : '', back: () => openSettings(),
      act: async () => {
        const { wakeToken } = await post('/api/setup', { changes: { features: { wakeToken: enable } }, confirm: true });
        if (!sheet.open || !step.isConnected || $('login').open) return;
        if (!enable) { sheet.close(); toast('Wake token revoked.'); return; }
        const field = h('textarea', { readonly: true, rows: '2', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Wake token' });
        field.value = wakeToken;
        field.addEventListener('click', () => field.select());
        sheet.addEventListener('close', () => { field.value = ''; }, { once: true });
        openSheet('Your wake token',
          h('p', {}, 'Copy this token now and keep it private. It is shown only once. If you lose it, replace it in Settings.'),
          field, h('p', { class: 'note' }, 'Use it as a Bearer token for GET /api/wake. Keep it out of URLs.'),
          h('button', { type: 'button', class: 'primary', onclick: () => sheet.close() }, 'Done'));
        field.select();
      },
    });
    openSheet(label, step);
  };
  return h('div', { class: 'feature-block' },
    h('div', {},
      h('strong', {}, on ? 'Wake token · On' : 'Wake token · Off'),
      h('p', { class: 'note' }, 'An alert app can check the number of waiting chats. It cannot read chats, open the board or approve anything.')),
    local ? h('div', { class: 'row' },
      h('button', { type: 'button', onclick: () => change(true) }, on ? 'Replace wake token…' : 'Create wake token…'),
      on ? h('button', { type: 'button', class: 'danger', onclick: () => change(false) }, 'Revoke wake token…') : null) : null);
}

/** Optional features are visible everywhere. Only the computer running AgentHub can change them. */
function featureSettings(setupP) {
  return settingsPart('feature-settings', setupP, (box, s) => {
    const { wakeToken, ...switches } = s.features || {};
    const rows = Object.entries(switches).map(([name, on]) => ({
      name, on,
      label: name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[-_]+/g, ' ').replace(/^./, (c) => c.toUpperCase()),
      input: h('input', { type: 'checkbox', checked: on, disabled: !s.fromThisComputer, 'aria-labelledby': `feature-${name}` }),
    }));
    const controls = h('div', { class: 'feature-block' });
    box.replaceChildren();
    if (!s.fromThisComputer) box.append(computerOnlyNote());
    if (rows.length) box.append(controls);
    if (!state.demo) box.append(wakeSettings(wakeToken, s.fromThisComputer));
    if (!rows.length) return;
    const save = h('button', { type: 'button', class: 'primary' }, 'Save features…');
    save.addEventListener('click', () => {
      const changed = rows.filter((r) => r.input.checked !== r.on);
      if (!changed.length) { toast('Nothing changed'); return; }
      const features = Object.fromEntries(changed.map((r) => [r.name, r.input.checked]));
      const summary = changed.map((r) => `${r.label} ${r.input.checked ? 'on' : 'off'}`).join(', ');
      saveSetupChanges('Save features', { features }, `This switches ${summary}`);
    });
    for (const r of rows) {
      controls.append(h('label', { class: 'set-toggle' }, r.input,
        h('strong', { id: `feature-${r.name}` }, r.label)));
    }
    if (s.fromThisComputer) controls.append(save);
  });
}

/**
 * Agents: each agent on one row: on or off, its light and version (and an update when there is one), the model New
 * chat starts it with, its paths, and Restart gateway or Re-check. Detect and Add a Claude account sit on top.
 * Default models and paths can only be changed on the computer AgentHub runs on (the server checks).
 */
function agentsSettings(setupP) {
  const versionsP = api('/api/versions').catch(() => ({}));
  // The rows draw as soon as the setup is here. Versions come from slow commands, so they fill reserved spots afterwards:
  // nothing is inserted later and nothing below moves.
  return settingsPart('agent-settings', setupP, (box, s) => {
    const local = s.fromThisComputer;
    const lateSpots = [];
    const lanes = state.data?.lanes || {};
    const rows = s.agents.map((a) => {
      const lane = lanes[a.key];
      const on = h('input', { type: 'checkbox', checked: a.enabled, 'aria-label': `${a.label} on` });
      const hasModel = a.kind === 'claude' || a.kind === 'codex';
      const model = hasModel ? h('input', { type: 'text', class: 'model-input', value: a.model, disabled: !local, spellcheck: 'false', autocapitalize: 'off',
        placeholder: 'Its own default', 'aria-label': `${a.label}: default model for New chat`, ...(a.kind === 'claude' ? { list: 'claude-models' } : {}) }) : null;
      const check = !lane || state.demo ? null : lane.canRestart
        ? h('button', { type: 'button', class: 'ghost', onclick: () => openRestart(a.key) }, 'Restart gateway…')
        : h('button', { type: 'button', class: 'ghost', onclick: async (ev) => {
          ev.target.disabled = true;
          try { const { output } = await post('/api/lane', { lane: a.key, action: 'check', confirm: true }); toast(output); } catch (e) { toast(e.message); }
          ev.target.disabled = false;
          load();
        } }, 'Re-check');
      const versionSpot = h('span', { class: 'set-version' });
      const extraSpot = h('div', { class: 'set-extra' });
      lateSpots.push({ key: a.key, versionSpot, extraSpot });
      // A switch alone cannot connect a missing CLI. Keep setup available while the lane is off.
      const needsMuse = a.kind === 'muse' && !a.enabled && !a.commandFound;
      const row = h('div', { class: `set-agent${a.enabled || a.kind === 'muse' ? '' : ' off'}` },
        h('div', { class: 'set-agent-head' },
          agentIcon(a.key, 'agent-icon', { kind: a.kind, command: a.paths.command, name: a.label }),
          h('b', {}, a.label),
          lane ? reading(a.key)
            : h('span', { class: 'muted' }, a.enabled ? 'starts after saving' : 'off'),
          versionSpot,
          needsMuse ? null : h('label', { class: 'set-switch', title: a.enabled ? 'Switch off' : 'Switch on' }, on, h('span', {}, 'On'))),
        a.enabled ? [
          extraSpot,
          h('div', { class: 'agent-set-right' },
            hasModel ? h('label', { class: 'model-field' }, h('span', {}, 'New chat model'), model) : null,
            h('button', { type: 'button', class: 'ghost', onclick: () => openAgentPaths(s, a) }, a.kind === 'claude' || a.kind === 'acp' ? 'Edit…' : a.kind === 'slack' ? 'Agents, token and channels…' : a.kind === 'muse' && local ? 'Check setup…' : 'Paths…'),
            check),
          // Slack is set up here even while it is off: storing its token is what switches it on.
        ] : a.kind === 'slack' ? h('div', { class: 'agent-set-right' },
          h('button', { type: 'button', class: 'ghost', onclick: () => openAgentPaths(s, a) }, 'Set up…'))
          : a.kind === 'muse' ? museSetupRow(s, a) : null);
      return { a, on, model, row };
    });
    const save = h('button', { type: 'button', class: 'primary' }, 'Save agent changes…');
    save.addEventListener('click', () => {
      // Only what changed goes, so a phone saving its switches never touches a default model.
      const changes = {};
      const claude = [];
      const acp = [];
      for (const { a, on, model } of rows) {
        const c = {};
        if (on.checked !== a.enabled) c.enabled = on.checked;
        if (model && local && model.value.trim() !== a.model) c.model = model.value.trim();
        if (!Object.keys(c).length) continue;
        if (a.kind === 'claude') claude.push({ id: a.key, ...c });
        else if (a.kind === 'acp') acp.push({ id: a.key, ...c });
        else (changes.agents ||= {})[a.key] = c;
      }
      if (claude.length) (changes.agents ||= {}).claude = claude;
      if (acp.length) (changes.agents ||= {}).acp = acp;
      if (!Object.keys(changes).length) { toast('Nothing changed'); return; }
      saveSetupChanges('Save agent changes', changes, 'This saves the agent changes');
    });
    box.replaceChildren(
      h('datalist', { id: 'claude-models' }, CLAUDE_MODELS.map((m) => h('option', { value: m }))),
      h('div', { class: 'row set-actions' },
        h('button', { type: 'button', class: 'ghost', onclick: () => openWelcome() }, 'Setup guide…'),
        h('button', { type: 'button', class: 'ghost', onclick: () => openDetect() }, 'Detect agents…'),
        local ? h('button', { type: 'button', class: 'ghost', onclick: () => openAddAgent(s) }, 'Add an agent…') : null),
      ...rows.map((r) => r.row),
      h('p', { class: 'note' }, `Switching an agent off takes it off the board on every device; its chats are not touched. The New chat model is used when the board starts a chat (empty: the agent's own default; /model still changes it inside a chat).${local ? '' : ' Models and paths can only be changed on the computer AgentHub runs on.'}`),
      save);
    versionsP.then((versions) => {
      for (const { key, versionSpot, extraSpot } of lateSpots) {
        const v = versions[key] || {};
        versionSpot.textContent = v.version ? `v${v.version}` : '';
        extraSpot.replaceChildren(
          ...(v.updateAvailable === true ? [h('p', { class: 'set-update' }, 'Update available. On the computer, run: ', h('code', {}, v.updateCommand),
            h('button', { type: 'button', class: 'ghost copy', onclick: () => navigator.clipboard?.writeText(v.updateCommand).then(() => toast('Copied')).catch(() => toast('Copy not available here')) }, 'Copy'))] : []),
          ...(v.note ? [h('p', { class: 'note' }, v.note)] : []));
      }
    });
  });
}

/** Suggestions and usage: which Claude account and model write suggested replies, and the usage rings. */
function suggestSettings(setupP) {
  return settingsPart('agent-settings', setupP, (box, s) => {
    const claude = s.agents.filter((a) => a.kind === 'claude');
    const missing = s.suggest.agent && !claude.some((a) => a.key === s.suggest.agent);
    const sugAgent = h('select', { 'aria-label': 'Suggested replies are written by' },
      h('option', { value: '', selected: !s.suggest.agent }, "The chat's own Claude account"),
      missing ? h('option', { value: s.suggest.agent, selected: true, disabled: true }, `${s.suggest.agent} (unavailable)`) : null,
      claude.map((a) => h('option', { value: a.key, selected: s.suggest.agent === a.key }, a.enabled ? a.label : `${a.label} (off)`)));
    const sugModel = h('input', { type: 'text', class: 'model-input', value: s.suggest.model, list: 'claude-models', spellcheck: 'false', autocapitalize: 'off', 'aria-label': 'Suggested replies model' });
    const rings = h('input', { type: 'checkbox', checked: s.usage.rings });
    const save = h('button', { type: 'button', class: 'primary' }, 'Save…');
    save.addEventListener('click', () => {
      const changes = {};
      const suggest = {};
      if (sugAgent.value !== s.suggest.agent) suggest.agent = sugAgent.value;
      if (sugModel.value.trim() !== s.suggest.model) suggest.model = sugModel.value.trim();
      if (Object.keys(suggest).length) changes.suggest = suggest;
      if (rings.checked !== s.usage.rings) changes.usage = { rings: rings.checked };
      if (!Object.keys(changes).length) { toast('Nothing changed'); return; }
      saveSetupChanges('Save suggestions and usage', changes, 'This saves these settings');
    });
    box.replaceChildren(
      h('datalist', { id: 'suggest-models' }, CLAUDE_MODELS.map((m) => h('option', { value: m }))),
      h('h4', {}, 'Suggested replies'),
      h('p', { class: 'note' }, 'Pressing Suggest sends your draft and relevant chat text to Claude Code on its normal plan. If the account is unavailable, drafting stops.'),
      h('label', { class: 'nc-field' }, h('span', {}, 'Written by'), sugAgent),
      h('p', { class: 'note' }, `With the chat’s own account selected, chats without a Claude owner use ${claude[0]?.label || 'the first configured account'}.`),
      h('label', { class: 'nc-field' }, h('span', {}, 'Model'), sugModel),
      h('h4', {}, 'Plan usage'),
      h('label', { class: 'set-toggle' }, rings, h('span', {}, 'Show usage rings on Claude and Codex buttons')),
      save);
    sugModel.setAttribute('list', 'suggest-models');
  });
}

/**
 * Detect (step C3): what AgentHub finds on this computer, as proposals to tick. It fills in what is missing or broken,
 * never replaces a path that works and never switches on an agent it did not find. Applying is for this computer only.
 */
async function openDetect() {
  openSheet('Detect agents', h('p', { class: 'muted' }, 'Looking on this computer…'));
  let d;
  try { d = await api('/api/detect'); } catch (e) { openSheet('Detect agents', h('p', { class: 'error' }, e.message)); return; }
  const up = (yes, what) => h('li', {}, `${what}: ${yes ? 'answering' : 'not answering'}`);
  const status = h('ul', { class: 'detect-status' }, up(d.running.hermes, 'Hermes dashboard'), up(d.running.openclaw, 'OpenClaw gateway'));
  if (!d.items.length) {
    openSheet('Detect agents', h('p', {}, 'Every agent in your setup was found, and every path works. Nothing to change.'), status,
      h('button', { type: 'button', onclick: () => openSettings() }, 'Back'));
    return;
  }
  const boxes = d.items.map((i) => ({ i, box: h('input', { type: 'checkbox', checked: i.suggested, disabled: !d.fromThisComputer }) }));
  const use = h('button', { type: 'button', class: 'primary', disabled: !d.fromThisComputer }, 'Use the ticked ones…');
  use.addEventListener('click', () => {
    const ids = boxes.filter((b) => b.box.checked).map((b) => b.i.id);
    if (!ids.length) { toast('Tick at least one'); return; }
    openSheet('Detect agents', confirmStep({
      intro: `This saves ${ids.length === 1 ? 'that change' : `those ${ids.length} changes`} to your setup and restarts AgentHub. The page reconnects by itself in a few seconds.`,
      preview: boxes.filter((b) => b.box.checked).map((b) => `• ${b.i.label}: ${b.i.detail}`).join('\n'),
      label: 'Save and restart',
      back: () => openDetect(),
      act: async () => {
        afterSave(await post('/api/detect', { ids, confirm: true }), 'Saved.');
      },
    }));
  });
  openSheet('Detect agents',
    h('p', { class: 'muted' }, 'What AgentHub found that differs from your setup. Ticked ones are what it suggests; nothing changes until you save.'),
    d.fromThisComputer ? null : computerOnlyNote(),
    h('div', { class: 'detect-list' }, boxes.map(({ i, box }) => h('label', { class: 'set-toggle detect-item' }, box,
      h('span', {}, h('b', {}, i.label), h('br'), h('span', { class: 'muted' }, i.detail))))),
    status,
    h('div', { class: 'row' }, h('button', { type: 'button', onclick: () => openSettings() }, 'Back'), use));
}

// ---------- Settings → Projects (step C4) ----------
// How chats group into projects: every folder in the projects folder is a project by itself, unless it is put in a
// group (several folders, and Hermes kanban boards, shown as one project, in the order here) or left out. Groups and
// what is left out can be changed from any device; the projects folder itself only on the computer.
function projectSettings(setupP) {
  return settingsPart('project-settings', setupP, projectSettingsForm);
}

function projectSettingsForm(box, s) {
  const p = s.projects;
  const groups = p.groups.map((g) => ({ label: g.label, folders: [...g.folders], kanbanBoards: [...(g.kanbanBoards || [])] }));
  const ignore = new Set(p.ignore);
  const root = pathInput(p.root, 'Projects folder', '~/projects', s.fromThisComputer);
  const chip = (name, on, onToggle, note = '') => h('button', { type: 'button', class: `pick-chip${on ? ' on' : ''}`, 'aria-pressed': String(on), title: note || name, onclick: onToggle }, name);
  // Folders and boards that are named in the setup but no longer exist still show, so they can be taken out.
  const allFolders = [...new Set([...p.found, ...groups.flatMap((g) => g.folders), ...ignore])];
  const allBoards = [...new Set([...p.boards, ...groups.flatMap((g) => g.kanbanBoards)])];
  const groupOf = (f) => groups.find((g) => g.folders.includes(f));

  const draw = () => {
    const cards = groups.map((g, i) => {
      const name = h('input', { type: 'text', class: 'path-input name-input', value: g.label, placeholder: 'Project name', 'aria-label': 'Project name' });
      name.addEventListener('input', () => { g.label = name.value; });
      const folders = allFolders.filter((f) => !ignore.has(f)).map((f) => {
        const other = groupOf(f);
        if (other && other !== g) return null; // in another group
        const on = g.folders.includes(f);
        return chip(f, on, () => { g.folders = on ? g.folders.filter((x) => x !== f) : [...g.folders, f]; draw(); }, p.found.includes(f) ? '' : 'This folder no longer exists');
      });
      const boards = allBoards.map((b) => {
        const on = g.kanbanBoards.includes(b);
        return chip(b, on, () => { g.kanbanBoards = on ? g.kanbanBoards.filter((x) => x !== b) : [...g.kanbanBoards, b]; draw(); });
      });
      const move = (d) => { const j = i + d; if (j < 0 || j >= groups.length) return; [groups[i], groups[j]] = [groups[j], groups[i]]; draw(); };
      return h('div', { class: 'project-group' },
        h('div', { class: 'project-group-head' }, name,
          h('button', { type: 'button', class: 'ghost', 'aria-label': 'Move up', disabled: i === 0, onclick: () => move(-1) }, '↑'),
          h('button', { type: 'button', class: 'ghost', 'aria-label': 'Move down', disabled: i === groups.length - 1, onclick: () => move(1) }, '↓'),
          h('button', { type: 'button', class: 'ghost', 'aria-label': `Remove ${g.label || 'this project'}`, onclick: () => { groups.splice(i, 1); draw(); } }, '✕')),
        h('div', { class: 'pick-chips' }, folders),
        allBoards.length ? [h('p', { class: 'note' }, 'Hermes kanban boards'), h('div', { class: 'pick-chips' }, boards)] : null);
    });
    const leftOut = allFolders.filter((f) => !groupOf(f)).map((f) => chip(f, ignore.has(f), () => { if (ignore.has(f)) ignore.delete(f); else ignore.add(f); draw(); }));
    const save = h('button', { type: 'button', class: 'primary' }, 'Save projects…');
    save.addEventListener('click', () => {
      const changes = { projects: { groups: groups.map((g) => ({ label: g.label.trim(), folders: g.folders, kanbanBoards: g.kanbanBoards })), ignore: [...ignore] } };
      if (s.fromThisComputer && root.value.trim() !== p.root) changes.projects.root = root.value.trim();
      saveSetupChanges('Save projects', changes, 'This saves how chats group into projects');
    });
    box.replaceChildren(
      h('label', { class: 'nc-field' }, h('span', {}, 'Projects folder'), root),
      h('p', { class: 'note' }, `${p.found.length} folders in it. Each one is a project by itself unless it is in a group below or left out.${s.fromThisComputer ? '' : ' The folder itself can only be changed on the computer AgentHub runs on.'}`),
      h('h4', {}, 'Groups (shown first, in this order)'),
      ...cards,
      h('button', { type: 'button', onclick: () => { groups.push({ label: '', folders: [], kanbanBoards: [] }); draw(); } }, 'Add a project group'),
      h('h4', {}, 'Left out of the board'),
      h('div', { class: 'pick-chips' }, leftOut.length ? leftOut : h('span', { class: 'muted' }, 'Every folder is in a group.')),
      save);
  };
  draw();
}

// ---------- Settings → Phone access (step C5) ----------
// Where AgentHub can be opened right now, how to reach it from a phone (Tailscale), and, on this computer only, home
// Wi-Fi and extra private addresses. Never the open internet.
function phoneAccessSettings(setupP) {
  return settingsPart('access-settings', setupP, phoneAccessForm);
}

function phoneAccessForm(box, s) {
  const a = s.access;
  const local = s.fromThisComputer;
  const serveCmd = `tailscale serve --bg --https=4443 ${a.port}`;
  const copy = (text) => h('button', { type: 'button', class: 'ghost copy', onclick: () => navigator.clipboard?.writeText(text).then(() => toast('Copied')).catch(() => toast('Copy not available here')) }, 'Copy');
  const reach = h('ul', { class: 'reach-list' }, a.reach.map((r) => h('li', {},
    h('span', { class: 'reach-kind' }, r.kind), h('a', { href: r.url, target: '_blank', rel: 'noopener' }, r.url), copy(r.url),
    r.note ? h('span', { class: 'muted reach-note' }, r.note) : null)));
  const wifi = h('input', { type: 'checkbox', checked: a.homeWifi || a.lanForced, disabled: !local || a.lanForced });
  const saved = new Set(a.extraAddresses);
  const options = [...new Map([...a.candidates.map((c) => [c.address, c.iface]), ...a.extraAddresses.map((x) => [x, a.candidates.find((c) => c.address === x)?.iface || 'not on this computer now'])])];
  const extras = options.map(([addr, iface]) => ({ addr, box: h('input', { type: 'checkbox', checked: saved.has(addr), disabled: !local }), iface }));
  const save = h('button', { type: 'button', class: 'primary', disabled: !local }, 'Save phone access…');
  save.addEventListener('click', () => {
    const access = {};
    if (!a.lanForced && wifi.checked !== a.homeWifi) access.homeWifi = wifi.checked;
    const picked = extras.filter((x) => x.box.checked).map((x) => x.addr);
    if (picked.join() !== a.extraAddresses.join()) access.extraAddresses = picked;
    if (!Object.keys(access).length) { toast('Nothing changed'); return; }
    saveSetupChanges('Save phone access', { access }, 'This saves how AgentHub can be reached');
  });
  box.replaceChildren(
    h('p', { class: 'muted' }, 'Open AgentHub at:'),
    reach,
    h('h4', {}, 'From your phone, anywhere: Tailscale'),
    h('ol', { class: 'steps' },
      h('li', {}, 'Install Tailscale on this computer and on your phone, signed in to the same account.'),
      h('li', {}, 'On your phone, open the Tailscale address above.'),
      a.reach.some((r) => r.kind === 'Tailscale HTTPS')
        ? h('li', {}, 'HTTPS (needed for the mic) is already set up: use the Tailscale HTTPS address above.')
        : h('li', {}, 'For HTTPS (needed for the mic), run this once on this computer: ', h('code', {}, serveCmd), copy(serveCmd),
          h('span', { class: 'muted' }, ' It uses port 4443, so nothing you already share on Tailscale is replaced.'))),
    h('p', { class: 'note warn' }, 'Never open AgentHub to the internet: no port forwarding, no public tunnels. Anyone who reaches it can try your PIN, and the board can act on your agents.'),
    h('h4', {}, 'Home Wi-Fi'),
    h('label', { class: 'set-toggle' }, wifi, h('span', {}, 'Also open it on this home network (plain HTTP)')),
    h('p', { class: 'note' }, a.lanForced ? 'Switched on outside Settings (AGENTHUB_LAN=1), which wins over this switch.'
      : 'Plain HTTP: your PIN and login travel unencrypted on the network, and the mic won\'t work. Only on a network you trust; Tailscale is safer.'),
    h('h4', {}, 'Extra addresses'),
    extras.length ? h('div', { class: 'detect-list' }, extras.map((x) => h('label', { class: 'set-toggle' }, x.box, h('span', {}, `${x.addr} `, h('span', { class: 'muted' }, `(${x.iface})`)))))
      : h('p', { class: 'muted' }, 'No other private network addresses on this computer.'),
    h('p', { class: 'note' }, 'For another private network (ZeroTier, your own WireGuard). Only private addresses this computer has.'),
    local ? null : computerOnlyNote(),
    save);
}

// ---------- Welcome: connecting your agents (a new install opens with it; Settings → Agents → Setup guide…) ----------
const WELCOME_BADGE = { ready: 'Ready', off: 'Off', 'not-installed': 'Not installed', 'not-set-up': 'Needs setup', 'not-running': 'Not running' };

async function openWelcome() {
  openSheet('Welcome to AgentHub', h('p', { class: 'muted' }, 'Checking your agents…'));
  sheet.classList.add('card-sheet');
  let w;
  try { w = await api('/api/welcome'); } catch (e) { openSheet('Welcome to AgentHub', h('p', { class: 'error' }, e.message)); return; }
  const copy = (text) => h('button', { type: 'button', class: 'ghost copy', onclick: () => navigator.clipboard?.writeText(text).then(() => toast('Copied')).catch(() => toast('Copy not available here')) }, 'Copy');
  const steps = (list) => (list.length ? h('ol', { class: 'steps' }, list.map((s) => h('li', {}, s.text, ' ',
    s.command ? [h('code', {}, s.command), copy(s.command)] : null,
    s.link ? h('a', { href: s.link, target: '_blank', rel: 'noopener' }, 'Open the page ↗') : null))) : null);
  const cards = w.agents.map((a) => {
    const use = h('input', { type: 'checkbox', checked: a.state === 'ready' || (a.enabled && a.state !== 'not-installed' && a.state !== 'off'),
      disabled: a.state === 'not-installed', 'aria-label': `Use ${a.label}` });
    return { a, use, el: h('div', { class: `welcome-agent ${a.state}` },
      h('div', { class: 'set-agent-head' }, agentIcon(a.kind === 'claude' ? 'claude' : a.key), h('b', {}, a.label),
        h('span', { class: `welcome-badge ${a.state}` }, WELCOME_BADGE[a.state] || a.state),
        h('label', { class: 'set-switch', title: a.state === 'not-installed' ? 'Install it first' : 'Show it on the board' }, use, h('span', {}, 'Use it'))),
      h('p', { class: 'note' }, a.why),
      steps(a.steps)) };
  });
  const service = w.service
    ? h('p', { class: 'note' }, '✓ AgentHub already starts with this computer.')
    : w.fromThisComputer
      ? h('button', { type: 'button', onclick: () => openSheet('Start with your computer', confirmStep({
        intro: `This makes AgentHub start whenever you log in to this computer and restart if it ever stops (${w.mac ? 'a launchd agent' : 'a systemd user service'}). This page reconnects by itself in about 20 seconds.`,
        label: 'Start with my computer',
        back: () => openWelcome(),
        act: async () => {
          const res = await post('/api/install-service', { confirm: true });
          state.boardRestartUntil = Date.now() + 60000;
          setHealth('restarting', 'Restarting AgentHub…');
          sheet.close();
          toast(res.already ? 'It already starts with your computer' : 'Done. Reconnecting…');
          setTimeout(load, 8000);
        },
      })) }, 'Start AgentHub with my computer…')
      : h('p', { class: 'note' }, 'On the computer AgentHub runs on, run: npm run install-service');
  const done = h('button', { type: 'button', class: 'primary' }, 'Done');
  done.addEventListener('click', async () => {
    const changes = { welcome: { done: true } };
    const claude = [];
    for (const { a, use } of cards) {
      if (use.disabled || use.checked === a.enabled) continue;
      if (a.kind === 'claude') claude.push({ id: a.key, enabled: use.checked });
      else (changes.agents ||= {})[a.key] = { enabled: use.checked };
    }
    if (claude.length) (changes.agents ||= {}).claude = claude;
    if (!changes.agents) {
      // Only finishing the welcome: saved without asking (nothing about the agents changes).
      let res;
      try { res = await post('/api/setup', { changes, confirm: true }); } catch (e) { toast(e.message); return; }
      sheet.close();
      toast('All set');
      if (res.restarting) { state.boardRestartUntil = Date.now() + 30000; setTimeout(load, 4000); }
      return;
    }
    saveSetupChanges('Finish setup', changes, 'This saves which agents you use');
  });
  openSheet('Welcome to AgentHub',
    h('p', {}, 'Connect the agents you use. AgentHub works with Claude Code (one or more accounts), Codex, Hermes and OpenClaw: any of them, all of them. Each card says where that agent stands and exactly what to do; nothing is installed or started for you.'),
    w.tmux.ok ? null : h('div', { class: 'welcome-agent not-installed' }, h('b', {}, 'tmux'), h('p', { class: 'note' }, w.tmux.why), steps(w.tmux.steps)),
    ...cards.map((c) => c.el),
    h('div', { class: 'row' }, h('button', { type: 'button', class: 'ghost', onclick: () => openWelcome() }, 'Check again')),
    h('h4', {}, 'Your phone (optional)'),
    h('p', { class: 'note' }, 'On this computer AgentHub already works: nothing else is needed. To open it on your phone too, Tailscale is the easy, private way (free, works anywhere); home Wi-Fi is a simpler switch for use at home only.'),
    h('div', { class: 'row' }, h('button', { type: 'button', class: 'ghost', onclick: () => { state.settingsOpen = new Set(['phone']); openSettings(); } }, 'Phone access…')),
    h('h4', {}, 'Start with your computer'),
    service,
    h('div', { class: 'row welcome-done' }, h('button', { type: 'button', onclick: () => sheet.close() }, 'Later'), done));
  sheet.classList.add('card-sheet');
}

/**
 * After a setup change is saved: when AgentHub runs as a service it restarts to apply it (the page reconnects by
 * itself); when it was started by hand it can't, so say how to apply it.
 */
function afterSave(res, done) {
  sheet.close();
  if (res?.restarting) {
    state.boardRestartUntil = Date.now() + 30000;
    setHealth('restarting', 'Restarting AgentHub…');
    toast(`${done} Restarting…`);
    setTimeout(load, 4000);
  } else {
    toast(`${done} Restart AgentHub to apply it: stop it (Ctrl+C) and run npm start again.`);
  }
}

/** Confirm, save a setup change, and restart AgentHub to apply it (the page reconnects by itself). */
function saveSetupChanges(title, changes, what) {
  openSheet(title, confirmStep({
    intro: `${what} and restarts AgentHub to apply it. The page reconnects by itself in a few seconds. Running chats are not touched.`,
    label: 'Save and restart',
    back: () => openSettings(),
    act: async () => {
      afterSave(await post('/api/setup', { changes, confirm: true }), 'Saved.');
    },
  }));
}

// Program paths per agent (step C2). Only the computer AgentHub runs on may change them; a phone sees them read-only.
const PATH_LABELS = {
  hermes: [['dashboardUrl', 'Dashboard address', 'http://127.0.0.1:9119'], ['launcher', 'Launcher', '~/.hermes/…/bin/hermes'], ['kanbanRoot', 'Kanban folder', '~/.hermes/kanban/boards']],
  openclaw: [['bin', 'Command', '~/.openclaw/bin/openclaw'], ['port', 'Gateway port', '18789']],
  codex: [['command', 'Command', 'codex'], ['sessionsDir', 'Sessions folder', '~/.codex/sessions']],
  muse: [['command', 'Command', 'muse']],
  slack: [['channels', 'Channels to read (besides your direct messages with bots)', '#agents, #ops']],
};
// An account's colour: it tints its tag badge (the stored names are older, kept so existing setups still work).
const ACCENT_NAMES = { '': 'Standard (grey)', 'green-purple': 'Green', 'blue-yellow': 'Blue' };
const pathInput = (value, label, placeholder, local) => h('input', { type: 'text', class: 'path-input', value: String(value ?? ''), placeholder,
  disabled: !local, spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', 'aria-label': label });
const computerOnlyNote = () => h('p', { class: 'note' }, 'These can only be changed on the computer AgentHub runs on.');

function museSetupRow(s, a) {
  let message = 'Muse Code uses the separate muse command in Terminal.';
  if (a.commandFound) message = 'Command found. Switch on to show Muse Code on the board.';
  else if (a.suggestedCommand) message = 'The saved command is missing. Review the installation AgentHub found.';
  else if (!s.fromThisComputer) message = 'Set up the Muse Code command on the computer running AgentHub.';
  else if (!state.demo) message = 'AgentHub couldn’t find the Muse Code command. The desktop app is separate.';
  return h('div', { class: 'muse-setup' }, h('p', { class: 'note' }, message),
    s.fromThisComputer ? h('button', { type: 'button', onclick: () => openMuseSetup(a) }, 'Set up Muse Code…') : null);
}

// Checking the CLI runs only --version. A successful check says nothing about account access.
function openMuseSetup(a, back = openSettings) {
  const command = pathInput(a.suggestedCommand || a.paths.command, 'Muse Code command', 'muse', !state.demo);
  const result = h('p', { class: 'note', role: 'status', 'aria-live': 'polite' });
  const check = h('button', { type: 'button', class: 'primary' }, 'Check command');
  const connect = h('button', { type: 'button', class: 'primary', hidden: true }, a.enabled ? 'Save…' : 'Connect…');
  let checkedCommand = '';
  command.addEventListener('input', () => {
    checkedCommand = '';
    connect.hidden = true;
    check.hidden = false;
    result.textContent = '';
  });
  check.addEventListener('click', async () => {
    const value = command.value.trim();
    if (!value) { result.textContent = 'Enter the command name or full path first.'; command.focus(); return; }
    check.disabled = true;
    result.className = 'note';
    result.textContent = 'Checking the command…';
    try {
      const r = await post('/api/agent-test', { type: 'muse', command: value });
      if (command.value.trim() !== value) return;
      result.className = r.ok ? 'note good' : 'error';
      result.textContent = r.ok ? `${r.message} This checks the version only. Sign in through Terminal.` : r.message;
      if (r.ok && r.command && (!a.enabled || value !== a.paths.command)) {
        checkedCommand = value.includes('/') ? value : r.command;
        check.hidden = true;
        connect.hidden = false;
        connect.focus();
      }
    } catch (e) {
      if (command.value.trim() === value) { result.className = 'error'; result.textContent = e.message; }
    } finally { check.disabled = false; }
  });
  connect.addEventListener('click', () => {
    if (!checkedCommand) return;
    const muse = { command: checkedCommand, enabled: true };
    saveSetupChanges('Muse Code', { agents: { muse } }, `This ${a.enabled ? 'updates' : 'switches on'} Muse Code using ${muse.command}`);
  });
  openSheet('Set up Muse Code',
    h('p', { class: 'muted' }, 'AgentHub uses the Muse Code command-line tool. The Muse desktop app is separate.'),
    h('ol', { class: 'steps' },
      h('li', {}, h('a', { href: a.installUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Install Muse Code from Meta ↗'), ' if needed.'),
      h('li', {}, 'In Terminal, open a project you trust, run ', h('code', {}, 'muse'), ' and sign in.'),
      h('li', {}, 'Check the command below, then confirm the restart to connect.')),
    a.suggestedCommand ? h('p', { class: 'note' }, 'The saved command is missing. Check the proposed replacement below.') : null,
    h('label', { class: 'nc-field' }, h('span', {}, 'Muse Code command'), command),
    state.demo ? h('p', { class: 'note' }, 'Preview only. Check the command and connect in Settings on your live board.') : result,
    h('div', { class: 'row' }, h('button', { type: 'button', onclick: () => back() }, 'Back'), state.demo ? null : [check, connect]));
}

function openAgentPaths(s, a) {
  if (a.kind === 'claude') { openClaudeAccount(s, a); return; }
  if (a.kind === 'acp') { openAcpAgent(s, a); return; }
  if (a.kind === 'muse' && s.fromThisComputer) { openMuseSetup(a); return; }
  const local = s.fromThisComputer;
  const fields = PATH_LABELS[a.kind].map(([key, label, ph]) => ({ key, input: pathInput(a.paths[key], label, ph, local), label }));
  const save = h('button', { type: 'button', class: 'primary', disabled: !local }, 'Save…');
  const agentsPick = a.kind === 'slack' ? slackAgentsPick(s, a) : null;
  save.addEventListener('click', () => {
    const c = {};
    for (const f of fields) if (f.input.value.trim() !== String(a.paths[f.key] ?? '')) c[f.key] = f.input.value.trim();
    const picked = agentsPick?.picked();
    if (picked && picked.join() !== [...a.paths.bots].sort().join()) c.bots = picked;
    if (!Object.keys(c).length) { toast('Nothing changed'); return; }
    const chosen = c.bots ? ` (your agents in Slack will be: ${agentsPick.pickedNames().join(', ') || 'none'}; only these bots become cards)` : '';
    saveSetupChanges(`${a.label} ${a.kind === 'slack' ? 'settings' : 'paths'}`, { agents: { [a.key]: c } }, `This saves ${a.label}'s ${a.kind === 'slack' ? 'settings' : 'paths'}${chosen}`);
  });
  openSheet(`${a.label} · ${a.kind === 'slack' ? 'settings' : 'paths'}`,
    a.kind === 'slack' ? slackTokenBox(s, a) : null,
    local ? (a.kind === 'slack' ? null : h('p', { class: 'muted' }, 'Where AgentHub finds this agent. Each one is checked on this computer before it is saved.')) : computerOnlyNote(),
    agentsPick?.box,
    ...fields.map((f) => h('label', { class: 'nc-field' }, h('span', {}, f.label), f.input)),
    h('div', { class: 'row' }, h('button', { type: 'button', onclick: () => openSettings() }, 'Back'), save));
}

/**
 * Which Slack bots are your agents: a tick box for each bot in the workspace. Only ticked bots become cards, so an
 * app that only posts notifications never shows up unless you choose it. `picked()` is the ticked ids, sorted, or
 * null while the list could not be read (so saving never clears the choice by accident).
 */
function slackAgentsPick(s, a) {
  const local = s.fromThisComputer;
  const list = h('div', { class: 'slack-bots' }, h('p', { class: 'muted' }, a.hasToken ? 'Reading the bots in your workspace…' : 'Store a token first; the bots in your workspace are listed here after that.'));
  let boxes = null;
  if (a.hasToken) {
    api('/api/slack-bots').then(({ bots }) => {
      const chosen = new Set(a.paths.bots);
      // A ticked bot Slack no longer lists stays visible, so it can be unticked.
      const rows = [...bots, ...a.paths.bots.filter((id) => !bots.some((b) => b.id === id)).map((id) => ({ id, name: `${id} (no longer in Slack)`, dm: false }))];
      boxes = rows.map((b) => ({ id: b.id, input: h('input', { type: 'checkbox', checked: chosen.has(b.id), disabled: !local }), name: b.name, dm: b.dm }));
      list.replaceChildren(...(boxes.length
        ? boxes.map((b) => h('label', { class: 'set-toggle' }, b.input, h('span', {}, b.name), h('code', { class: 'muted' }, ` ${b.id}`), b.dm ? h('em', { class: 'muted' }, ' · you have a direct message with it') : null))
        : [h('p', { class: 'muted' }, 'No bots found in this workspace yet. Add your agent to Slack, then open this again.')]));
    }).catch((e) => { list.replaceChildren(h('p', { class: 'error', role: 'alert' }, `The bots could not be read: ${e.message}`)); });
  }
  return {
    box: h('div', {}, h('p', { class: 'muted' }, 'Your agents in Slack. Only the bots you tick become cards; tick them, then Save.'), list),
    picked: () => (boxes ? boxes.filter((b) => b.input.checked).map((b) => b.id).sort() : null),
    // The ticked bots as "name (id)", for the confirmation: two bots can share a display name, the id can't.
    pickedNames: () => (boxes ? boxes.filter((b) => b.input.checked).map((b) => `${b.name} (${b.id})`) : []),
  };
}

// The Slack app the lane needs, as a manifest to paste into Slack: read the conversations you are in, look up names,
// and post as you. These are the scopes docs/agents.md lists.
const SLACK_SCOPES = ['channels:history', 'groups:history', 'im:history', 'mpim:history', 'channels:read', 'groups:read', 'im:read', 'mpim:read', 'users:read', 'chat:write'];
// JSON, because that is the tab Slack's manifest box opens on.
const SLACK_MANIFEST = JSON.stringify({
  display_information: { name: 'AgentHub' },
  oauth_config: { scopes: { user: SLACK_SCOPES } },
  settings: { org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false },
}, null, 2);

/**
 * Slack's token: how to get one, a box to paste it into, and Remove. The token goes to this computer's AgentHub only,
 * is checked with Slack before it is kept, and is never shown again. On another device the box is not offered.
 */
function slackTokenBox(s, a) {
  const local = s.fromThisComputer;
  const status = h('p', { class: 'muted' }, a.hasToken ? 'A Slack token is stored on this computer. Paste a new one to replace it.' : 'No Slack token yet. The Slack lane stays off until one is stored.');
  if (!local) return h('div', {}, status, h('p', { class: 'note' }, 'The token can only be set on the computer AgentHub runs on: open AgentHub there, or run npm run set-slack-token.'));
  const input = h('input', { type: 'password', class: 'path-input', placeholder: 'xoxp-…', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', 'aria-label': 'Slack token' });
  const err = h('p', { class: 'error', role: 'alert' });
  const store = h('button', { type: 'button', class: 'primary' }, 'Check and save…');
  store.addEventListener('click', () => {
    const token = input.value.trim();
    if (!/^xox[pb]-/.test(token)) { err.textContent = 'Paste the User OAuth Token from your Slack app (it starts with xoxp-).'; return; }
    openSheet('Slack token', confirmStep({
      intro: 'This checks the token with Slack, stores it on this computer (readable only by you), switches the Slack lane on and restarts AgentHub. The token can read every Slack conversation you are in, so treat it like a password.',
      label: 'Check, save and restart',
      back: () => openAgentPaths(s, a),
      act: async () => {
        const res = await post('/api/slack-token', { token, confirm: true });
        afterSave(res, `Saved. Reading Slack as ${res.user} in ${res.team}.${res.bot ? ' This is a bot token: replies will come from the bot, and many agents ignore other bots.' : ''}`);
      },
    }));
  });
  const remove = a.hasToken ? h('button', { type: 'button', class: 'danger', onclick: () => openSheet('Remove the Slack token', confirmStep({
    intro: 'This removes the stored Slack token from this computer, switches the Slack lane off and restarts AgentHub. Nothing in Slack is changed; to cancel the token itself, remove the app in Slack.',
    label: 'Remove and restart', tone: 'danger',
    back: () => openAgentPaths(s, a),
    act: async () => { afterSave(await post('/api/slack-token', { token: '', confirm: true }), 'Removed.'); },
  })) }, 'Remove the token…') : null;
  return h('div', {},
    status,
    h('details', {}, h('summary', {}, 'How to get a token'),
      h('ol', {},
        h('li', {}, 'In Slack, go to api.slack.com/apps → Create New App → Paste a manifest, and pick your workspace.'),
        h('li', {}, 'Stay on the JSON tab, delete everything in the box and paste the manifest below, then Continue and Create. The name is only a label for you: your replies still post as you.'),
        h('li', {}, 'Open OAuth & Permissions, press Install to your workspace and allow it.'),
        h('li', {}, 'Copy the User OAuth Token on that page (it starts with xoxp-) and paste it below.')),
      h('pre', { class: 'bubble' }, SLACK_MANIFEST),
      h('button', { type: 'button', onclick: () => navigator.clipboard?.writeText(SLACK_MANIFEST).then(() => toast('Copied')).catch(() => toast('Copy not available here')) }, 'Copy the manifest')),
    h('label', { class: 'nc-field' }, h('span', {}, 'Slack token'), input),
    err,
    h('div', { class: 'row' }, store, remove));
}

/**
 * An agent that speaks the Agent Client Protocol (Cursor's `agent acp`, Goose, Gemini CLI, OpenCode, DeepSeek Harness, ...): edit one
 * (`a`), or add a new one (`a` null). Computer only. The board starts the agent itself, runs it in the folder you pick
 * for each chat, and every request it makes for permission comes to you.
 */
// ---------- Add an agent: pick the kind, point it at its program or address, test it, name it ----------
// Detect stays as suggestions you can accept ("Suggestions…"); this is the way in when you know what you want. Agents
// added here are marked as yours (`source: manual`), so Detect never edits or duplicates them.
const ADD_KINDS = [
  { id: 'hermes', label: 'Hermes', fields: [['dashboardUrl', 'Dashboard address', 'http://127.0.0.1:9119'], ['launcher', 'Launcher (optional)', '~/.hermes/…/bin/hermes']] },
  { id: 'openclaw', label: 'OpenClaw', fields: [['bin', 'Command', '~/.openclaw/bin/openclaw'], ['port', 'Gateway port', '18789']] },
  { id: 'claude', label: 'Claude Code', fields: [['label', 'Name', 'e.g. Claude Work'], ['command', 'Command', '~/.local/bin/claude'], ['configDir', 'Claude folder', '~/.claude-work']] },
  { id: 'codex', label: 'Codex', fields: [['command', 'Command', 'codex']] },
  { id: 'muse', label: 'Muse Code' },
];

function openAddAgent(s, kindId = '') {
  if (!s.fromThisComputer) { openSheet('Add an agent', computerOnlyNote(), h('button', { type: 'button', onclick: () => openSettings() }, 'Back')); return; }
  const kinds = [
    ...ADD_KINDS,
    ...(s.acpPresets || []).map(({ id, label, command, args }) => ({
      id, label, acp: true, defaults: { label, command, args: args.join(' ') },
      fields: [['label', 'Name', label], ['command', 'Command', command], ['args', 'Arguments', args.join(' ')]],
    })),
    { id: 'custom', label: 'Other (ACP)', acp: true, fields: [['label', 'Name', 'e.g. Cursor'], ['command', 'Command', 'e.g. agent'], ['args', 'Arguments', 'e.g. acp']] },
  ];
  const kind = kinds.find((k) => k.id === kindId);
  if (!kind) {
    const taken = (id) => s.agents.find((a) => a.key === id);
    openSheet('Add an agent',
      h('p', { class: 'muted' }, 'What kind of agent? You then point it at its program, test the connection and name it. Detect can also suggest agents it finds.'),
      h('div', { class: 'add-agent-kinds', role: 'group', 'aria-label': 'Kind of agent' },
        kinds.map((k) => h('button', { type: 'button', onclick: () => openAddAgent(s, k.id) },
          k.id === 'custom' ? null : agentIcon(k.id), h('span', { class: 'nc-name' }, k.label),
          ['hermes', 'openclaw', 'codex', 'muse'].includes(k.id) && taken(k.id) ? h('span', { class: 'muted' }, taken(k.id).enabled ? ' on' : ' off') : null))),
      h('div', { class: 'row' },
        h('button', { type: 'button', onclick: () => openSettings() }, 'Back'),
        h('button', { type: 'button', class: 'ghost', onclick: () => openDetect() }, 'Suggestions (Detect)…')));
    return;
  }
  const have = s.agents.find((a) => a.key === kind.id);
  if (kind.id === 'muse') { openMuseSetup(have, () => openAddAgent(s)); return; }
  const inputs = Object.fromEntries(kind.fields.map(([key, label, ph]) => [key, pathInput(kind.defaults?.[key] ?? have?.paths?.[key] ?? '', label, ph, true)]));
  const value = (k) => inputs[k]?.value.trim() || '';
  const result = h('p', { class: 'note', role: 'status', 'aria-live': 'polite' }, '');
  const probe = () => ({ type: kind.acp ? 'acp' : kind.id, command: value('command') || value('bin'), args: value('args'), url: value('dashboardUrl'), port: value('port') });
  const test = h('button', { type: 'button', class: 'ghost' }, 'Test connection');
  test.addEventListener('click', async () => {
    test.disabled = true;
    result.className = 'note';
    result.textContent = 'Testing…';
    try {
      const r = await post('/api/agent-test', probe());
      result.className = r.ok ? 'note good' : 'error';
      result.textContent = r.message;
    } catch (e) { result.className = 'error'; result.textContent = e.message; }
    test.disabled = false;
  });
  const save = h('button', { type: 'button', class: 'primary' }, 'Add…');
  save.addEventListener('click', () => {
    const v = Object.fromEntries(kind.fields.map(([k]) => [k, value(k)]));
    let changes;
    if (kind.id === 'claude') changes = { agents: { addClaude: { label: v.label, command: v.command, configDir: v.configDir } } };
    else if (kind.acp) changes = { agents: { addAcp: { label: v.label, command: v.command, args: v.args } } };
    else changes = { agents: { [kind.id]: { enabled: true, ...Object.fromEntries(Object.entries(v).filter(([, x]) => x !== '')) } } };
    saveSetupChanges(`Add ${v.label || kind.label}`, changes, `This ${['hermes', 'openclaw', 'codex'].includes(kind.id) ? `switches ${kind.label} on with these settings` : `adds ${v.label || kind.label}`}`);
  });
  openSheet(`Add an agent · ${kind.label}`,
    have ? h('p', { class: 'note' }, `${kind.label} is already on the list (${have.enabled ? 'on' : 'off'}). Saving here switches it on and updates what you change.`) : null,
    kind.id === 'deepseek' ? h('p', { class: 'muted' }, 'Check that dsh is DeepSeek Harness. Other programs use that name. Saved chats resume without earlier messages.') : null,
    ...kind.fields.map(([k, label]) => h('label', { class: 'nc-field' }, h('span', {}, label), inputs[k])),
    result,
    h('div', { class: 'row' }, h('button', { type: 'button', onclick: () => openAddAgent(s) }, 'Back'), test, save));
}

function openAcpAgent(s, a) {
  const local = s.fromThisComputer;
  const p = a?.paths || { command: '', args: '' };
  const name = pathInput(a?.label || '', 'Name', 'e.g. Cursor', local);
  const command = pathInput(p.command, 'Command', 'e.g. agent', local);
  const args = pathInput(p.args, 'Arguments', 'e.g. acp', local);
  const save = h('button', { type: 'button', class: 'primary', disabled: !local }, a ? 'Save…' : 'Add…');
  save.addEventListener('click', () => {
    const now = { label: name.value.trim(), command: command.value.trim(), args: args.value.trim() };
    if (!a) { saveSetupChanges('Add an agent', { agents: { addAcp: now } }, `This adds ${now.label || 'the agent'}`); return; }
    const before = { label: a.label, ...p };
    const c = Object.fromEntries(Object.entries(now).filter(([k, v]) => v !== before[k]));
    if (!Object.keys(c).length) { toast('Nothing changed'); return; }
    saveSetupChanges(a.label, { agents: { acp: [{ id: a.key, ...c }] } }, `This saves ${a.label}`);
  });
  const remove = a && local ? h('button', { type: 'button', class: 'danger', onclick: () => openSheet(`Remove ${a.label}`, confirmStep({
    intro: `This removes ${a.label} from the board and restarts AgentHub. Its own chats are not touched; add it again any time.`,
    label: 'Remove and restart', tone: 'danger',
    back: () => openAcpAgent(s, a),
    act: async () => { afterSave(await post('/api/setup', { changes: { agents: { removeAcp: [a.key] } }, confirm: true }), 'Removed.'); },
  })) }, 'Remove this agent…') : null;
  openSheet(a ? `${a.label} · agent` : 'Add another agent',
    local ? h('p', { class: 'muted' }, 'For an agent that speaks the Agent Client Protocol. AgentHub starts it with the command below and works with it in the folder you pick for each chat.') : computerOnlyNote(),
    local ? h('details', {}, h('summary', {}, 'What to type, and what it can do'),
      h('ul', {},
        h('li', {}, 'Cursor: command ', h('code', {}, 'agent'), ', arguments ', h('code', {}, 'acp'), '. Sign in once first by running ', h('code', {}, 'agent login'), ' in a terminal.'),
        h('li', {}, 'Goose: command ', h('code', {}, 'goose'), ', arguments ', h('code', {}, 'acp'), '.'),
        h('li', {}, 'For Gemini CLI use ', h('code', {}, 'gemini --acp'), '. Sign in first by running ', h('code', {}, 'gemini'), ' in a terminal.'),
        h('li', {}, 'For OpenCode use ', h('code', {}, 'opencode acp'), '. For DeepSeek Harness use ', h('code', {}, 'dsh --profile acp'), '. Put flags and arguments in the Arguments field.'),
        h('li', {}, 'You start chats from the board (New chat). AgentHub shows those, and an agent\'s older chats only if it can list them.'),
        h('li', {}, 'Every permission the agent asks for comes to you as a card. A chat open in the agent\'s own terminal can\'t be answered from here.'))) : null,
    h('label', { class: 'nc-field' }, h('span', {}, 'Name'), name),
    h('label', { class: 'nc-field' }, h('span', {}, 'Command'), command),
    h('label', { class: 'nc-field' }, h('span', {}, 'Arguments'), args),
    h('div', { class: 'row' }, h('button', { type: 'button', onclick: () => openSettings() }, 'Back'), save),
    remove);
}

/** A Claude Code account: edit one (`a`), or add a new one (`a` null). Computer only. */
function openClaudeAccount(s, a) {
  const local = s.fromThisComputer;
  const p = a?.paths || { command: '', configDir: '', folderArg: false, tag: '', accent: '' };
  const label = pathInput(a?.label || '', 'Name', 'e.g. Claude Work', local);
  const command = pathInput(p.command, 'Command', '~/.local/bin/claude', local);
  const configDir = pathInput(p.configDir, 'Claude folder', '~/.claude-work', local);
  const folderArg = h('input', { type: 'checkbox', checked: p.folderArg, disabled: !local });
  const tag = pathInput(p.tag, 'Tag', 'e.g. WRK (optional)', local);
  const accent = h('select', { disabled: !local, 'aria-label': 'Colour' }, (s.accents || ['']).map((v) => h('option', { value: v, selected: v === p.accent }, ACCENT_NAMES[v] || v)));
  const save = h('button', { type: 'button', class: 'primary', disabled: !local }, a ? 'Save…' : 'Add…');
  save.addEventListener('click', () => {
    const now = { label: label.value.trim(), command: command.value.trim(), configDir: configDir.value.trim(), folderArg: folderArg.checked, tag: tag.value.trim(), accent: accent.value };
    if (!a) { saveSetupChanges('Add a Claude account', { agents: { addClaude: now } }, `This adds ${now.label || 'the account'}`); return; }
    const before = { label: a.label, ...p };
    const c = Object.fromEntries(Object.entries(now).filter(([k, v]) => v !== before[k]));
    if (!Object.keys(c).length) { toast('Nothing changed'); return; }
    saveSetupChanges(`${a.label}`, { agents: { claude: [{ id: a.key, ...c }] } }, `This saves ${a.label}`);
  });
  const remove = a && local && s.agents.filter((x) => x.kind === 'claude').length > 1
    ? h('button', { type: 'button', class: 'danger', onclick: () => openSheet(`Remove ${a.label}`, confirmStep({
      intro: `This removes ${a.label} from the board and restarts AgentHub. Its chats, its sign-in and its folder on this computer are not touched; add it again any time.`,
      label: 'Remove and restart', tone: 'danger',
      back: () => openClaudeAccount(s, a),
      act: async () => {
        afterSave(await post('/api/setup', { changes: { agents: { removeClaude: [a.key] } }, confirm: true }), 'Removed.');
      },
    })) }, 'Remove this account…') : null;
  openSheet(a ? `${a.label} · account` : 'Add a Claude account',
    local ? h('p', { class: 'muted' }, a ? 'How AgentHub runs this account. Its id stays the same, so its cards keep their place.'
      : 'Each account is Claude Code signed in with its own Claude folder. Sign it in once in Terminal first (run its command and log in).') : computerOnlyNote(),
    h('label', { class: 'nc-field' }, h('span', {}, 'Name'), label),
    h('label', { class: 'nc-field' }, h('span', {}, 'Command'), command),
    h('label', { class: 'nc-field' }, h('span', {}, 'Claude folder'), configDir),
    h('label', { class: 'set-toggle' }, folderArg, h('span', {}, 'This command takes the project folder first (a wrapper script)')),
    h('label', { class: 'nc-field' }, h('span', {}, 'Tag on its cards'), tag),
    h('label', { class: 'nc-field' }, h('span', {}, 'Colour'), accent),
    h('div', { class: 'row' }, h('button', { type: 'button', onclick: () => openSettings() }, 'Back'), save),
    remove);
}

async function openSettings() {
  // Always start from the saved values, so saving one switch never resets the others.
  try { state.settings = await api('/api/settings'); } catch (e) { toast(e.message); return; }
  const settings = { ...state.settings };
  const age = h('select', { 'aria-label': 'Default time window' },
    Object.entries(AGE_LABEL).map(([v, label]) => h('option', { value: v, selected: v === settings.defaultAge }, label)));
  const toggle = (key, label) => h('label', { class: 'set-toggle' },
    h('input', { type: 'checkbox', checked: !!settings[key], onchange: (ev) => { settings[key] = ev.target.checked; } }), h('span', {}, label));
  const saveBoard = h('button', { type: 'button', class: 'primary' }, 'Save board defaults');
  saveBoard.addEventListener('click', async () => {
    settings.defaultAge = age.value;
    try {
      state.settings = await post('/api/settings', { ...settings, confirm: true });
      if (!state.deviceAge) { state.age = state.settings.defaultAge; showAge(); load(); }
      toast('Board defaults saved');
      render();
    } catch (e) { toast(e.message); }
  });

  const cur = h('input', { type: 'password', inputmode: 'numeric', autocomplete: 'current-password', 'aria-label': 'Current PIN', placeholder: 'Current PIN' });
  const next = h('input', { type: 'password', inputmode: 'numeric', autocomplete: 'new-password', 'aria-label': 'New PIN (8 to 12 digits)', placeholder: 'New PIN (8–12 digits)' });
  const again = h('input', { type: 'password', inputmode: 'numeric', autocomplete: 'new-password', 'aria-label': 'New PIN again', placeholder: 'New PIN again' });
  const changePin = h('button', { type: 'button' }, 'Change PIN…');
  changePin.addEventListener('click', () => {
    if (!/^\d{8,12}$/.test(next.value)) { toast('A new PIN is 8 to 12 digits'); return; }
    if (next.value !== again.value) { toast('The two new PINs differ'); return; }
    const pins = { current: cur.value, next: next.value };
    openSheet('Change PIN', confirmStep({
      intro: 'This changes the board PIN and signs out every other device (phone, other browsers). This device stays logged in.',
      label: 'Change PIN',
      back: () => openSettings(),
      act: async () => {
        const res = await post('/api/pin', { ...pins, confirm: true });
        state.token = res.token || '';
        storeToken(state.token);
        sheet.close();
        toast('PIN changed. Other devices must log in again.');
      },
    }));
  });

  const restartBoard = h('button', { type: 'button' }, 'Restart AgentHub…');
  restartBoard.addEventListener('click', () => openSheet('Restart AgentHub', confirmStep({
    intro: 'This restarts the board service on the computer. The page reconnects by itself in a few seconds. Agents and their chats are not touched.',
    label: 'Restart now',
    back: () => openSettings(),
    act: async () => {
      await post('/api/restart-board', { confirm: true });
      state.boardRestartUntil = Date.now() + 30000;
      setHealth('restarting', 'Restarting AgentHub…');
      sheet.close();
      toast('Restarting… reconnecting');
      setTimeout(load, 4000);
    },
  })));

  const setupP = api('/api/setup');
  // Agents comes last: it fills in after the sheet opens (versions, health) and grows as it does, so it does that
  // below everything else, where nothing gets pushed down under your finger.
  openMenuSheet('Settings',
    settingsGroup('board', 'Board', 'Time window, folding, appearance, playful logo and visible agents',
      h('label', { class: 'nc-field' }, h('span', {}, 'Default time window'), age),
      toggle('foldDone', 'Fold finished chats inside each project'),
      toggle('foldQuietProjects', 'Fold projects with nothing blocked, to review or running'),
      h('p', { class: 'note' }, 'A time window you pick on a device still wins on that device.'),
      saveBoard,
      h('h4', {}, 'On this device'),
      themeChoice(),
      h('p', { class: 'note' }, 'An agent switched off here leaves this board on this device only: its button, its cards, New chat and Ask. It keeps running, and other devices still show it. Handy before sharing a screenshot.'),
      ...agentToggles()),
    settingsGroup('suggest', 'Suggestions and usage', 'Who writes suggested replies; usage rings', suggestSettings(setupP)),
    settingsGroup('projects', 'Projects', 'How chats group into projects', projectSettings(setupP)),
    settingsGroup('phone', 'Phone access', 'Where to open AgentHub; Tailscale; home Wi-Fi', phoneAccessSettings(setupP)),
    settingsGroup('security', 'Security', 'Change the PIN; unlock with Face ID or Touch ID; strict sessions',
      h('form', { class: 'set-pin', onsubmit: (ev) => { ev.preventDefault(); changePin.click(); } }, cur, next, again, changePin),
      sessionSettings()),
    settingsGroup('notify', 'Notifications', 'Chime, push and Mac alerts when you are needed', notifySettings()),
    state.demo ? null : settingsGroup('devices', 'Trusted devices', 'Approve new devices on this computer', deviceSettings()),
    state.demo ? null : settingsGroup('features', 'Optional features', 'Wake token for alert apps', featureSettings(setupP)),
    settingsGroup('service', 'AgentHub', lastRelease() ? 'Private release and restart' : 'Restart the board',
      lastRelease() ? h('button', { type: 'button', onclick: () => openReleaseStatus(lastRelease()) }, 'Latest private release') : null, restartBoard),
    settingsGroup('agents', 'Agents', 'On or off, health, versions, New chat models, paths', agentsSettings(setupP)));
}

// ---------- New chat ----------

/** "A", "A and B", "A, B and C". */
const listNames = (keys) => {
  const names = keys.map((k) => HARNESS[k]);
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
};

/** Start a chat with one or more agents: tap each agent to add or remove it, pick the folder, type the first
 * message, confirm. Every chosen agent gets its own new chat with the same first message. */
function openNewChat(draft = {}) {
  const lanes = state.data?.lanes || {};
  const keys = Object.keys(HARNESS).filter((k) => !isHidden(k) && !lanes[k]?.threadsOnly && k !== 'slack');
  const wanted = (draft.agents || []).filter((k) => lanes[k]?.connected && !isHidden(k));
  if (!keys.some((k) => lanes[k]?.connected)) { toast('No agent is connected right now'); return; }
  // Nothing is preselected: you pick the agent(s) yourself (the first one in board order used to be chosen for you).
  const chosen = new Set(wanted);
  const picked = () => keys.filter((k) => chosen.has(k)); // in the board's agent order
  const folders = state.data.folders || [];
  const ta = h('textarea', { 'aria-label': 'First message', placeholder: 'What should the agent do? (type or dictate)' });
  ta.value = draft.message || '';
  const { mic, canMic, stopMic } = micFor(ta);
  const pics = imagePicker(draft.images || []);
  const folderSel = h('select', { 'aria-label': 'Folder to work in' });
  const pills = keys.map((k) => h('button', {
    type: 'button', class: 'agent-pill nc-agent', 'data-agent': k, 'data-kind': kindOf(k), 'data-accent': laneOf(k).accent || null, 'aria-pressed': String(chosen.has(k)), disabled: !lanes[k]?.connected,
    'aria-label': lanes[k]?.connected ? HARNESS[k] : `${HARNESS[k]}, not connected`,
    title: lanes[k]?.connected ? HARNESS[k] : `${HARNESS[k]}: ${lanes[k]?.reason || 'not connected'}`,
    onclick: () => {
      if (chosen.has(k)) chosen.delete(k); else chosen.add(k);
      sync();
      slash.update(); // the list follows the agents you picked
    },
  }, agentIcon(k), h('span', { class: 'nc-name' }, nameBesideTag(k)), acctBadge(k)));
  // "＋ New folder…": an empty folder inside the projects folder, made when you press Create (the server checks the name).
  const NEW_FOLDER = '__new_folder__';
  const folderName = h('input', { type: 'text', 'aria-label': 'New folder name', placeholder: 'New folder name', maxlength: '64', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' });
  const makeFolder = h('button', { type: 'button', class: 'ghost' }, 'Create folder');
  const newFolderRow = h('div', { class: 'row', hidden: true }, folderName, makeFolder);
  folderSel.addEventListener('change', () => { newFolderRow.hidden = folderSel.value !== NEW_FOLDER; if (!newFolderRow.hidden) folderName.focus(); });
  makeFolder.addEventListener('click', async () => {
    makeFolder.disabled = true;
    try {
      const made = await post('/api/project-folder', { name: folderName.value, confirm: true });
      folders.push({ path: made.path, label: folderName.value });
      draft.folder = made.path;
      folderName.value = '';
      newFolderRow.hidden = true;
      sync();
      folderSel.value = made.path;
      toast('Folder made');
    } catch (e) { toast(e.message); }
    makeFolder.disabled = false;
  });
  const chosenLine = h('p', { class: 'nc-chosen', 'aria-live': 'polite' });
  const folderNote = h('p', { class: 'note' });
  function sync() {
    for (const [i, b] of pills.entries()) b.setAttribute('aria-pressed', String(chosen.has(keys[i])));
    const agents = picked();
    const inFolder = agents.filter(runsInFolder);
    chosenLine.textContent = !agents.length ? 'Tap an agent to start a chat with it.'
      : agents.length > 1 ? `${agents.length} new chats: ${listNames(agents)}` : listNames(agents);
    const keep = folderSel.value || draft.folder || '';
    // Agents that work in a project require an explicit folder choice.
    const opts = [inFolder.length ? ['', 'Pick a folder…'] : ['', 'No folder (general chat)'], ...folders.map((f) => [f.path, f.label]), [NEW_FOLDER, '＋ New folder…']];
    folderSel.replaceChildren(...opts.map(([v, label]) => h('option', { value: v }, label)));
    if (opts.some(([v]) => v === keep)) folderSel.value = keep;
    const terminals = agents.filter(runsInTmux);
    folderNote.hidden = !terminals.length;
    folderNote.textContent = terminals.length
      ? `${listNames(terminals)} ${terminals.length > 1 ? 'start' : 'starts'} in tmux so you can reply from the board.`
      : '';
  }
  sync();
  const next = h('button', { type: 'button', class: 'send-btn' }, icon('send'), h('span', {}, 'Review…'));
  next.addEventListener('click', () => {
    stopMic();
    const message = ta.value.trim();
    if (!message) { toast('Type the first message'); return; }
    if (pics.busy()) { toast('Wait for the images to finish adding'); return; }
    const images = pics.images();
    const agents = picked();
    if (!agents.length) { toast('Pick an agent first'); return; }
    const folder = folderSel.value === NEW_FOLDER ? '' : folderSel.value;
    if (folderSel.value === NEW_FOLDER) { toast('Create the folder first, or pick another'); return; }
    const inFolder = agents.filter(runsInFolder);
    if (!folder && inFolder.length) { toast(`Pick a folder for ${listNames(inFolder)}`); return; }
    const where = folder ? ` in ${folders.find((f) => f.path === folder)?.label || folder}` : '';
    const many = agents.length > 1;
    openSheet(many ? `${agents.length} new chats` : `New ${HARNESS[agents[0]]} chat`, confirmStep({
      intro: many
        ? `Starts ${agents.length} new chats${where}, one each in ${listNames(agents)}, with the same first message${withImages(images)}. They're real sessions on your computer and use each agent's normal usage.`
        : `Starts a new ${HARNESS[agents[0]]} chat${where}${withImages(images)}. It's a real session on your computer and uses your normal ${HARNESS[agents[0]]} usage.`,
      preview: message,
      images,
      label: many ? `Start ${agents.length} chats` : 'Start chat',
      back: () => openNewChat({ agents, folder, message, images }),
      act: async () => {
        const started = [];
        const failed = [];
        const printed = [];
        for (const agent of agents) {
          try {
            const r = await post('/api/new-chat', { agent, folder, message, confirm: true, ...(images.length ? { images: images.map((i) => i.id) } : {}) });
            started.push(agent);
            if (r.output) printed.push([agent, r.output]); // a slash command that ran instead of a message (Hermes)
          } catch (e) {
            if (e.message === 'PIN required' && !started.length) throw e; // the PIN box is open: ask once, not per agent
            failed.push(many ? `${HARNESS[agent]}: ${e.message}` : e.message);
          }
        }
        // Nothing started: show why here, so you can fix it and try again.
        if (!started.length) throw new Error(failed.join(' · '));
        sheet.close();
        // Some started: never offer a retry here, it would start those again.
        toast(failed.length ? `Started in ${listNames(started)}. Not started: ${failed.join(' · ')}` : `Started in ${listNames(started)}`);
        if (printed.length) {
          openSheet('Command ran',
            ...printed.map(([agent, text]) => h('div', { class: 'bubble' }, h('span', { class: 'who' }, HARNESS[agent]), text)),
            h('div', { class: 'row' }, h('button', { type: 'button', class: 'primary', onclick: () => sheet.close() }, 'Done')));
        }
        setTimeout(load, 1500);
      },
    }));
  });
  // Typing "/" lists the chosen agent's own commands and skills (with several chosen: the ones all of them have).
  const slash = slashList(ta, 'Commands', async () => {
    const agents = picked();
    if (!agents.length) throw new Error('Pick an agent first to see its commands.');
    const lists = await Promise.all(agents.map((k) => commandsFor(k)));
    return lists.reduce((all, one) => all.filter((x) => one.some((y) => y.name === x.name)));
  });
  // New chat has no chat to read: the suggestion tidies and completes what you typed (names only go along, never paths).
  const suggest = suggestControl(ta, {
    label: 'Suggest a first message',
    allowEmpty: false,
    body: () => {
      const harness = chosen.size === 1 ? [...chosen][0] : '';
      return { purpose: 'newchat', harness, agent: HARNESS[harness] || '', folder: folderSel.value && folderSel.value !== NEW_FOLDER ? folderSel.selectedOptions[0]?.textContent || '' : '' };
    },
  });
  openSheet('New chat',
    h('div', { class: 'nc-agents', role: 'group', 'aria-label': 'Agents: tap each one to start a chat with' }, pills),
    chosenLine,
    h('label', { class: 'nc-field' }, h('span', {}, 'Folder'), folderSel),
    newFolderRow,
    folderNote,
    ta,
    slash.list,
    suggest,
    pics.list,
    micNote(canMic),
    h('div', { class: 'row compose-actions' }, pics.button, mic, next));
}

/**
 * A "Suggest…" button for a text box: asks for the text you would most likely write (one model call, only when
 * pressed). An empty box is filled; if you already typed, your words go along, the suggestion is built on them and
 * offered with "Use it", so nothing you wrote is overwritten. Nothing is ever sent by it.
 * `body()` gives the request fields for /api/suggest (id, purpose, …); `draft` is added.
 */
function suggestControl(ta, { label, body, allowEmpty = true }) {
  const hint = h('p', { class: 'note suggest-note', role: 'status', 'aria-live': 'polite' });
  const useSuggestion = (text) => { ta.value = text; hint.textContent = 'Suggestion: edit it or send as is.'; ta.focus(); };
  const btn = h('button', { type: 'button', class: 'suggest-btn accent-btn', title: 'Ask for the text you would most likely write (uses a little of your AI usage)' }, icon('sparkle'), h('span', {}, label));
  btn.addEventListener('click', async () => {
    const draft = ta.value.trim();
    if (!draft && !allowEmpty) { hint.textContent = 'Type a rough first message first; the suggestion tidies and completes it.'; return; }
    btn.disabled = true;
    hint.textContent = 'Suggesting…';
    try {
      const { suggestion } = await post('/api/suggest', { ...body(), ...(draft ? { draft } : {}) });
      if (!suggestion) hint.textContent = 'No suggestion this time.';
      else if (!ta.value.trim()) useSuggestion(suggestion);
      else hint.replaceChildren(h('span', {}, `Suggestion: ${suggestion} `), h('button', { type: 'button', class: 'ghost', onclick: () => useSuggestion(suggestion) }, 'Use it'));
    } catch (e) {
      hint.textContent = `No suggestion this time: ${e.message}`; // say why, never fail silently
    } finally {
      btn.disabled = false;
    }
  });
  return h('div', { class: 'suggest-row' }, btn, hint);
}

function openCompose(c, kind, prefill = '', startImages = []) {
  const ta = h('textarea', { 'aria-label': kind === 'changes' ? 'What should change' : 'Reply', placeholder: kind === 'changes' ? 'What should change?' : `Type or dictate your reply… (type / for ${HARNESS[c.harness]} commands)` });
  ta.value = prefill;
  // Suggested reply on request (see suggestControl), on every reply box of a chat you can reply to, whatever its
  // status, and on the "what should change" box of Request changes.
  const suggestRow = (kind === 'reply' || kind === 'changes') && c.canReply
    ? suggestControl(ta, { label: kind === 'changes' ? 'Suggest what to change' : 'Suggest a reply', body: () => ({ id: c.id, ...(kind === 'changes' ? { purpose: 'changes' } : {}) }) })
    : null;
  const { mic, canMic, stopMic } = micFor(ta);
  const pics = imagePicker(startImages);
  const err = h('p', { class: 'error', role: 'alert' });
  const next = h('button', { type: 'button', class: 'send-btn' }, icon('send'), h('span', {}, 'Submit…'));
  const compose = h('div', {},
    // Answering a question: show it above the box.
    kind === 'reply' && c.ask && c.status === 'blocked' ? h('p', { class: 'q-text' }, plain(c.ask)) : null,
    ta,
    pics.list,
    suggestRow,
    kind === 'reply' ? slashHelper(c, ta) : null,
    micNote(canMic),
    err,
    h('div', { class: 'row compose-actions' }, pics.button, mic, next),
  );
  next.addEventListener('click', () => {
    stopMic();
    const text = ta.value.trim();
    if (!text) { err.textContent = 'Type a message first.'; return; }
    if (pics.busy()) { err.textContent = 'Wait for the images to finish adding.'; return; }
    const images = pics.images();
    const preview = kind !== 'changes' ? text
      : !c.pendingPrompt ? `Request changes: ${text}`
        : isMenu(c) ? `Press “No” on the approval menu, then send:\n\nRequest changes: ${text}`
          : `Deny this request:\n\n${c.pendingPrompt}\n\nthen send:\n\nRequest changes: ${text}`;
    const block = confirmBlock(c, kind, preview, text, () => openCompose(c, kind, text, images), images);
    compose.replaceWith(block);
    if (isMenu(c)) block.after(fullScreen(c, { typed: true }));
  });
  const said = c.lastReply ? h('div', { class: 'bubble quote' }, h('span', { class: 'who' }, `${HARNESS[c.harness]} said`), c.lastReply) : null;
  openSheet(`${kind === 'changes' ? 'Request changes' : 'Reply'} · ${c.title}`, said, compose);
  // What the agent said opens at its end (its question, with the latest lines above it); scroll up for the rest.
  if (said) said.scrollTop = said.scrollHeight;
  ta.focus({ preventScroll: true });
  sheetBody.scrollTop = sheetBody.scrollHeight;
}

// ---------- boot ----------
// Board defaults first (they decide the starting time window), then the first load. Also run after a login, so a
// device that had to log in when it opened still gets the saved defaults.
async function loadSettings() {
  try { state.settings = await api('/api/settings'); } catch { state.settings = null; }
  state.age = pickAge(state.deviceAge, state.settings);
  showAge();
}
async function start() {
  // Demo mode (npm run demo): no PIN, made-up agents; a small "Demo" tag says so (hidden with ?clean for screenshots).
  try {
    const hello = await (await fetch('/api/hello')).json();
    state.demo = !!hello.demo;
    state.strict = hello.session === 'strict';
    state.idleMinutes = hello.idleMinutes || 5;
    if (state.strict) storeToken(''); // strict keeps the token in memory only: forget any old stored one
    if (state.demo && !new URLSearchParams(location.search).has('clean')) {
      $('logoRefresh').after(h('span', { class: 'demo-tag', title: 'Sample chats only. No live connections.' }, 'Demo'));
    }
  } catch { /* the board answers below */ }
  await loadSettings();
  load(); // the board as the server last read it, at once
  // Opening the page (or pulling it down to refresh) reads every agent now: the spark spins until the
  // new board lands, then pulses and sets off from 12 o'clock.
  await readAgentsNow();
}

/** Have the server read every agent now: the spark spins until the new board lands (then pulses, from 12). */
async function readAgentsNow() {
  if (state.readingNow) return;
  state.readingNow = true;
  startSpin();
  await load({ readNow: true });
  state.readingNow = false; // also when the read never went out (the page was hidden, the PIN box is open)
  stopSpin(); // (when new data landed, startClock already did this and restarted the countdown)
}

// The logo refreshes (an app installed from Chrome or the Home Screen has no reload button): back to the top, every
// agent read now. The press animation is separate so it never delays or repeats a refresh.
$('refreshBtn').addEventListener('click', () => { window.scrollTo({ top: 0, behavior: 'smooth' }); readAgentsNow(); });

// ---------- Light / dark (public/theme.js applies it; chosen per device) ----------
/** The shortcut in the board menus and computer header says what pressing it does next. */
const themeButtons = [$('themeBtn'), $('themeBtnQuick')];
function labelThemeButton() {
  const toLight = window.agenthubTheme?.current() !== 'light';
  const label = toLight ? 'Switch to light mode' : 'Switch to dark mode';
  for (const b of themeButtons) { b.setAttribute('aria-label', label); b.title = label; }
}
for (const b of themeButtons) {
  b.addEventListener('click', () => window.agenthubTheme?.set(window.agenthubTheme.current() === 'light' ? 'dark' : 'light'));
}
window.addEventListener('agenthub-theme', labelThemeButton);
labelThemeButton();
$('logoRefresh').addEventListener('click', () => {
  window.scrollTo({ top: 0, behavior: 'smooth' });
  readAgentsNow();
});
attachLogo($('logoRefresh'), () => window.agenthubTheme.playfulLogo());

// ---------- pull down to refresh, in the Home Screen app ----------
// Safari and Chrome pull to refresh by reloading the page (which reads the agents, above). Opened from the Home
// Screen the page has no browser around it, so it does the same itself: pull down from the top of the board, let go
// past the line, and every agent is read now. Only from the very top, never inside an open sheet or a text box.
const PULL_AT = 70; // px of finger travel that counts as a pull
const pullHint = h('div', { class: 'pull-hint', 'aria-hidden': 'true' }, h('span', { class: 'pull-arrow' }, '↓'), h('span', { class: 'pull-text' }, 'Pull to refresh'));
document.body.append(pullHint);
const homeScreenApp = () => navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
let pullFrom = null;
let pulled = 0;
document.addEventListener('touchstart', (ev) => {
  pullFrom = null;
  if (!homeScreenApp() || ev.touches.length !== 1 || window.scrollY > 0 || sheet.open || $('login').open) return;
  if (ev.target.closest('textarea, input, select, dialog')) return;
  pullFrom = ev.touches[0].clientY;
  pulled = 0;
}, { passive: true });
document.addEventListener('touchmove', (ev) => {
  if (pullFrom === null) return;
  pulled = ev.touches[0].clientY - pullFrom;
  if (pulled <= 0 || window.scrollY > 0) { pullHint.classList.remove('show', 'ready'); return; }
  pullHint.style.setProperty('--pull', `${Math.min(pulled, PULL_AT * 1.6) * 0.5}px`);
  pullHint.classList.add('show');
  pullHint.classList.toggle('ready', pulled >= PULL_AT);
  pullHint.querySelector('.pull-text').textContent = pulled >= PULL_AT ? 'Release to refresh' : 'Pull to refresh';
}, { passive: true });
const endPull = () => {
  if (pullFrom === null) return;
  const go = pulled >= PULL_AT && window.scrollY <= 0;
  pullFrom = null;
  pullHint.classList.remove('show', 'ready');
  pullHint.style.setProperty('--pull', '0px'); // slides back up as it fades
  if (go) { toast('Reading every agent…'); readAgentsNow(); }
};
document.addEventListener('touchend', endPull, { passive: true });
document.addEventListener('touchcancel', () => { pullFrom = null; pullHint.classList.remove('show', 'ready'); pullHint.style.setProperty('--pull', '0px'); }, { passive: true });
$('viewChips').addEventListener('click', (ev) => {
  const b = ev.target.closest('button'); if (!b) return;
  state.view = b.dataset.view;
  try { localStorage.setItem('agenthub_view', state.view); } catch { /* private mode */ }
  render();
});
// Cards per screen on a computer: 3 tall, 4 as 2 × 2 (default) or 6 as 2 rows of 3. Kept on this device.
const GRIDS = ['3', '4', '6'];
function setGrid(grid) {
  const g = GRIDS.includes(grid) ? grid : '4';
  document.documentElement.dataset.grid = g;
  for (const b of $('gridChips').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.grid === g));
  return g;
}
setGrid((() => { try { return localStorage.getItem('agenthub_grid') || ''; } catch { return ''; } })());
$('gridChips').addEventListener('click', (ev) => {
  const b = ev.target.closest('button'); if (!b) return;
  const g = setGrid(b.dataset.grid);
  try { localStorage.setItem('agenthub_grid', g); } catch { /* private mode */ }
  showTextEnds($('board')); // the cards just changed size: show each one's end again
});

// The sticky bar's real height, so a screen of cards fills what is left below it.
const topBar = document.querySelector('.topbar'); // the sticky bar: cards fill the screen below it
new ResizeObserver(() => {
  document.documentElement.style.setProperty('--top-h', `${topBar.offsetHeight}px`);
  showTextEnds($('board')); // the cards just changed height: show each one's end again
}).observe(topBar);
document.fonts?.ready.then(() => showTextEnds($('board')));
start();
// A request can hang without reporting an error. Let old readings expire even in an open menu.
setInterval(() => { if (state.boardHealth === 'ok') showHealth(); load(); }, 5000);
setInterval(() => { if (state.data && !sheet.open) renderSoon(); }, 30000); // keep wait timers fresh
document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
