// Muse Code lane: talks to Muse Code through its own protocol (`muse serve`, see lib/muse_rpc.js).
// session/list to list, session/read for prompts and replies, approval/listPending for what waits on you,
// turn/start to reply, approval/decide and userInput/answer to answer. It reaches Muse Code sessions only: the chats
// of Meta's desktop app are not on this computer.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import { config } from '../config.js';
import { projectFor } from '../projects.js';
import { classify, clip, clipTail, replyEnd, askOf, mapLimit, isSyntheticPrompt, earlierTurns, REPLY_MAX } from '../util.js';
import { findLinks } from '../preview.js';
import { questionFromReply } from '../choices.js';
import { createMuseHost, uuidv7 } from '../muse_rpc.js';

let host = createMuseHost({ bin: () => config.muse.bin });
/** Tests put a stand-in server here. */
export function useHost(next) { host = next; watch(); loaded.clear(); readCache.clear(); }

// Sessions this board's own `muse serve` holds (it resumed or started them to send something). A session can be
// held by one program at a time, so each is let go once its turn ends and Muse Code's terminal can open it again.
const loaded = new Set();
const readCache = new Map(); // session id -> { stamp, sum }

function watch() {
  host.on('turn/completed', ({ sessionId }) => { readCache.delete(sessionId); release(sessionId); });
  host.on('session/closed', ({ sessionId }) => { loaded.delete(sessionId); readCache.delete(sessionId); });
  host.on('approval/requested', ({ sessionId }) => readCache.delete(sessionId));
  host.on('userInput/requested', ({ sessionId }) => readCache.delete(sessionId));
  host.on('host/stopped', () => { loaded.clear(); readCache.clear(); });
}
watch();

function release(sessionId) {
  if (!loaded.delete(sessionId)) return;
  host.request('session/leave', { commandId: uuidv7(), sessionId }).catch(() => {});
}

/** Muse Code's errors in plain words. */
function plain(e) {
  if (e.kind === 'sessionInUse') return new Error('This chat is open in Muse Code somewhere else (its terminal, or another app). Answer it there, or close it there and try again.');
  if (e.kind === 'approvalAlreadyResolved' || e.kind === 'approvalNotFound' || e.kind === 'approvalRequirementStale' || e.kind === 'approvalChoiceInvalid') {
    return new Error('That request was already answered or has changed. Nothing was sent. Refresh.');
  }
  if (e.kind === 'userInputAlreadySettled' || e.kind === 'userInputNotFound') return new Error('That question was already answered. Nothing was sent. Refresh.');
  if (e.code === -32029 || /not trusted/i.test(e.message)) return new Error('Muse Code does not trust that folder yet. Open it once with `muse` in a terminal and accept the folder, then try again.');
  return e;
}

/** Take the session into this board's Muse Code process, so it can be sent to. */
async function hold(sessionId) {
  if (loaded.has(sessionId)) return;
  try {
    await host.request('session/resume', { commandId: uuidv7(), sessionId, excludeItems: true }, 30000);
  } catch (e) { throw plain(e); }
  loaded.add(sessionId);
}

function toMessages(items) {
  return (items || [])
    .filter((i) => !i.retracted && (i.kind === 'userMessage' || (i.kind === 'agentMessage' && i.messagePhase !== 'commentary')))
    .map((i) => ({ role: i.kind === 'userMessage' ? 'you' : 'agent', text: String(i.displayText || i.text || ''), ts: i.recordedAt ? Date.parse(i.recordedAt) : null }))
    .filter((m) => m.text.trim());
}

/** One line of text from Muse Code, safe inside a sentence of the board's own: no line breaks, control or direction marks. */
const oneLine = (t) => String(t ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim();

/** The requirement a decision would be for, only when Muse Code names it properly; null otherwise. */
function requirementOf(a) {
  const r = a.currentRequirementId;
  return r && r.approvalId === a.approvalId && Number.isInteger(r.sourceIndex) ? r.sourceIndex : null;
}

/** A fragment of Muse Code's inside the board's own sentence: one line, in quotes, so it reads as quoted. */
const quoted = (t) => JSON.stringify(oneLine(t));
/** The agent's own text for the detail block, with invisible characters (control, direction, zero-width) made visible. */
const visible = (t) => String(t ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (ch) => (ch === '\n' || ch === '\t' ? ch : `\\u{${ch.codePointAt(0).toString(16)}}`));
const text = (v) => (typeof v === 'string' && v.trim() ? v : '');
/** True when a value says something: not null, '', {} or []. */
const substantive = (v) => v !== null && v !== undefined && (typeof v === 'object' ? Object.keys(v).length > 0 : String(v).trim() !== '');

/** Everything Muse Code sent about a request, in full: for a kind the board doesn't know, or one missing its main field. */
function dump(a) {
  const s = a.subject || {};
  let args = a.rawArgs;
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch { /* not JSON: kept as text */ } }
  const said = Object.entries(s).some(([k, v]) => k !== 'kind' && k !== 'toolName' && substantive(v)) || substantive(args);
  const raw = typeof a.rawArgs === 'string' ? a.rawArgs : (substantive(a.rawArgs) ? JSON.stringify(a.rawArgs) : '');
  return { detail: [Object.keys(s).length ? JSON.stringify(s, null, 2) : '', raw].filter(Boolean).join('\n'), said };
}

/** The part of a multi-part command this decision is for, or why it can't be told. A one-part command has none. */
function stageOf(a, index) {
  const stages = a.subject?.stages || [];
  if (!stages.length) return { stage: null, problem: '' };
  const unknown = { stage: null, problem: 'Muse Code did not say which part of the command this decision is for' };
  const matches = stages.filter((x) => x.requirementId?.approvalId === a.approvalId && Number.isInteger(x.requirementId?.sourceIndex) && x.requirementId.sourceIndex === index);
  if (matches.length !== 1) return unknown;
  const [stage] = matches;
  const whole = Number.isInteger(stage.position) && Number.isInteger(stage.totalStages) && Array.isArray(stage.argv) && stage.argv.length > 0;
  return whole ? { stage, problem: '' } : unknown;
}

/**
 * What an approval asks for: `ask` is the board's own sentence (every fragment of Muse Code's in it is one line, in
 * quotes), `detail` is only what the agent supplied, kept apart so it can never pass for the board's words. `problem`
 * says why the board won't answer this one ('' when it can): it never answers a request it can't show.
 */
export function describeApproval(a) {
  const s = a.subject || {};
  const index = requirementOf(a);
  let ask;
  let detail = '';
  let problem = index === null ? 'Muse Code did not say which step this decision is for' : '';
  // A known kind without its main field (the command, the path, the address) is shown in full like an unknown one.
  const missing = (what) => { problem ||= `Muse Code did not say ${what}`; detail = dump(a).detail; };
  if (s.kind === 'shell') {
    ask = 'Muse Code wants to run a command.';
    if (text(s.command)) detail = [s.command, text(s.workspaceRoot) ? `in ${s.workspaceRoot}` : ''].filter(Boolean).join('\n');
    else missing('which command');
    const found = stageOf(a, index);
    problem ||= found.problem;
    if (found.stage && (found.stage.totalStages !== 1 || found.stage.position !== 1)) {
      ask += ` This decision is for part ${found.stage.position} of ${found.stage.totalStages}: ${oneLine(JSON.stringify(found.stage.argv))}.`;
    }
  } else if (s.kind === 'fileAccess') {
    // Only Muse Code's own two words are turned into a sentence; anything else is shown as it came.
    ask = s.access === 'read' ? 'Muse Code wants to read a file.' : s.access === 'write' ? 'Muse Code wants to write a file.'
      : `Muse Code wants ${quoted(s.access ?? 'unknown')} access to a file.`;
    if (text(s.path)) detail = s.path; else missing('which file');
  } else if (s.kind === 'network') {
    ask = 'Muse Code wants to reach a network address.';
    if (text(s.host)) detail = `${text(s.protocol) ? `${s.protocol}://` : ''}${s.host}${s.port ? `:${s.port}` : ''}`; else missing('which address');
  } else if (s.kind === 'unixSocket') {
    ask = 'Muse Code wants to use a local socket.';
    if (text(s.path)) detail = s.path; else missing('which socket');
  } else if (s.kind === 'process') {
    ask = 'Muse Code wants to control a process.';
    if (text(s.target)) detail = s.target; else missing('which process');
  } else if (s.kind === 'computerUseTakeover') {
    ask = 'Muse Code wants to take over control of the computer from another session.';
    detail = s.holder ? JSON.stringify(s.holder, null, 2) : '';
  } else {
    // A kind the board doesn't know: everything Muse Code sent about it, in full, never shortened.
    const tool = s.toolName || a.toolName;
    ask = `Muse Code wants to use ${tool ? `the tool ${quoted(tool)}` : 'a tool'}${s.kind ? ` (kind ${quoted(s.kind)})` : ''}.`;
    const all = dump(a);
    detail = all.detail;
    if (!all.said) problem ||= 'Muse Code sent no details of what it would do';
  }
  if (a.protectedWrite) ask += ' This writes to a protected file.';
  if (a.judgeEscalated) ask += ` Muse Code's automatic reviewer passed this to you${a.reviewerReason ? `, saying ${quoted(a.reviewerReason)}.` : '.'}`;
  if (a.subagentOrigin) ask += ' Asked by a subagent of this chat.';
  return { ask, detail: visible(detail), problem };
}

const approvalText = (a) => { const d = describeApproval(a); return [d.ask, d.detail].filter(Boolean).join('\n'); };
const isYes = (c) => /^approved/.test(c.decision);
const isNo = (c) => /^denied/.test(c.decision);
const choiceLabel = (c) => (c.rulePreview ? `${c.label} (${c.rulePreview})` : c.label);

/**
 * Exactly what the card showed of an approval. `print` is one fingerprint of all of it: which approval, which
 * requirement, the text, every choice as offered, and everything Muse Code sent about the subject (shown or not).
 */
function approvalRef(a) {
  const choices = (a.availableChoices || []).map((c) => [c.choiceId, c.decision, c.scope, !!c.acceptsFeedback, choiceLabel(c)]);
  const text = approvalText(a);
  const sourceIndex = requirementOf(a);
  const print = crypto.createHash('sha256')
    .update(JSON.stringify([a.approvalId, sourceIndex, text, choices, a.subject ?? null, a.rawArgs ?? null, a.toolName ?? null])).digest('hex');
  return { approvalId: a.approvalId, sourceIndex, text, print };
}

/** An approval's own choices as a card question; picking one sends exactly that choice. */
function approvalQuestion(a) {
  const choices = a.availableChoices || [];
  if (!choices.length) return null;
  // The card already shows the request itself (`request`), so the question is only the choice. `expect` is the
  // fingerprint of everything shown: the page sends it back, so an answer is for the card you were looking at.
  return { kind: 'approval', text: 'Allow this?', options: choices.map(choiceLabel), values: choices.map((c) => c.choiceId), multi: false, freeText: -1,
    unsupported: describeApproval(a).problem, expect: approvalRef(a).print, approvalId: a.approvalId };
}

/** A question the agent asked through Muse Code's question tool. Several at once are answered in Muse Code. */
function inputQuestion(u) {
  const q = (u.questions || [])[0];
  if (!q) return null;
  return { kind: 'userInput', text: q.question, options: (q.options || []).map((o) => o.label), multi: q.selection?.mode === 'multiple', freeText: -1,
    unsupported: u.questions.length > 1 ? 'it asks several questions at once' : '', expect: q.question, userInputId: u.userInputId, questionId: q.id };
}

async function pendingOf(sessionId) {
  const res = await host.request('approval/listPending', { sessionId });
  return { approvals: res.approvals || [], userInputs: res.userInputs || [] };
}

/** Why the chat's last turn failed, as a note for the card ('' when it didn't). */
function turnFailure(lastTurn) {
  if (lastTurn?.terminal !== 'failed') return '';
  if (lastTurn.error?.kind === 'authRequired') return 'Muse Code is not signed in, so it did not answer. Run `muse` in a terminal and sign in, then reply again.';
  return `Muse Code's last turn failed: ${clip(lastTurn.error?.message || lastTurn.reason || 'no reason given', 240)}`;
}

async function summarize(s) {
  const stamp = `${s.updatedAt}|${s.status}|${(s.attention || []).join(',')}`;
  const hit = readCache.get(s.sessionId);
  if (hit && hit.stamp === stamp) return hit.sum;
  const read = await host.request('session/read', { sessionId: s.sessionId, excludeItems: false }, 30000);
  const items = read.history?.items || read.history?.snapshot?.state?.items || [];
  const msgs = toMessages(items);
  const lastPrompt = [...msgs].reverse().find((m) => m.role === 'you' && !isSyntheticPrompt(m.text));
  const lastReply = [...msgs].reverse().find((m) => m.role === 'agent');
  const last = items[items.length - 1];
  const pending = (read.pendingRequests || []).length ? await pendingOf(s.sessionId) : { approvals: [], userInputs: [] };
  const sum = {
    lastPrompt: lastPrompt?.text || '',
    lastReply: lastReply?.text || '',
    agentSpokeLast: msgs.length > 0 && msgs[msgs.length - 1].role === 'agent' && last?.status !== 'inProgress',
    midTurn: !!read.session?.activeTurnId || last?.status === 'inProgress',
    approval: pending.approvals[0] || null,
    userInput: pending.approvals.length ? null : pending.userInputs[0] || null,
    failed: turnFailure(read.lastTurn),
    links: findLinks(lastReply?.text, lastPrompt?.text),
    earlier: earlierTurns(msgs),
  };
  // A session with something pending is re-read every time: answering it elsewhere does not always move updatedAt.
  if (!sum.approval && !sum.userInput) readCache.set(s.sessionId, { stamp, sum });
  return sum;
}

async function listSessions(cutoff) {
  const sessions = [];
  let cursor = null;
  do {
    const page = await host.request('session/list', { limit: 100, updatedAfter: new Date(cutoff).toISOString(), ...(cursor ? { cursor } : {}) });
    sessions.push(...(page.sessions || []));
    cursor = page.nextCursor || null;
  } while (cursor && sessions.length < config.maxPerLane);
  return sessions;
}

export async function collect() {
  let all;
  try {
    all = await listSessions(Date.now() - config.lookbackMs);
  } catch (e) {
    const reason = `Muse Code did not answer (${config.muse.bin} serve): ${e.message}`;
    return { connected: false, reason, cards: [], health: 'down', why: `The board can't reach Muse Code: ${e.message}` };
  }
  // Subagent sessions belong to their parent chat.
  const sessions = all.filter((s) => s.kind !== 'subagent')
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, config.maxPerLane);

  const cards = await mapLimit(sessions, 4, async (s) => {
    let sum = { lastPrompt: '', lastReply: '', agentSpokeLast: false, midTurn: false, approval: null, userInput: null, failed: '', links: [], earlier: [] };
    let note = '';
    try { sum = await summarize(s); } catch (e) { note = `Could not read this chat: ${e.message}`; }
    const lastActivity = Date.parse(s.lastActivityAt || s.updatedAt) || Date.now();
    const asking = !!sum.approval || !!sum.userInput;
    const recent = Date.now() - lastActivity < config.workingWindowMs;
    const { status, waitingSince } = classify({
      // `running` is known for sessions this board holds; for one held by Muse Code's terminal, an unfinished turn
      // with recent activity is the sign.
      running: !asking && (s.status === 'running' || (sum.midTurn && recent)),
      ended: false, // Muse Code has no "closed" for a chat: any session can be resumed
      agentSpokeLast: sum.agentSpokeLast || asking,
      lastActivity,
    }, config);
    const described = sum.approval ? describeApproval(sum.approval) : null;
    const request = described ? { ask: described.ask, detail: described.detail } : null;
    const question = sum.approval ? approvalQuestion(sum.approval)
      : sum.userInput ? inputQuestion(sum.userInput)
        : (!sum.agentSpokeLast || status === 'working' ? null : questionFromReply(sum.lastReply, replyEnd(sum.lastReply)));
    return {
      id: `muse:${s.sessionId}`,
      harness: 'muse',
      ref: s.sessionId,
      title: s.name || s.title || clip(s.firstUserPrompt || '', 80) || s.sessionId,
      cwd: s.workspaceRoot || '',
      project: projectFor(s.workspaceRoot || ''),
      status,
      waitingSince,
      lastActivity,
      lastPrompt: clip(sum.lastPrompt),
      lastReply: clipTail(sum.lastReply, REPLY_MAX),
      earlier: sum.earlier || [],
      replyEnd: replyEnd(sum.lastReply),
      ask: askOf(sum.lastReply),
      links: sum.links,
      needsApproval: !!sum.approval,
      pendingPrompt: sum.approval ? approvalText(sum.approval) : '',
      // A Muse Code approval is a structured request whose full text is on the card (not a terminal menu).
      approvalStyle: 'request',
      request,
      approvalRef: sum.approval ? approvalRef(sum.approval) : null,
      question,
      model: s.modelId || '',
      source: s.branch ? `branch ${s.branch}` : '',
      canReply: true,
      replyBlockedReason: '',
      note: note || sum.failed,
    };
  });
  return {
    connected: true,
    reason: `Live through ${config.muse.bin} serve: ${cards.length} ${cards.length === 1 ? 'session' : 'sessions'} in the last ${Math.round(config.lookbackMs / 86400000)} days`,
    cards,
    health: 'ok',
    why: 'Muse Code answers: the board can reply and approve in chats that are not open somewhere else.',
  };
}

export async function messages(card, n = 14) {
  const read = await host.request('session/read', { sessionId: card.ref, excludeItems: false }, 30000);
  return toMessages(read.history?.items || read.history?.snapshot?.state?.items || []).slice(-n);
}

/** Images as Muse Code's own image parts (sent inside the turn). */
async function imageParts(images) {
  return Promise.all(images.map(async (i) => ({ type: 'image', mediaType: i.mime, base64Data: (await fs.readFile(i.path)).toString('base64') })));
}

async function say(sessionId, message, images = []) {
  await hold(sessionId);
  try {
    // A busy chat finishes its turn first (Muse Code's own queue); nothing is interrupted.
    return await host.request('turn/start', { commandId: uuidv7(), sessionId, ifBusy: 'queue', input: [{ type: 'text', text: message }, ...await imageParts(images)] }, 60000);
  } catch (e) { throw plain(e); } finally { readCache.delete(sessionId); }
}

/**
 * The approval the card showed, only if it is still waiting unchanged. `expect` is what the page says you saw: the
 * request's text (Approve, Changes, Defer) or its fingerprint (Answer). The live approval must have the fingerprint
 * the card had, and Muse Code must have named the step the decision is for.
 */
async function sameApproval(card, expect) {
  const changed = new Error('The request changed since you looked (answered or replaced). Nothing was sent. Refresh.');
  const seen = card.approvalRef;
  if (!seen || (expect !== seen.text && expect !== seen.print)) throw changed;
  const { approvals } = await pendingOf(card.ref);
  const a = approvals.find((x) => x.approvalId === seen.approvalId);
  if (!a || approvalRef(a).print !== seen.print) throw changed;
  const { problem } = describeApproval(a);
  if (problem) throw new Error(`This request can't be answered from the board (${problem}). Answer it in Muse Code.`);
  return a;
}

async function decide(card, approval, choice, feedback = '') {
  await hold(card.ref);
  try {
    return await host.request('approval/decide', {
      commandId: uuidv7(), sessionId: card.ref, approvalId: approval.approvalId, choiceId: choice.choiceId,
      // The requirement the card showed (checked equal to the current one just before): Muse Code refuses a stale one.
      requirementId: { approvalId: approval.approvalId, sourceIndex: card.approvalRef.sourceIndex }, ...(feedback && choice.acceptsFeedback ? { feedback } : {}),
    }, 30000);
  } catch (e) { throw plain(e); } finally { readCache.delete(card.ref); }
}

/**
 * Act on a Muse Code session. Only called after the user confirms in the UI.
 * Approve picks Muse Code's own "allow once" choice; Changes picks its deny choice and hands it your words.
 * Both go only if the pending request is still exactly the one the card showed.
 */
export async function send(card, { kind, message, images = [], expectPrompt, expectText }) {
  if (expectPrompt && (kind === 'approve' || kind === 'changes')) {
    const approval = await sameApproval(card, expectText);
    const choices = approval.availableChoices || [];
    if (kind === 'approve') {
      const once = choices.find((c) => isYes(c) && c.scope === 'once');
      if (!once) throw new Error('Muse Code offers no "allow once" for this request. Pick one of its choices with Answer.');
      return decide(card, approval, once);
    }
    const no = choices.find((c) => isNo(c) && c.acceptsFeedback) || choices.find(isNo);
    if (!no) throw new Error('Muse Code offers no way to refuse this request from here. Answer it in Muse Code.');
    const res = await decide(card, approval, no, message);
    // A deny choice that takes no words: the request is refused, then your message follows as a normal reply.
    if (!no.acceptsFeedback) await say(card.ref, message);
    return res;
  }
  return say(card.ref, message, images);
}

/** Answer the card's question: one of an approval's own choices, or the agent's multiple-choice question. */
export async function choose(card, { pick }) {
  const q = card.question;
  if (q.kind === 'approval') {
    const approval = await sameApproval(card, q.expect);
    const choice = (approval.availableChoices || []).find((c) => c.choiceId === q.values[pick]);
    if (!choice) throw new Error('That choice is not offered any more. Nothing was sent. Refresh.');
    return decide(card, approval, choice);
  }
  if (q.kind === 'userInput') {
    const { userInputs } = await pendingOf(card.ref);
    const u = userInputs.find((x) => x.userInputId === q.userInputId);
    if (!u || u.questions?.[0]?.question !== q.expect) throw new Error('The question changed since you looked. Nothing was sent. Refresh.');
    await hold(card.ref);
    const answer = q.multi ? { selectedLabels: pick.map((i) => q.options[i]) } : { selectedLabel: q.options[pick] };
    try {
      return await host.request('userInput/answer', { commandId: uuidv7(), sessionId: card.ref, userInputId: q.userInputId, answers: [{ questionId: q.questionId, ...answer }] }, 30000);
    } catch (e) { throw plain(e); } finally { readCache.delete(card.ref); }
  }
  throw new Error('This question cannot be answered here.');
}

/** Defer: refuse a pending approval with the hold-off message; otherwise the message is a normal reply. */
export async function defer(card, message) {
  if (card.needsApproval && card.pendingPrompt) return send(card, { kind: 'changes', message, expectPrompt: true, expectText: card.pendingPrompt });
  return say(card.ref, message);
}

/**
 * A side question, answered by Muse Code's plain model call: no session, no tools, no files, so nothing can be done.
 * Muse Code caps the answer at 1024 tokens.
 */
export async function sideAsk({ context }) {
  const commandId = uuidv7();
  let stop = () => {};
  const answer = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Muse Code did not answer in time. Try again in a minute.')), 170000);
    stop = host.on('model/completed', (p) => {
      if (p.commandId !== commandId) return;
      clearTimeout(timer);
      if (p.outcome === 'completed') resolve(String(p.text || '').trim());
      else reject(new Error(p.message || `Muse Code's answer ${p.outcome}.`));
    });
  });
  answer.catch(() => {});
  try {
    await host.request('model/complete', { commandId, maxTokens: 1024, messages: [{ role: 'user', text: context }] }, 30000);
    return await answer;
  } catch (e) { throw plain(e); } finally { stop(); }
}

/** Start a new Muse Code chat in a folder with a first message. Returns its session id. */
export async function startSession({ title, message, images = [], cwd }) {
  let res;
  try {
    res = await host.request('session/start', { commandId: uuidv7(), workspaceRoot: cwd || os.homedir() }, 60000);
  } catch (e) { throw plain(e); }
  const ref = res.session?.sessionId;
  if (!ref) throw new Error('Muse Code did not report the new chat.');
  loaded.add(ref);
  await say(ref, message, images);
  return { ref, title };
}
