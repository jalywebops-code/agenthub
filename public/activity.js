// Board display rules shared by the page and the tests.

/** Match known ACP programs even when renamed. Cursor's generic "agent" alias needs its name too. */
export function agentIconKey(harness, { kind, command, name } = {}) {
  if (kind === 'claude') return 'claude';
  if (kind === 'acp') {
    const program = String(command || '').split('/').pop();
    if (program === 'agy') return 'antigravity';
    if (program === 'gemini') return 'gemini';
    if (program === 'cursor-agent' || (program === 'agent' && /^cursor$/i.test(name))) return 'cursor';
    if (program === 'goose') return 'goose';
    if (program === 'opencode') return 'opencode';
    if (program === 'dsh') return 'deepseek';
    return 'acp';
  }
  return harness;
}

/** The button, its menu and Settings all report the same check. A working demo or
 * a cached board cannot confirm that an agent on the computer is ready. */
export function agentStatus(lane, { demo, boardHealth, restarting, staleBefore } = {}) {
  if (demo || lane?.health === 'demo') return { health: 'demo', label: 'Demo', why: 'Sample chats only. No live connection check.' };
  if ((boardHealth && boardHealth !== 'ok') || (staleBefore && (!lane?.checkedAt || lane.checkedAt < staleBefore))) {
    return { health: 'unknown', label: 'Unknown', why: 'AgentHub has no current reading. Refresh to check again.' };
  }
  if (restarting) return { health: 'restarting', label: 'Restarting', why: 'Waiting for the gateway to restart.' };
  const labels = { ok: 'Ready', idle: 'Idle', partial: 'Partial', down: 'Down', unknown: 'Unknown' };
  const health = lane?.connected === false ? 'down' : lane?.health;
  if (!Object.hasOwn(labels, health) || (health === 'ok' && !lane.connected)) {
    return { health: 'unknown', label: 'Unknown', why: 'No confirmed status for this agent.' };
  }
  return { health, label: labels[health], why: lane.why || lane.reason || '' };
}

// Only known channel names can become labels. Other lanes use "source" for diagnostics,
// including process ids, branch names and tool output, which belong in Details.
const CHANNELS = new Map(Object.entries({
  desktop: 'App', local: 'Local', cli: 'Terminal', tui: 'Terminal', terminal: 'Terminal',
  webchat: 'Web chat', web: 'Web', slack: 'Slack', telegram: 'Telegram', discord: 'Discord',
  signal: 'Signal', whatsapp: 'WhatsApp', imessage: 'iMessage', webhook: 'Webhook', teams: 'Teams',
  cron: 'Scheduled', kanban: 'Kanban', oneshot: 'One-shot', batch: 'Batch', acp: 'ACP',
}));

/** Where this conversation lives is independent of its account and whether it can be answered. */
export function sessionLabel(c, lane = {}) {
  const kind = lane.kind || c.harness;
  if (kind === 'slack') return c.slackAgent ? `${c.slackAgent} · Slack` : 'Slack · Thread';
  if (kind === 'acp') return `${lane.name || 'Agent'} · ACP${c.subagent ? ' · Subagent' : ''}`;
  if (kind === 'muse') return 'Muse Code · CLI';
  const name = { claude: 'Claude Code', codex: 'Codex', hermes: 'Hermes', openclaw: 'OpenClaw' }[kind] || lane.name || 'Agent';
  let source;
  if (kind === 'claude' || kind === 'codex') {
    if (c.inApp) source = 'App';
    else if (c.paneId) source = c.detached ? 'Detached tmux' : 'Terminal';
    else if (c.readOnly && c.readOnlyTag) source = c.readOnlyTag;
    else if (c.subagent) source = 'Subagent';
    else if (c.entrypoint === 'sdk-cli' || (kind === 'codex' && c.automated)) source = 'One-shot';
    else if (c.terminalLog) source = 'Terminal log';
    else if (c.entrypoint === 'cli' || c.source === 'cli') source = 'Terminal';
    else if (c.entrypoint === 'claude-vscode') source = 'VS Code';
    else if (c.source === 'vscode') source = 'App or editor';
  } else if (kind === 'hermes' || kind === 'openclaw') {
    source = kind === 'openclaw' && c.automated ? 'Subagent' : CHANNELS.get(String(c.source || '').toLowerCase());
  }
  return `${name} · ${source || 'Unknown source'}`;
}

const controllerNames = new Map(Object.entries({
  hermes: 'Hermes', openclaw: 'OpenClaw', codex: 'Codex', claude: 'Claude Code',
  gemini: 'Gemini CLI', antigravity: 'Antigravity', opencode: 'OpenCode', deepseek: 'DeepSeek Harness',
}));

/** Only a process relationship or a live task addressed to this exact helper counts. */
export function sessionController(c, lanes = {}) {
  const { agent, kind } = c.controller || {};
  const name = controllerNames.get(agent);
  if (name && kind === 'parent') return { agent, kind, name, caption: `via ${name}` };
  if (agent === 'hermes' && kind === 'kanban') return { agent, kind, name, caption: 'Hermes builder' };
  const d = c.delegation;
  if (d?.role === 'to' && d.state === 'working') {
    const from = d.from?.harness;
    const sender = Object.hasOwn(lanes, from) ? lanes[from].name : controllerNames.get(from);
    if (sender) return { agent: from, kind: 'delegation', name: sender, caption: `Task from ${sender}` };
  }
  return null;
}

/** Keep a single button per account even when some sessions are direct and others are builders. */
export function controllerCounts(cards, harness, lanes) {
  const counts = new Map();
  for (const c of cards || []) {
    if (c.harness !== harness || c.closedAt || c.status === 'done') continue;
    const owner = sessionController(c, lanes);
    if (!owner) continue;
    const key = `${owner.agent}:${owner.kind}`;
    if (!counts.has(key)) counts.set(key, { ...owner, count: 0 });
    counts.get(key).count++;
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || a.caption.localeCompare(b.caption));
}

/** Agent keys with at least one open (not closed) card that is working, and that needs you (blocked or review). */
export function activity(cards) {
  const counts = new Map();
  const needsYou = new Set();
  for (const c of cards || []) {
    if (c.closedAt) continue;
    if (c.status === 'working' && !c.needsApproval) counts.set(c.harness, (counts.get(c.harness) || 0) + 1);
    if (c.status === 'blocked' || c.status === 'review') needsYou.add(c.harness);
  }
  return { working: new Set(counts.keys()), counts, needsYou };
}

/** A missing reading is different from a confirmed zero. Only the demo supports comparing the old glow. */
export function runningIndicator(count, { boardHealth, health, demo, dots }) {
  if (boardHealth !== 'ok' || !['ok', 'partial', 'idle', 'demo'].includes(health)) return null;
  const label = count === 1 ? '1 session running' : `${count} sessions running`;
  let kind = 'none';
  if (count) kind = demo && dots === '0' ? 'glow' : count > 3 ? 'number' : 'dots';
  return { count, kind, label };
}

/** Whether your folded projects stay folded: not while Needs you, a status chip or a search is on, so nothing
 *  that needs you hides inside a folded project. */
export function foldApplies({ needs, q, status }) {
  return !needs && !q && status === 'all';
}

/** The time window to show: this device's own choice if it made one, else the board default, else 7 days. */
export function pickAge(deviceChoice, settings) {
  return deviceChoice || settings?.defaultAge || '7d';
}

/**
 * The buttons a card gets, in order. One way to answer per situation: a question gets Answer (its choices, or a
 * reply box), an approval gets Approve / Changes (or its own choices on the card), a report gets Approve / Reply,
 * anything else Reply. Blocked and Review cards also get Defer. A session the board can only read gets nothing that
 * would act. Ask and Details always. A helper's finished task gets "Send result" first (and no Continue: its job
 * is done).
 */
export function cardActions(c, now = Date.now()) {
  const tail = ['ask', 'details'];
  // A helper that finished a task for another chat leads with sending its result back (lib/delegate.js).
  const result = c.delegation?.role === 'to' && c.delegation.state === 'working' && c.delegation.result ? ['result'] : [];
  if (result.length) return [...result, ...cardActions({ ...c, delegation: null }).filter((k) => k !== 'continue')];
  if (!c.canReply) return tail;
  // A chat stopped on a usage limit: Continue now would fail, so it offers Continue at the reset (or Cancel once
  // planned). Its other buttons stay (lib/limits.js, lib/schedule.js).
  if (c.scheduled?.state === 'waiting') return ['unschedule', ...cardActions({ ...c, scheduled: null, limit: null }).filter((k) => k !== 'continue')];
  if (c.limit?.continueAt > now) return ['continue-at', ...cardActions({ ...c, limit: null }).filter((k) => k !== 'continue')];
  // Defer: the same rule as the server's canDefer (lib/defer.js); the page can't import server code.
  const defer = ['blocked', 'review'].includes(c.status) && !c.question?.unsupported && !c.closedAt
    && !(c.pendingPrompt && c.menuEscSafe === false) ? ['defer'] : [];
  if (c.needsApproval) return [...(['menu', 'approval', 'clarify'].includes(c.question?.kind) ? [] : ['approve']), 'changes', ...defer, ...tail];
  if (c.status === 'blocked') return ['answer', ...defer, ...tail];
  // Review: Approve only when a go-ahead is asked for; work to look at gets Review.
  if (c.status === 'review') {
    const first = c.reviewKind === 'check' ? ['review'] : c.reviewKind === 'approval' ? ['approve'] : [];
    return [...first, 'reply', ...defer, ...tail];
  }
  // An update: the agent stopped with a report and asks nothing; Continue pushes it on to its next gate.
  if (c.status === 'update') return ['continue', 'reply', ...tail];
  return ['reply', ...tail];
}

// What Defer and Resume send (the server sends its own copy, lib/defer.js; a test keeps the two identical).
export const DEFER_TEXT = "Let's hold off on this for now. Please pause here and don't take any further action until I come back to it.";
export const RESUME_TEXT = "Let's pick this back up where we left off.";
// Continue: an agent that stopped with a report and asks nothing is pushed on to its next gate.
export const CONTINUE_TEXT = "Keep going. If nothing needs me right now, carry on to your next gate (a decision, an approval, or something only I can do), then stop and tell me exactly what you need.";

const isNeedsYou = (c) => (c.status === 'blocked' || c.status === 'review') && !c.closedAt;
const LAST = ['Home', 'No project'];

/**
 * The main view: `needs` = every Blocked / Review card, most recent first; `projects`
 * = every project as { name, all, cards, above }: `all` its cards (for the counts), `cards` the ones not already in
 * Needs you, `above` how many of its cards are up there. Order: something running first, then most recent activity;
 * Home and No project last.
 */
/** Most recent first (you work on several projects at once: what you touched last goes on top). */
export function newestFirst(cards) {
  const when = (c) => c.lastActivity || c.waitingSince || 0;
  return [...cards].sort((a, b) => when(b) - when(a));
}

// Recent: what else moved in the last day, so work in progress shows without opening projects.
const RECENT_MS = 24 * 3600 * 1000;

export function boardLayout(cards, now = Date.now()) {
  const needs = newestFirst(cards.filter(isNeedsYou));
  // A saved chat with no transcript replay is still recent. Skip genuinely empty chats.
  // Automatic runs (Kanban, `codex exec`, `claude -p`, subagents) stay in their projects only.
  const recent = newestFirst(cards.filter((c) => !isNeedsYou(c) && !c.closedAt && !c.automated && now - (c.lastActivity || 0) < RECENT_MS
    && (c.status === 'working' || c.resumeOnReply || (c.lastReply || c.replyEnd || '').trim())));
  const groups = new Map();
  for (const c of cards) {
    if (!groups.has(c.project)) groups.set(c.project, []);
    groups.get(c.project).push(c);
  }
  const rank = (name, list) => [LAST.indexOf(name), list.some((c) => c.status === 'working') ? 0 : 1,
    -Math.max(...list.map((c) => c.lastActivity || 0))];
  const projects = [...groups.entries()]
    .sort(([an, al], [bn, bl]) => {
      const a = rank(an, al); const b = rank(bn, bl);
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
      return an.localeCompare(bn);
    })
    .map(([name, all]) => ({ name, all, cards: all.filter((c) => !isNeedsYou(c)), above: all.filter(isNeedsYou).length }));
  return { needs, recent, projects };
}

export const VIEWS = ['cards', 'compact', 'columns'];

/**
 * The view to draw: this device's own choice if it made one, else Compact on a phone and Cards on a computer.
 * Columns need a computer, so on a phone they fall back to Compact.
 */
export function effectiveView(choice, wide) {
  const v = VIEWS.includes(choice) ? choice : wide ? 'cards' : 'compact';
  return v === 'columns' && !wide ? 'compact' : v;
}

/** The Columns view's columns, left to right: [key, heading]. */
export const COLUMNS = [['blocked', 'Blocked'], ['review', 'Review'], ['update', 'Update'], ['working', 'Running'], ['quiet', 'Idle & done']];

/** Which column a card sits in: approvals with Blocked; idle, done and anything else quiet together. */
export function columnOf(c) {
  if (c.needsApproval || c.status === 'blocked') return 'blocked';
  return ['review', 'update', 'working'].includes(c.status) ? c.status : 'quiet';
}

/**
 * Cards you just answered, kept off the board until the agent's own state moves (its activity changes) or `ms` pass.
 * Without it a card hangs on the board after you answered, and you may answer it twice (which costs tokens).
 */
export function createGoneCards(ms = 20000, now = () => Date.now()) {
  const gone = new Map(); // card id -> { until, activity }
  return {
    hide(c) { gone.set(c.id, { until: now() + ms, activity: c.lastActivity || 0 }); },
    show(c) { gone.delete(c.id); },
    isGone(c) {
      const g = gone.get(c.id);
      if (!g) return false;
      if (now() > g.until || (c.lastActivity || 0) !== g.activity) { gone.delete(c.id); return false; }
      return true;
    },
  };
}
