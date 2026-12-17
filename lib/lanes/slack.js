// Slack lane: agents that live in Slack (cloud agents with no way in from your computer) as cards.
// It reads with your own Slack token and replies as you: users.conversations to find your direct messages with
// bots and the channels you named, conversations.history / conversations.replies to read, chat.postMessage to reply.
// A card is one thread an agent bot takes part in; the agent bots are the ones ticked in Settings, no others.
// Buttons inside Slack messages can't be pressed from here.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { classify, clip, clipTail, replyEnd, askOf, mapLimit, earlierTurns, REPLY_MAX } from '../util.js';
import { questionFromReply } from '../choices.js';

const API = 'https://slack.com/api/';
// Slack keeps more, but a board of agent work only needs recent threads; fewer messages also means fewer calls.
const LOOKBACK_MS = 14 * 24 * 3600 * 1000;
const MAX_CONVERSATIONS = 25;
// Each conversation is re-read at most this often, so a busy board stays well inside Slack's rate limits.
const REREAD_MS = 60 * 1000;

let fetchFn = (...args) => fetch(...args);
let tokenFn = readToken;
/** Tests put a stand-in Slack and token here. */
export function useSlack({ fetch: f, token } = {}) {
  if (f) fetchFn = f;
  if (token) tokenFn = token;
  me = null;
  users.clear();
  convCache.clear();
  threadCache.clear();
}

/** Your Slack token: AGENTHUB_SLACK_TOKEN, else the stored one (lib/slack_token.js) (never in the setup). */
export function readToken() {
  if (process.env.AGENTHUB_SLACK_TOKEN) return process.env.AGENTHUB_SLACK_TOKEN.trim();
  try { return fs.readFileSync(path.join(config.dataDir, 'slack-token'), 'utf8').trim(); } catch { return ''; }
}

/** One Slack Web API call. Reads go as a query, the one write as JSON. Slack's own error word is kept. */
export async function call(method, params = {}, { post = false } = {}) {
  const token = tokenFn();
  if (!token) throw new Error('no Slack token yet: add one in Settings → Agent settings → Slack on the computer AgentHub runs on');
  const headers = { Authorization: `Bearer ${token}` };
  const url = post ? `${API}${method}` : `${API}${method}?${new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]))}`;
  const res = await fetchFn(url, post
    ? { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' }, body: JSON.stringify(params), signal: AbortSignal.timeout(20000) }
    : { headers, signal: AbortSignal.timeout(20000) });
  if (res.status === 429) throw new Error(`Slack asked the board to slow down (try again in ${res.headers.get('retry-after') || 'a few'} s)`);
  const data = await res.json();
  if (!data.ok) throw new Error(SLACK_ERRORS[data.error] || `Slack said: ${data.error || 'unknown error'}`);
  return data;
}

const SLACK_ERRORS = {
  invalid_auth: 'Slack did not accept the token. Store a new one in Settings → Agent settings → Slack on the computer AgentHub runs on.',
  token_revoked: 'The Slack token was revoked. Store a new one in Settings → Agent settings → Slack on the computer AgentHub runs on.',
  account_inactive: 'The Slack account behind the token is switched off.',
  missing_scope: 'The Slack app is missing a permission (see docs/agents.md for the list), or was not reinstalled after adding one.',
  not_in_channel: 'You are not in that Slack channel.',
  channel_not_found: 'Slack could not find that channel.',
  is_archived: 'That Slack channel is archived.',
  msg_too_long: 'That message is too long for Slack.',
};

let me = null; // { userId, url, team }
const users = new Map(); // user id -> { name, bot }
const convCache = new Map(); // channel id -> { at, messages }
const threadCache = new Map(); // `${channel}:${ts}` -> { stamp, messages }

async function whoAmI() {
  if (me) return me;
  const a = await call('auth.test');
  me = { userId: a.user_id, url: String(a.url || '').replace(/\/$/, ''), team: a.team || 'Slack' };
  return me;
}

async function userOf(id) {
  if (!id) return { name: 'someone', bot: false };
  if (users.has(id)) return users.get(id);
  let u = { name: id, bot: false };
  try {
    const { user } = await call('users.info', { user: id });
    u = { name: cleanName(user.profile?.display_name || user.real_name || user.name) || id, bot: !!user.is_bot && id !== 'USLACKBOT' };
  } catch { /* shown by id */ }
  users.set(id, u);
  return u;
}

/** Buttons, menus or other controls that only work inside Slack. */
const hasControls = (m) => (m.blocks || []).some((b) => b.type === 'actions' || b.accessory?.type === 'button')
  || (m.attachments || []).some((a) => (a.actions || []).length || (a.blocks || []).some((b) => b.type === 'actions'));

// Slack writes emoji as codes; the common ones in agent and app messages, as the emoji themselves.
const EMOJI = { wave: '👋', heavy_plus_sign: '➕', heavy_minus_sign: '➖', white_check_mark: '✅', heavy_check_mark: '✔️', x: '❌', warning: '⚠️',
  tada: '🎉', thumbsup: '👍', '+1': '👍', thumbsdown: '👎', '-1': '👎', eyes: '👀', rocket: '🚀', fire: '🔥', bulb: '💡', memo: '📝', bell: '🔔',
  hourglass: '⌛', hourglass_flowing_sand: '⏳', rotating_light: '🚨', information_source: 'ℹ️', point_right: '👉', red_circle: '🔴',
  large_green_circle: '🟢', large_yellow_circle: '🟡', sparkles: '✨', robot_face: '🤖', calendar: '📅', link: '🔗', lock: '🔒', star: '⭐',
  question: '❓', exclamation: '❗', pray: '🙏', smile: '😄', slightly_smiling_face: '🙂', thinking_face: '🤔', raised_hands: '🙌', clipboard: '📋' };
// A link's destination is always shown beside its label, so a label can't send you somewhere it doesn't say.
const hostOf = (url) => { try { return new URL(url).host || url; } catch { return url; } };
// Invisible and direction-changing characters are removed, so they can't hide or reorder what is shown.
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
/** A whole message without them (new lines and tabs stay; the joiner inside emoji sequences stays). */
const stripInvisible = (t) => t.replace(INVISIBLE, (ch, at, whole) => {
  if (ch === '\n' || ch === '\t') return ch;
  // The joiner is kept only where it joins emoji (a family or a profession emoji), nowhere else.
  if (ch === '\u200d' && /[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\uFE0F]$/u.test(whole.slice(Math.max(0, at - 2), at)) && /^\p{Extended_Pictographic}/u.test(whole.slice(at + 1, at + 3))) return ch;
  return '';
});
export const cleanName = (n) => String(n ?? '').replace(INVISIBLE, '').replace(/\s+/g, ' ').trim().slice(0, 80);

/**
 * A Slack message as plain text, the way Slack shows it: names for mentions, "label (host)" for a labelled link,
 * emoji for the common codes, and Slack's bold/italic/strike marks and escapes removed. Code (`inline` and fenced
 * blocks) is kept exactly as written.
 */
export function plainText(m, names = new Map()) {
  let text = stripInvisible(String(m.text || ''));
  if (!text.trim()) {
    // A message made only of blocks: its section texts, in order.
    text = (m.blocks || []).map((b) => b.text?.text || (b.elements || []).map((e) => e.text?.text || (typeof e.text === 'string' ? e.text : '')).join(' ')).filter(Boolean).join('\n')
      || (m.attachments || []).map((a) => a.text || a.fallback || '').filter(Boolean).join('\n');
  }
  // What stands in <…> is put aside first, so the marks around it can be removed without touching an address.
  // Before anything is set aside: invisible, direction-changing and NUL characters out of the whole message, so none
  // can hide or reorder what is shown or forge the markers used below.
  text = stripInvisible(text); // also what the blocks or attachments gave
  const held = [];
  const hold = (shown) => `\u0000${held.push(shown) - 1}\u0000`;
  const restore = (t) => { for (let i = 0; i < 6 && t.includes('\u0000'); i++) t = t.replace(/\u0000(\d+)\u0000/g, (_, n) => held[Number(n)] ?? ''); return t; };
  return restore(text
    .replace(/```[\s\S]*?```|`[^`\n]+`/g, (code) => hold(code))
    .replace(/<@([A-Z0-9]+)(?:\|([^>]+))?>/g, (_, id, label) => hold(`@${label || cleanName(names.get(id)) || id}`))
    .replace(/<#[A-Z0-9]+\|([^>]*)>/g, (_, name) => hold(`#${name}`))
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, (_, w) => hold(`@${w}`))
    .replace(/<((?:https?|mailto):[^|>]+)\|([^>]+)>/g, (_, url, label) => hold(label.trim() === url ? url : `${label.replace(/\s+/g, ' ').trim()} (${hostOf(url)})`))
    .replace(/<((?:https?|mailto):[^>]+)>/g, (_, url) => hold(url))
    .replace(/:([a-z0-9_+-]+):/g, (code, name) => (Object.hasOwn(EMOJI, name) ? EMOJI[name] : code))
    .replace(/(^|[^\w*/.~\\-])\*(\S(?:[^*\n]*\S)?)\*(?![\w*/.~\\-])/g, '$1$2')
    .replace(/(^|[^\w_/.~\\-])_(\S(?:[^_\n]*\S)?)_(?![\w_/.~\\-])/g, '$1$2')
    .replace(/(^|[^\w~/.\\-])~(\S(?:[^~\n]*\S)?)~(?![\w~/.\\-])/g, '$1$2')
    ).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/** A card's title: the first line, without leftover emoji codes or bare addresses. */
const titleOf = (text) => text.split('\n')[0].replace(/:[a-z0-9_+-]+:/g, '').replace(/(?:https?|mailto):\S+/g, '').replace(/\s{2,}/g, ' ').trim();

/** Only the bots ticked in Settings are agents: a notification bot never becomes a card unless you choose it. */
const isAgent = (id) => !!id && config.slack.bots.includes(id);

const ms = (ts) => Math.round(Number(ts) * 1000);
/** Messages people or apps wrote (not "joined the channel" and the like). */
const SHOWN = new Set([undefined, 'bot_message', 'thread_broadcast', 'file_share', 'me_message']);
const shown = (m) => SHOWN.has(m.subtype);
/** A fingerprint of a thread exactly as Slack has it: every message, hidden ones too, every edit, and all a message
 * shows (its text, blocks, attachments, files) and who sent it. */
const stampOf = (raw) => crypto.createHash('sha256')
  .update(JSON.stringify([...raw].sort((a, b) => Number(a.ts) - Number(b.ts)).map((m) => [m.ts, m.subtype || '', m.edited?.ts || '', m.user || '', m.bot_id || '', m.username || '', String(m.text || ''),
    m.blocks || null, m.attachments || null, (m.files || []).map((f) => f.id || '')]))).digest('hex');
const permalink = (url, channel, ts, root) => `${url}/archives/${channel}/p${String(ts).replace('.', '')}${root && root !== ts ? `?thread_ts=${root}&cid=${channel}` : ''}`;

/** The conversations to read: your direct messages with the bots you ticked, and the channels named in Settings. */
async function watched() {
  const wanted = new Set(config.slack.channels.map((c) => c.replace(/^#/, '').toLowerCase()));
  const out = [];
  let cursor = '';
  do {
    const page = await call('users.conversations', { types: 'public_channel,private_channel,mpim,im', exclude_archived: true, limit: 200, ...(cursor ? { cursor } : {}) });
    for (const c of page.channels || []) {
      if (c.is_im) {
        const u = await userOf(c.user);
        if (u.bot && isAgent(c.user)) out.push({ id: c.id, dm: true, label: `DM with ${u.name}`, agent: u.name, agentId: c.user });
      } else if (wanted.has(String(c.name || '').toLowerCase()) || wanted.has(c.id.toLowerCase())) {
        out.push({ id: c.id, dm: false, label: `#${c.name}`, agent: '' });
      }
    }
    cursor = page.response_metadata?.next_cursor || '';
  } while (cursor && out.length < MAX_CONVERSATIONS);
  return out.slice(0, MAX_CONVERSATIONS);
}

async function history(channel) {
  const hit = convCache.get(channel);
  if (hit && Date.now() - hit.at < REREAD_MS) return hit.messages;
  const { messages = [] } = await call('conversations.history', { channel, oldest: ((Date.now() - LOOKBACK_MS) / 1000).toFixed(6), limit: 100 });
  convCache.set(channel, { at: Date.now(), messages });
  return messages;
}

async function replies(channel, root) {
  const key = `${channel}:${root.ts}`;
  const stamp = `${root.latest_reply || ''}|${root.reply_count || 0}`;
  const hit = threadCache.get(key);
  // An edit to a reply doesn't change the root's counters, so a remembered thread is also re-read after a minute.
  if (hit && hit.stamp === stamp && Date.now() - hit.at < REREAD_MS) return hit.messages;
  const messages = await wholeThread(channel, root.ts);
  threadCache.set(key, { stamp, at: Date.now(), messages });
  return messages;
}

/** Every message of a thread, oldest first. A thread too long to read whole is refused, never shown cut short. */
async function wholeThread(channel, ts) {
  const messages = [];
  let cursor = '';
  for (let page = 0; page < 5; page++) {
    const res = await call('conversations.replies', { channel, ts, limit: 200, ...(cursor ? { cursor } : {}) });
    messages.push(...(res.messages || []));
    cursor = res.response_metadata?.next_cursor || '';
    if (!res.has_more || !cursor) return messages;
  }
  throw new Error('this thread is too long for the board to read whole; open it in Slack');
}

/** True when an agent bot takes part in a channel thread: it wrote the first message, replied, or was mentioned. */
function involvesBot(root) {
  if (isAgent(root.user)) return true;
  if ((root.reply_users || []).some(isAgent)) return true;
  return [...String(root.text || '').matchAll(/<@([A-Z0-9]+)/g)].some(([, id]) => isAgent(id));
}

/**
 * Who wrote a Slack message. A message with a real person's user id is that person's, even when an app posted it for
 * them (a reply sent from this board carries the app's id too). Only a bot user, or a message with no user at all,
 * is a bot's.
 */
async function authorOf(m, self) {
  const u = m.user ? await userOf(m.user) : null;
  if (u && !u.bot) return { kind: m.user === self.userId ? 'you' : 'person', id: m.user, name: u.name };
  return { kind: 'bot', id: m.user || m.bot_id || '', name: cleanName(u?.name || m.bot_profile?.name || m.username) || 'an app' };
}

/** The agent bots a thread is with: the bot of a direct message; in a channel, the ones its first message is from or names. */
function agentsOf(conv, root) {
  if (conv.agentId) return new Set(isAgent(conv.agentId) ? [conv.agentId] : []);
  const ids = new Set();
  // No first message to go by (deleted or hidden): nothing in the thread is taken for the agent.
  if (!root || !shown(root)) return ids;
  if (isAgent(root.user)) ids.add(root.user);
  for (const [, id] of String(root.text || '').matchAll(/<@([A-Z0-9]+)/g)) if (isAgent(id)) ids.add(id);
  return ids;
}

/**
 * One Slack message as a turn. Yours is 'you'; the thread's own agent bot's is the agent's (`agent: true`). Anyone
 * else's (a person, another app) is kept in the conversation with their name in front, so it can't pass for the agent.
 */
async function turnOf(m, self, agents, names = new Map()) {
  const text = plainText(m, names);
  const by = await authorOf(m, self);
  // A message with nothing visible from someone else still counts as them writing: it is shown, never dropped, so it
  // can't pass unnoticed after the agent's last reply.
  if (!text.trim()) return by.kind === 'you' || (by.kind === 'bot' && agents.has(by.id)) ? null
    : { role: 'agent', text: `[${by.name}, ${by.kind === 'bot' ? 'another app' : 'a person'} in this thread]: (nothing you can read here: a file, a reaction or hidden text)`, ts: ms(m.ts), who: by.name, agent: false };
  if (by.kind === 'you') return { role: 'you', text, ts: ms(m.ts), who: '', agent: false };
  if (by.kind === 'bot' && agents.has(by.id)) return { role: 'agent', text, ts: ms(m.ts), who: by.name, agent: true };
  return { role: 'agent', text: `[${by.name}, ${by.kind === 'bot' ? 'another app' : 'a person'} in this thread]: ${text}`, ts: ms(m.ts), who: by.name, agent: false };
}

async function toCard(conv, key, raw, self) {
  const list = [...raw].sort((a, b) => Number(a.ts) - Number(b.ts)).filter(shown);
  if (!list.length) return null;
  // The thread's real first message (not just the first one shown) says which bots it is with.
  const agents = agentsOf(conv, key === 'dm' ? list[0] : raw.find((m) => m.ts === key));
  const names = new Map();
  for (const m of list) for (const [, id] of String(m.text || '').matchAll(/<@([A-Z0-9]+)/g)) names.set(id, (await userOf(id)).name);
  const msgs = [];
  for (const m of list) {
    const turn = await turnOf(m, self, agents, names);
    if (turn) msgs.push(turn);
  }
  if (!msgs.length) return null;
  const last = list[list.length - 1];
  const lastPrompt = [...msgs].reverse().find((m) => m.role === 'you');
  // Only a bot's own message is the agent's reply: what another person wrote is never shown as the agent's words,
  // and never turned into a question with buttons.
  const lastReply = [...msgs].reverse().find((m) => m.agent);
  const agentSpokeLast = msgs[msgs.length - 1].agent;
  // Someone else wrote after the agent's last reply: the card says so, and offers nothing to answer.
  const after = lastReply ? msgs.slice(msgs.indexOf(lastReply) + 1).filter((m) => m.role === 'agent' && !m.agent) : [];
  const lastActivity = ms(last.ts);
  const agent = conv.agent || [...msgs].reverse().find((m) => m.agent)?.who || 'an agent';
  const controls = agentSpokeLast && hasControls(last);
  const { status, waitingSince } = classify({
    // Slack doesn't say whether an agent is working: your message with no answer yet, sent a moment ago, is the sign.
    running: !agentSpokeLast && Date.now() - lastActivity < config.workingWindowMs,
    ended: false,
    agentSpokeLast,
    lastActivity,
  }, config);
  const root = list[0];
  const link = permalink(self.url, conv.id, last.ts, key === 'dm' ? '' : root.ts);
  return {
    id: `slack:${conv.id}:${key}`,
    harness: 'slack',
    ref: `${conv.id}:${key}`,
    title: clip(titleOf(msgs[0].text), 80) || conv.label,
    cwd: '',
    project: '',
    status,
    waitingSince,
    lastActivity,
    lastPrompt: clip(lastPrompt?.text || ''),
    lastReply: clipTail(lastReply?.text || '', REPLY_MAX),
    earlier: earlierTurns(msgs),
    replyEnd: replyEnd(lastReply?.text || ''),
    ask: agentSpokeLast ? askOf(lastReply?.text || '') : '',
    links: [],
    noLinks: true, // other people can post here: no link from this thread is ever opened for a preview
    // What the thread was when this card was made; a reply goes only if Slack still has exactly this.
    seen: stampOf(raw),
    needsApproval: false,
    pendingPrompt: '',
    question: controls || !agentSpokeLast || !lastReply || status === 'working' ? null : questionFromReply(lastReply.text, replyEnd(lastReply.text)),
    model: '',
    source: `${agent} · ${conv.label}`,
    slackAgent: agent,
    canReply: true,
    replyBlockedReason: '',
    // Buttons in a Slack message only work in Slack, and often only for the person who asked.
    note: controls ? `${agent}'s last message has buttons. Press them in Slack: ${link}`
      : after.length ? `${[...new Set(after.map((m) => m.who))].join(', ')} wrote after ${agent}'s last reply. Read the thread before you answer: ${link}` : '',
  };
}

export async function collect() {
  let self;
  let convs;
  try {
    self = await whoAmI();
    convs = await watched();
  } catch (e) {
    return { connected: false, reason: `Slack: ${e.message}`, cards: [], health: 'down', why: `The board can't read Slack: ${e.message}` };
  }
  const problems = [];
  const perConv = await mapLimit(convs, 3, async (conv) => {
    try {
      const messages = await history(conv.id);
      const roots = messages.filter((m) => !m.thread_ts || m.thread_ts === m.ts);
      const cards = [];
      const loose = []; // a bot DM's messages that are not in a thread: one running conversation
      for (const root of roots) {
        if (conv.dm && !root.reply_count) { loose.push(root); continue; }
        if (!conv.dm && !involvesBot(root)) continue;
        cards.push(await toCard(conv, root.ts, root.reply_count ? await replies(conv.id, root) : [root], self));
      }
      if (loose.length) cards.push(await toCard(conv, 'dm', loose, self));
      return cards.filter(Boolean);
    } catch (e) { problems.push(`${conv.label}: ${e.message}`); return []; }
  });
  const cards = perConv.flat().sort((a, b) => b.lastActivity - a.lastActivity).slice(0, config.maxPerLane);
  const where = `${convs.length} ${convs.length === 1 ? 'conversation' : 'conversations'} in ${self.team}`;
  return {
    connected: true,
    reason: `Live: ${cards.length} agent ${cards.length === 1 ? 'thread' : 'threads'} from ${where}${problems.length ? `; could not read ${problems.join('; ')}` : ''}`,
    cards,
    health: convs.length && config.slack.bots.length ? 'ok' : 'idle',
    why: !config.slack.bots.length ? 'Slack answers, but no agents are chosen yet: tick the bots that are your agents in Settings → Agent settings → Slack.'
      : convs.length ? 'Slack answers: the board can read these threads and reply as you.'
        : 'Slack answers, but there is nothing to show: no direct message with a chosen agent yet, and no channels named in Settings.',
  };
}

/**
 * The bots in your workspace, for Settings to offer as agents: the ones you have a direct message with first.
 * Each is { id, name, dm }.
 */
export async function bots() {
  const found = new Map();
  let cursor = '';
  for (let page = 0; page < 5; page++) {
    const res = await call('users.conversations', { types: 'im', exclude_archived: true, limit: 200, ...(cursor ? { cursor } : {}) });
    for (const c of res.channels || []) {
      const u = await userOf(c.user);
      if (u.bot) found.set(c.user, { id: c.user, name: cleanName(u.name) || c.user, dm: true });
    }
    cursor = res.response_metadata?.next_cursor || '';
    if (!cursor) break;
  }
  cursor = '';
  for (let page = 0; page < 5; page++) {
    const res = await call('users.list', { limit: 200, ...(cursor ? { cursor } : {}) });
    for (const m of res.members || []) {
      if (m.is_bot && !m.deleted && m.id !== 'USLACKBOT' && !found.has(m.id)) found.set(m.id, { id: m.id, name: cleanName(m.profile?.display_name || m.real_name || m.name) || m.id, dm: false });
    }
    cursor = res.response_metadata?.next_cursor || '';
    if (!cursor) break;
  }
  return [...found.values()].sort((a, b) => Number(b.dm) - Number(a.dm) || a.name.localeCompare(b.name));
}

function parseRef(ref) {
  const at = String(ref).indexOf(':');
  return { channel: String(ref).slice(0, at), key: String(ref).slice(at + 1) };
}

export async function messages(card, n = 14) {
  const { channel, key } = parseRef(card.ref);
  const self = await whoAmI();
  const all = await fresh(channel, key);
  const raw = all.filter(shown);
  const agents = agentsOf(await convOf(channel), key === 'dm' ? raw[0] : all.find((m) => m.ts === key));
  const out = [];
  for (const m of raw) {
    const turn = await turnOf(m, self, agents);
    if (turn) out.push({ role: turn.role, text: turn.text, ts: turn.ts });
  }
  return out.slice(-n);
}

/** The card's thread read from Slack now (never from the board's memory), every message, oldest first. */
async function fresh(channel, key) {
  const raw = key === 'dm'
    ? (await call('conversations.history', { channel, oldest: ((Date.now() - LOOKBACK_MS) / 1000).toFixed(6), limit: 100 })).messages.filter((m) => !m.reply_count && (!m.thread_ts || m.thread_ts === m.ts))
    : await wholeThread(channel, key);
  return [...raw].sort((a, b) => Number(a.ts) - Number(b.ts));
}

/** A conversation's facts when only its id is known: a direct message's bot is its agent. */
async function convOf(channel) {
  if (!channel.startsWith('D')) return { id: channel };
  const { channel: info } = await call('conversations.info', { channel });
  return { id: channel, agentId: info?.user || '' };
}

/** Text as Slack wants it sent: its three control characters escaped, so nothing you type becomes a mention or a link. */
const escapeOut = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Reply in the card's thread, as you, only if the thread is still as the card showed it. Only called after the user confirms in the UI. */
export async function send(card, { message, images = [] }) {
  if (images.length) throw new Error('Images can\'t be sent to Slack from the board. Send the message without them, or add them in Slack.');
  const { channel, key } = parseRef(card.ref);
  // The board's reading can be a minute old: look at the thread now, and send only if nothing was said since the
  // card you were looking at.
  const now = await fresh(channel, key);
  convCache.delete(channel);
  threadCache.delete(`${channel}:${key}`);
  // Any new message or edit counts, also ones the card doesn't show. A card without a fingerprint is never sent to.
  if (!card.seen || stampOf(now) !== card.seen) throw new Error('This thread changed since you looked (a new message or an edit). Nothing was sent. Refresh and read it first.');
  const res = await call('chat.postMessage', { channel, text: escapeOut(message), link_names: false, ...(key === 'dm' ? {} : { thread_ts: key }) }, { post: true });
  convCache.delete(channel);
  threadCache.delete(`${channel}:${key}`);
  return res;
}

/** Defer: the hold-off message is a normal reply in the thread. */
export async function defer(card, message) {
  return send(card, { message });
}
