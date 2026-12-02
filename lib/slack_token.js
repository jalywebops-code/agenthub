// The Slack token for the Slack lane: checked with Slack, then kept in <data folder>/slack-token, readable only by
// you. It is never part of the setup, never sent to the page and only ever sent to slack.com.
// Used by `npm run set-slack-token` and by Settings → Agent settings → Slack (on the computer itself only).
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

export const tokenFile = () => path.join(config.dataDir, 'slack-token');

/** Whether a token is stored (the token itself never leaves this module and the lane). */
export function hasToken() {
  try { return fs.readFileSync(tokenFile(), 'utf8').trim().length > 0; } catch { return false; }
}

/**
 * Ask Slack whether it accepts the token. Returns { user, team, bot } or { error } (a sentence; nothing was saved).
 * `bot` is true for a bot token: replies would come from the bot, and many agents ignore other bots.
 */
export async function checkToken(token, fetchFn = fetch) {
  if (typeof token !== 'string' || !/^xox[pb]-[A-Za-z0-9-]{20,}$/.test(token)) return { error: 'That does not look like a Slack token (it starts with xoxp-). Nothing was saved.' };
  let who;
  try {
    const res = await fetchFn('https://slack.com/api/auth.test', { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20000) });
    who = await res.json();
  } catch (e) {
    return { error: `Slack could not be reached (${e.message}). Nothing was saved.` };
  }
  if (!who?.ok) return { error: `Slack did not accept the token (${String(who?.error || 'no reason given').slice(0, 60)}). Nothing was saved.` };
  return { user: String(who.user || ''), team: String(who.team || ''), bot: token.startsWith('xoxb-') };
}

export function saveToken(token) {
  const file = tokenFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${token}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

export function removeToken() {
  fs.rmSync(tokenFile(), { force: true });
}
