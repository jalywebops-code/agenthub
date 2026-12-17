// A lane for any agent that speaks the Agent Client Protocol (lib/acp_rpc.js): Cursor's `agent acp`, Goose, Gemini CLI,
// OpenCode, DeepSeek Harness and others. One lane per agent you add in Settings; each is its own process the board starts.
//
// What the protocol allows decides what a lane can do:
//  - Chats the board starts are driven fully: replies, approvals, questions. They are remembered (acp-sessions.json) and
//    restored with session/load (history) or session/resume (no replay) when the agent supports it.
//  - Chats already on the computer appear only when the agent offers session/list. Cursor's does not.
//  - A permission request exists only for a turn this board started: the board cannot see an approval waiting in a
//    terminal session another program is running.
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { config } from '../config.js';
import { writeFileAtomicSync } from '../atomic.js';
import { projectFor } from '../projects.js';
import { classify, clip, clipTail, replyEnd, askOf, mapLimit, isSyntheticPrompt, earlierTurns, REPLY_MAX } from '../util.js';
import { findLinks } from '../preview.js';
import { questionFromReply } from '../choices.js';
import { createAcpHost, AcpError } from '../acp_rpc.js';
import { oneLine, quoted, visible } from '../safe_text.js';
import { secretMatchers, scrubWith } from '../secret_args.js';

const TURN_MS = 6 * 3600 * 1000; // a turn can run for hours; nothing is cut off
const MAX_REMEMBERED = 200;
const LOAD_AT_ONCE = 2;
const LOAD_TOP = 8; // histories are read for this many of the most recent chats
const LIST_EVERY_MS = 20 * 1000;
const RETRY_LOAD_MS = 5 * 60 * 1000;
const DETAIL_MAX = 6000; // a request longer than this is not shown in full, so it is not answered from the board

const CANCELLED = { outcome: { outcome: 'cancelled' } };
export const RESUME_HINT = 'Reply to resume this chat. Earlier messages stay in the agent.';

function openCodeChild(item) {
  const child = item?._meta?.['opencode/child-session'];
  return typeof child?.id === 'string' && typeof child.parentID === 'string' ? child.id : '';
}

// ---------- what a permission request says ----------
const KIND_PHRASE = {
  execute: 'to run a command', edit: 'to change a file', delete: 'to delete something', move: 'to move or rename something',
  read: 'to read something', search: 'to search', fetch: 'to fetch something from the network', think: 'to think',
  switch_mode: 'to change its mode', other: 'to use a tool',
};
const substantive = (v) => v !== null && v !== undefined && (typeof v === 'object' ? Object.keys(v).length > 0 : String(v).trim() !== '');

/**
 * What a permission request asks for: `ask` is the board's own sentence (what the agent supplied is one line, in quotes,
 * or one of the protocol's own tool kinds turned into words); `detail` is only what the agent supplied, kept apart so it
 * can never pass for the board's words; `problem` says why the board won't answer it ('' when it can).
 */
export function describeApproval(name, params) {
  const tc = params?.toolCall || {};
  const phrase = Object.hasOwn(KIND_PHRASE, tc.kind) ? KIND_PHRASE[tc.kind] : `to use a tool${tc.kind ? ` (kind ${quoted(tc.kind)})` : ''}`;
  const parts = [];
  let hidden = false; // something the agent sent that the board cannot show in full
  if (typeof tc.title === 'string' && tc.title.trim()) parts.push(tc.title);
  else if (tc.title !== undefined && tc.title !== null) hidden = true;
  let target = false; // a file it names: enough for an edit, a delete or a move, not for a command or a fetch
  let input = false; // the tool's own input (its command, its address)
  let diff = false; // a change it would write
  for (const l of Array.isArray(tc.locations) ? tc.locations : []) {
    if (l && typeof l.path === 'string') { parts.push(`${l.path}${Number.isInteger(l.line) ? `:${l.line}` : ''}`); target = true; } else hidden = true;
  }
  if (substantive(tc.rawInput)) { parts.push(typeof tc.rawInput === 'string' ? tc.rawInput : JSON.stringify(tc.rawInput, null, 2)); input = true; }
  for (const c of Array.isArray(tc.content) ? tc.content : []) {
    if (c?.type === 'content' && c.content?.type === 'text' && typeof c.content.text === 'string') { if (c.content.text) parts.push(c.content.text); }
    else if (c?.type === 'diff' && typeof c.path === 'string' && typeof c.newText === 'string' && (c.oldText === undefined || c.oldText === null || typeof c.oldText === 'string')) {
      parts.push(`change to ${c.path}:`, ...(typeof c.oldText === 'string' ? [`--- before:\n${c.oldText}`] : []), `--- after:\n${c.newText}`);
      diff = true;
    } else hidden = true; // an image, a terminal, a resource, or a shape the board doesn't know
  }
  const detail = parts.join('\n');
  let problem = '';
  if (hidden) problem = `${name} sent something the board can't show`;
  else if (!parts.length) problem = `${name} sent no details of what it would do`;
  // Only reading, searching and thinking may stand on a title alone; every other kind (and a missing or unknown one)
  // must say what it would act on. A command or a fetch needs its own input; a change may be a diff or a named file.
  else if (['execute', 'fetch'].includes(tc.kind) && !input) problem = `${name} did not say what it would ${tc.kind === 'execute' ? 'run' : 'fetch'}`;
  else if (!['read', 'search', 'think', 'execute', 'fetch'].includes(tc.kind) && !input && !diff && !target) problem = `${name} did not say what it would act on`;
  else if (detail.length > DETAIL_MAX) problem = `${name} sent more than the board can show in full`;
  else if (!Array.isArray(params?.options) || !params.options.length) problem = `${name} offered no choices`;
  const who = openCodeChild(tc) ? `${name} subagent` : name;
  return { ask: `${who} wants ${phrase}.`, detail: visible(detail), problem };
}

const optionsOf = (params) => (Array.isArray(params?.options) ? params.options : [])
  .filter((o) => o && typeof o.optionId === 'string' && typeof o.name === 'string')
  .map((o) => ({ optionId: o.optionId, name: oneLine(o.name), kind: typeof o.kind === 'string' ? o.kind : '' }));

/** Exactly what the card showed of a request: one fingerprint of the whole of it. */
function approvalRef(name, st, view) {
  const p = st.pending;
  const d = describeApproval(name, view);
  const text = [d.ask, d.detail].filter(Boolean).join('\n');
  const print = crypto.createHash('sha256').update(JSON.stringify([st.id, p.seq, view.toolCall ?? null, p.options])).digest('hex');
  return { text, print, problem: d.problem };
}

/** The agent's text as chunks: consecutive chunks of one message join. */
function appendChunk(st, role, update) {
  const c = update.content;
  const text = c?.type === 'text' ? String(c.text ?? '') : c?.type === 'image' ? '[an image]' : '';
  if (!text) return;
  const last = st.msgs.at(-1);
  const id = update.messageId || '';
  if (last && last.role === role && (!id || !last.messageId || last.messageId === id) && !last.closed) {
    last.text += text;
    if (id) last.messageId = id;
  } else {
    if (last) last.closed = true;
    st.msgs.push({ role, text, messageId: id, ts: Date.now() });
  }
}

/** Where the sessions this board started are remembered, so they come back after a restart. */
const fileRegistry = () => {
  const file = path.join(config.dataDir, 'acp-sessions.json');
  return {
    read() { try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); return j && typeof j === 'object' ? j : {}; } catch { return {}; } },
    write(all) { writeFileAtomicSync(file, `${JSON.stringify(all)}\n`); },
  };
};

/**
 * One lane for one agent. `account` is { id, label, bin, args } from the setup. `host` and `registry` are for tests.
 */
export function createAcpLane(account, { host: injected, registry } = {}) {
  const name = account.label;
  const host = injected || createAcpHost({ command: () => account.bin, args: () => account.args, version: '1' });
  const reg = registry || fileRegistry();
  const sessions = new Map(); // session id -> st
  let caps = {};
  let authMethods = [];
  let listedAt = 0;

  const stateOf = (id, seed = {}) => {
    let st = sessions.get(id);
    if (!st) {
      st = { id, cwd: '', title: '', msgs: [], loaded: false, loading: null, loadFailed: 0, replaying: false, turn: null, queue: [], pending: null,
        pendingSeq: 0, tools: new Map(), lastActivity: 0, stopReason: '', error: '', note: '', tool: '' };
      sessions.set(id, st);
    }
    // What is already known is kept; a newer time wins.
    for (const [k, v] of Object.entries(seed)) {
      if (v === undefined || v === '' || v === 0) continue;
      if (k === 'lastActivity') st.lastActivity = Math.max(st.lastActivity, v);
      else if (!st[k]) st[k] = v;
    }
    return st;
  };

  const remember = (st) => {
    try {
      const all = reg.read();
      const mine = (Array.isArray(all[account.id]) ? all[account.id] : []).filter((e) => e.sessionId !== st.id);
      mine.unshift({ sessionId: st.id, cwd: st.cwd, title: st.title, updatedAt: new Date(st.lastActivity || Date.now()).toISOString() });
      all[account.id] = mine.slice(0, MAX_REMEMBERED);
      reg.write(all);
    } catch (e) { console.error(`[acp ${account.id}] could not remember a session`, e.message); }
  };

  // ---------- what the agent tells us ----------
  // What the agent has said about each tool call so far: a permission request names a call, and what it said earlier
  // (its command, its change) is part of what you are asked to allow.
  const rememberTool = (st, u) => {
    if (typeof u.toolCallId !== 'string') return;
    if (typeof u.title === 'string' && u.title) st.tool = oneLine(u.title);
    const fields = {};
    for (const k of ['title', 'kind', 'status', 'content', 'locations', 'rawInput']) if (u[k] !== undefined && u[k] !== null) fields[k] = u[k];
    // The call being asked about changed after it was asked: the newer words win, so the request (and its fingerprint,
    // and the card you were looking at) change with it. This comes first: nothing below can lose it.
    const asked = st.pending?.raw?.toolCall;
    if (asked && asked.toolCallId === u.toolCallId) st.pending.raw = { ...st.pending.raw, toolCall: { ...asked, ...fields } };
    if (st.replaying) return; // an old chat being read back is history, not a call that may be asked about
    // A new call replaces what was said under that id; an update adds to it; a finished one is forgotten.
    const next = { ...(u.sessionUpdate === 'tool_call' ? {} : st.tools.get(u.toolCallId) || {}), ...fields };
    st.tools.delete(u.toolCallId);
    if (!['completed', 'failed'].includes(next.status)) st.tools.set(u.toolCallId, next);
    if (st.tools.size > 100) st.tools.delete(st.tools.keys().next().value);
  };
  /** The request's own tool call over what was said of it before. */
  const mergedParams = (st, params) => {
    const tc = params?.toolCall || {};
    const was = typeof tc.toolCallId === 'string' ? st.tools.get(tc.toolCallId) || {} : {};
    const merged = { ...was, ...Object.fromEntries(Object.entries(tc).filter(([, v]) => v !== undefined && v !== null)) };
    return { ...params, toolCall: merged };
  };
  /** The request as it stands now. It was pinned whole when it arrived (what the agent said of the call before, under the
   * request's own words) and later updates were applied to it, so nothing that is forgotten afterwards can change it. */
  const viewOf = (st) => st.pending.raw;
  const settle = (st, outcome) => {
    const p = st.pending;
    st.pending = null;
    p?.resolve(outcome);
  };
  host.on('session/update', ({ sessionId, update }) => {
    const st = sessions.get(sessionId);
    if (!st || !update || typeof update !== 'object') return;
    // OpenCode multiplexes child updates on the parent session. Only the tool
    // details belong here, because a child's permission request also arrives here.
    const child = openCodeChild(update);
    if (child && child !== sessionId && !['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) return;
    switch (update.sessionUpdate) {
      case 'user_message_chunk': appendChunk(st, 'you', update); break;
      case 'agent_message_chunk': appendChunk(st, 'agent', update); break;
      case 'tool_call': case 'tool_call_update': rememberTool(st, update); break;
      case 'session_info_update':
        if (typeof update.title === 'string' && update.title.trim()) st.title = oneLine(update.title);
        break;
      default: return;
    }
    if (!st.replaying) st.lastActivity = Date.now();
  });
  host.handle('session/request_permission', (params) => new Promise((resolve) => {
    const st = sessions.get(params?.sessionId);
    if (!st) { resolve(CANCELLED); return; }
    settle(st, CANCELLED); // one at a time: an older request that was never answered is closed
    const pinned = mergedParams(st, params);
    st.pending = { seq: ++st.pendingSeq, raw: pinned, options: optionsOf(pinned), resolve };
    st.lastActivity = Date.now();
  }));
  host.on('host/stopped', ({ reason }) => {
    caps = {}; authMethods = []; listedAt = 0;
    for (const st of sessions.values()) {
      st.tools.clear();
      st.loaded = false; st.loading = null; st.turn = null; st.pending = null; st.queue = [];
      st.error = `${name} stopped: ${clip(scrub(reason), 160)}`;
    }
  });

  // ---------- helpers ----------
  // Anything of the agent's shown elsewhere: one line, secrets hidden, including the arguments it was started with (lib/secret_args.js).
  const secrets = secretMatchers(account.args);
  const scrub = (t) => scrubWith(secrets, t);
  // The agent's own words about signing in (one line, quoted: they are its, not the board's), else its sign-in method's.
  const signInHint = (e) => {
    const said = scrub(typeof e?.data?.message === 'string' ? e.data.message : authMethods[0]?.description || '');
    return `${name} is not signed in.${said ? ` It says: ${JSON.stringify(clip(said, 200))}` : ' Sign in with its own command in a terminal.'} Sign in, then try again.`;
  };
  const failure = (e) => (e instanceof AcpError && e.code === -32000 ? signInHint(e) : `${name}: ${clip(scrub(e.message), 240)}`);

  /** Run a call; when the agent says it needs signing in, try its own sign-in method once, then the call again. */
  async function withAuth(call) {
    try { return await call(); } catch (e) {
      if (!(e instanceof AcpError && e.code === -32000) || !authMethods.length) throw e;
      try { await host.request('authenticate', { methodId: authMethods[0].id }, 5000); } catch { throw e; }
      return call();
    }
  }

  async function begin() {
    const info = await host.info();
    caps = info.agentCapabilities || {};
    authMethods = Array.isArray(info.authMethods) ? info.authMethods.filter((m) => m && typeof m.id === 'string') : [];
    return info;
  }

  const resumeOnly = () => !caps.loadSession && !!caps.sessionCapabilities?.resume;
  const resumeBlock = (st) => caps.sessionCapabilities?.resume && !st.loaded && (typeof st.cwd !== 'string' || !path.isAbsolute(st.cwd))
    ? 'This chat needs its original project folder before it can resume.' : '';

  async function ensureLoaded(st, forReply = false) {
    if (st.loaded || st.turn || st.pending) return; // a live turn or request is never replaced by a reload
    // OpenCode can do both. Prefer load for its transcript. DeepSeek resumes without
    // replaying history, so listing or viewing a chat must never activate it.
    const resume = resumeOnly();
    if (!caps.loadSession && !(resume && forReply)) return;
    const blocked = resumeBlock(st);
    if (blocked) {
      if (forReply) throw new Error(blocked);
      return;
    }
    if (!forReply && st.loadFailed && Date.now() - st.loadFailed < RETRY_LOAD_MS) return;
    st.loading ||= (async () => {
      if (!resume) st.msgs = [];
      st.tools.clear();
      st.replaying = !resume;
      try {
        const method = resume ? 'session/resume' : 'session/load';
        await withAuth(() => host.request(method, { sessionId: st.id, cwd: st.cwd || os.homedir(), mcpServers: [] }, 60000));
        st.loaded = true;
        st.loadFailed = 0;
        st.note = '';
      } catch (e) {
        st.loadFailed = Date.now();
        st.note = resume ? `Could not resume this chat: ${failure(e)}` : `Could not read this chat's history: ${failure(e)}`;
      } finally { st.replaying = false; st.loading = null; }
    })();
    await st.loading;
  }

  function endTurn(st, turn) {
    if (st.turn !== turn) return;
    st.turn = null;
    settle(st, CANCELLED);
    st.tools.clear();
    st.lastActivity = Date.now();
    remember(st);
    const next = st.queue.shift();
    if (next) runTurn(st, next.message, next.images).catch(() => {});
  }

  async function imageBlocks(images) {
    return Promise.all(images.map(async (i) => ({ type: 'image', mimeType: i.mime, data: (await fsp.readFile(i.path)).toString('base64') })));
  }

  /** Send a prompt; resolves once the agent has started (or refused at once), not when the turn ends. */
  async function runTurn(st, message, images = []) {
    if (images.length && !caps.promptCapabilities?.image) throw new Error(`${name} does not take images.`);
    // Reserve the turn synchronously, even while attachments are being read.
    // Two replies waiting on the same session/resume must not both start a prompt.
    const turn = (async () => {
      const prompt = [{ type: 'text', text: message }, ...await imageBlocks(images)];
      st.msgs.push({ role: 'you', text: message, ts: Date.now(), closed: true });
      st.lastActivity = Date.now();
      st.error = '';
      st.stopReason = '';
      return withAuth(() => host.request('session/prompt', { sessionId: st.id, prompt }, TURN_MS));
    })()
      .then((r) => { st.stopReason = String(r?.stopReason || ''); })
      .catch((e) => { st.error = failure(e); })
      .finally(() => endTurn(st, turn));
    st.turn = turn;
    const early = await Promise.race([turn.then(() => 'done'), new Promise((r) => setTimeout(() => r('running'), 1200))]);
    if (early === 'done' && st.error) throw new Error(st.error);
  }

  async function say(sessionId, message, images = []) {
    const st = sessions.get(sessionId);
    if (!st) throw new Error('This chat is not known to the board any more. Refresh.');
    await begin().catch((e) => { throw new Error(failure(e)); });
    await ensureLoaded(st, true);
    if (!st.loaded && st.note) throw new Error(st.note);
    // A busy chat finishes its turn first; nothing is interrupted.
    if (st.turn) { st.queue.push({ message, images }); return { queued: true }; }
    return runTurn(st, message, images);
  }

  // ---------- the board's side ----------
  async function discover() {
    const mine = reg.read()[account.id];
    for (const e of Array.isArray(mine) ? mine : []) {
      if (e && typeof e.sessionId === 'string') stateOf(e.sessionId, { cwd: e.cwd, title: e.title, lastActivity: Date.parse(e.updatedAt) || 0 });
    }
    if (!caps.sessionCapabilities?.list || Date.now() - listedAt < LIST_EVERY_MS) return;
    listedAt = Date.now();
    let cursor = null;
    let seen = 0;
    do {
      const page = await host.request('session/list', cursor ? { cursor } : {});
      for (const s of page.sessions || []) {
        if (typeof s?.sessionId !== 'string') continue;
        const st = stateOf(s.sessionId, { cwd: typeof s.cwd === 'string' ? s.cwd : '', title: typeof s.title === 'string' ? oneLine(s.title) : '' });
        // The saved project may have moved since the board last remembered it.
        if (!st.loaded && !st.loading && !st.turn && !st.pending && typeof s.cwd === 'string' && path.isAbsolute(s.cwd)) st.cwd = s.cwd;
        st.subagent = !!s.sessionId && openCodeChild(s) === s.sessionId;
        const at = Date.parse(s.updatedAt);
        if (!at) st.lastActivity ||= Date.now(); // an agent that gives no time: the chat is shown from when it was first seen
        else if (!st.turn && at > st.lastActivity) {
          st.lastActivity = at;
          if (caps.loadSession) st.loaded = false; // changed elsewhere: reread history, never resume an active chat twice
        }
        seen++;
      }
      cursor = page.nextCursor || null;
    } while (cursor && seen < config.maxPerLane * 2);
  }

  function card(st) {
    const msgs = st.msgs.filter((m) => m.text.trim());
    const blocked = resumeBlock(st);
    const resumeOnReply = resumeOnly() && !st.loaded && !blocked && !msgs.length;
    const lastPrompt = [...msgs].reverse().find((m) => m.role === 'you' && !isSyntheticPrompt(m.text));
    const lastReply = [...msgs].reverse().find((m) => m.role === 'agent');
    const asking = !!st.pending;
    const agentSpokeLast = msgs.length > 0 && msgs.at(-1).role === 'agent' && !st.turn;
    const lastActivity = st.lastActivity || Date.now();
    const { status, waitingSince } = classify({ running: !!st.turn && !asking, ended: false, agentSpokeLast: agentSpokeLast || asking, lastActivity }, config);
    let ref = null;
    let request = null;
    let question = null;
    if (asking) {
      const view = viewOf(st);
      const d = describeApproval(name, view);
      ref = approvalRef(name, st, view);
      request = { ask: d.ask, detail: d.detail };
      question = { kind: 'approval', text: 'Allow this?', options: st.pending.options.map((o) => o.name), values: st.pending.options.map((o) => o.optionId),
        multi: false, freeText: -1, unsupported: d.problem, expect: ref.print };
    } else if (agentSpokeLast && status !== 'working') question = questionFromReply(lastReply.text, replyEnd(lastReply.text));
    return {
      id: `${account.id}:${st.id}`,
      harness: account.id,
      ...(st.subagent ? { subagent: true, automated: true } : {}),
      ref: st.id,
      title: st.title || clip(msgs.find((m) => m.role === 'you')?.text || '', 80) || st.id,
      cwd: st.cwd,
      project: projectFor(st.cwd),
      status,
      waitingSince,
      lastActivity,
      lastPrompt: clip(lastPrompt?.text || ''),
      lastReply: clipTail(lastReply?.text || '', REPLY_MAX),
      earlier: earlierTurns(msgs),
      replyEnd: replyEnd(lastReply?.text || ''),
      ask: agentSpokeLast ? askOf(lastReply?.text || '') : '',
      links: findLinks(lastReply?.text, lastPrompt?.text),
      needsApproval: asking,
      pendingPrompt: ref ? ref.text : '',
      approvalStyle: 'request',
      request,
      approvalRef: ref,
      // The page sends back the request it drew; an answer goes only if the board's card is that same one.
      seen: ref ? ref.print : '',
      question,
      model: '',
      source: st.turn && st.tool ? st.tool : '',
      canReply: !blocked,
      replyBlockedReason: blocked,
      resumeOnReply,
      note: st.error || st.note || blocked || (resumeOnReply ? RESUME_HINT : ''),
    };
  }

  async function collect() {
    const cmd = path.basename(account.bin); // never its arguments: they may hold keys, and the reason is shown on every device
    try {
      await begin();
      await discover();
    } catch (e) {
      const why = clip(scrub(e.message), 240);
      return { connected: false, reason: `${name} did not answer (${cmd}): ${why}`, cards: [], health: 'down', why: `The board can't start ${name}: ${why}` };
    }
    const recent = [...sessions.values()]
      .filter((st) => st.turn || st.pending || Date.now() - (st.lastActivity || 0) < config.lookbackMs)
      .sort((a, b) => (b.lastActivity || 0) - (a.lastActivity || 0))
      .slice(0, config.maxPerLane);
    await mapLimit(recent.slice(0, LOAD_TOP), LOAD_AT_ONCE, (st) => ensureLoaded(st));
    const cards = recent.map(card);
    const lists = !!caps.sessionCapabilities?.list;
    return {
      connected: true,
      reason: `Live through ${cmd}: ${cards.length} ${cards.length === 1 ? 'chat' : 'chats'}`,
      cards,
      health: 'ok',
      why: lists ? `${name} answers: the board can reply and answer its requests in chats the board runs.`
        : `${name} answers. It can't list its own chats, so the board shows the chats it started itself.`,
    };
  }

  async function messages(cardLike, n = 14) {
    const st = sessions.get(cardLike.ref);
    if (!st) return [];
    try { await begin(); await ensureLoaded(st); } catch { /* the messages already known are shown */ }
    return st.msgs.filter((m) => m.text.trim()).slice(-n).map(({ role, text, ts }) => ({ role, text, ts }));
  }

  /** The request the card showed, only if it is still waiting unchanged and the board can show all of it. */
  function sameApproval(c, expect) {
    const changed = new Error('The request changed since you looked (answered or replaced). Nothing was sent. Refresh.');
    const seen = c.approvalRef;
    const st = sessions.get(c.ref);
    if (!seen || (expect !== seen.text && expect !== seen.print) || !st?.pending) throw changed;
    const live = approvalRef(name, st, viewOf(st));
    if (live.print !== seen.print) throw changed;
    if (live.problem) throw new Error(`This request can't be answered from the board (${live.problem}). Answer it in ${name}.`);
    return st;
  }

  function answer(st, optionId) {
    settle(st, { outcome: { outcome: 'selected', optionId } });
    return { ok: true };
  }

  /** Act on a chat. Only called after the user confirms in the UI. Approve picks the agent's "allow once"; Changes picks its "reject once". */
  async function send(c, { kind, message, images = [], expectPrompt, expectText }) {
    if (expectPrompt && (kind === 'approve' || kind === 'changes')) {
      const st = sameApproval(c, expectText);
      const options = st.pending.options;
      if (kind === 'approve') {
        const once = options.find((o) => o.kind === 'allow_once');
        if (!once) throw new Error(`${name} offers no "allow once" for this request. Pick one of its choices with Answer.`);
        return answer(st, once.optionId);
      }
      const no = options.find((o) => o.kind === 'reject_once');
      if (!no) throw new Error(`${name} offers no way to refuse this once. Answer it in ${name}.`);
      answer(st, no.optionId);
      // The protocol's refusal carries no words: your message follows as the next reply.
      return say(c.ref, message);
    }
    return say(c.ref, message, images);
  }

  async function choose(c, { pick }) {
    const q = c.question;
    if (q?.kind !== 'approval') throw new Error('This question cannot be answered here.');
    const st = sameApproval(c, q.expect);
    const optionId = q.values[pick];
    if (!st.pending.options.some((o) => o.optionId === optionId)) throw new Error('That choice is not offered any more. Nothing was sent. Refresh.');
    return answer(st, optionId);
  }

  async function defer(c, message) {
    if (c.needsApproval && c.pendingPrompt) return send(c, { kind: 'changes', message, expectPrompt: true, expectText: c.pendingPrompt });
    return say(c.ref, message);
  }

  /** Start a new chat in a folder with a first message. Returns its session id. */
  async function startSession({ title, message, images = [], cwd }) {
    await begin().catch((e) => { throw new Error(failure(e)); });
    const res = await withAuth(() => host.request('session/new', { cwd: cwd || os.homedir(), mcpServers: [] }, 60000)).catch((e) => { throw new Error(failure(e)); });
    const id = res.sessionId;
    if (typeof id !== 'string' || !id) throw new Error(`${name} did not report the new chat.`);
    const st = stateOf(id, { cwd: cwd || os.homedir(), title: oneLine(title || message).slice(0, 80), lastActivity: Date.now() });
    st.loaded = true;
    remember(st);
    await runTurn(st, message, images);
    return { ref: id, title };
  }

  return { collect, messages, send, choose, defer, startSession };
}
