// Agent lights. A light answers one question: can the
// board act on this agent right now?
//   ok    green: yes (the gateway answers, or a session in tmux the board can answer)
//   idle  grey: nothing to act on, but nothing is broken (New chat starts a session)
//   partial  amber: the local gateway answers but another check failed
//   unknown / demo  neutral: no verified live status
//   down  red:   no (the agent itself is closed, or the board can't reach or find it)
// `why` is the plain sentence shown when you hover over or hold the light.
import fs from 'node:fs/promises';

/** A gateway with a single connection check. `error` is why it didn't answer ('' = it did). */
export function gatewayHealth(name, error) {
  if (!error) return { health: 'ok', why: `${name} is running: the board can reply and approve.` };
  return { health: 'down', why: `${name} itself isn't running, so the board can show its chats but can't reply. (${error})` };
}

/** The dashboard can still show history when the gateway is down. An answering session
 * bridge can also coexist with a broken messaging channel or an older dashboard. */
export function hermesHealth(live, status) {
  const state = status?.gateway_state;
  const down = (why) => ({ connected: false, health: 'down', why: `${why} History is read-only.` });
  if (status?.gateway_running === false || ['stopped', 'stopping', 'starting', 'startup_failed', 'draining'].includes(state)) {
    return down('The Hermes dashboard reports that the gateway is unavailable.');
  }
  if (live?.ok !== true || !Array.isArray(live.sessions) || live.sessions.some((s) => !s?.session_key)) {
    return down('The board could not read live sessions from the Hermes gateway.');
  }
  const partial = (why) => ({ connected: true, health: 'partial', why: `The Hermes gateway answers. ${why}` });
  if (status?.gateway_heartbeat_stale_s > 0) return partial('Its heartbeat is overdue.');
  if (status?.session_relay && status.session_relay.state !== 'ready') return partial('The dashboard chat relay is unavailable.');
  const channels = Object.values(status?.gateway_platforms || {});
  if (channels.some((p) => p?.needs_attention || !['connected', 'running', 'ok', 'disabled'].includes(p?.state || p?.status))) {
    return partial('A messaging channel needs attention. Check the Hermes dashboard.');
  }
  if (status?.nous_session_valid === 'terminal') return partial('Hermes reports that the Nous account needs to sign in again.');
  if (state === 'degraded' || status?.overall === 'degraded') return partial('Hermes reports reduced service.');
  if (live.sessions.some((s) => s.approval_error || s.clarify_error)) return partial('Some pending requests could not be checked.');
  if (status?.gateway_running !== true || state !== 'running') {
    return { connected: true, health: 'unknown', why: 'The Hermes gateway answers. The dashboard could not verify its status.' };
  }
  return { connected: true, health: 'ok', why: 'The Hermes gateway answered. This check does not send a model request.' };
}

/**
 * Claude Code accounts and Codex: the board acts through sessions running in tmux.
 * `running` is how many sessions are running at all, `inTmux` how many of them the board can answer.
 */
export function tmuxHealth(name, { binOk, bin = '', running, inTmux }) {
  if (!binOk) return { health: 'down', why: `${name} isn't installed where the board expects it (${bin}), so New chat can't start it.` };
  if (inTmux > 0) return { health: 'ok', why: `${inTmux} ${inTmux === 1 ? 'session' : 'sessions'} in tmux: the board can answer ${inTmux === 1 ? 'it' : 'them'}.` };
  if (running > 0) {
    return { health: 'idle', why: `${running} ${running === 1 ? 'session' : 'sessions'} running, none in tmux, so the board can only read ${running === 1 ? 'it' : 'them'}. New chat starts one it can answer.` };
  }
  return { health: 'idle', why: `No ${name} session is running. New chat starts one.` };
}

/** True when a program file exists and can be run. */
export async function canRun(file) {
  try { await fs.access(file, fs.constants.X_OK); return true; } catch { return false; }
}
