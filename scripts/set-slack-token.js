// Store your Slack token for the Slack lane. Run it yourself in Terminal on this computer: `npm run set-slack-token`.
// - The token is typed hidden (never on the command line, where it would land in shell history).
// - It is checked with Slack first, then saved to .data/slack-token, readable only by you. It is never written to the
//   setup, never shown on the board and never sent anywhere but slack.com.
// - Enter with nothing typed removes the stored token and switches the Slack lane off.
import path from 'node:path';
import { config, setup } from '../lib/config.js';
import { applyChanges, writeSetup } from '../lib/setup.js';
import { restartBoard, restartCommand } from '../lib/service.js';
import { checkToken, saveToken, removeToken } from '../lib/slack_token.js';

if (!process.stdin.isTTY) {
  console.error('Run this yourself in Terminal: npm run set-slack-token');
  process.exit(1);
}

/** Read one line without showing what is typed. */
function hidden(question) {
  return new Promise((resolve) => {
    process.stdout.write(question);
    const stdin = process.stdin;
    let text = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') { done(); return; }
        if (ch === '\u0003') { process.stdout.write('\n'); process.exit(130); }
        if (ch === '\u007f' || ch === '\b') text = text.slice(0, -1);
        else text += ch;
      }
    };
    function done() {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      process.stdout.write('\n');
      resolve(text.trim());
    }
    stdin.on('data', onData);
  });
}

const setupFile = path.join(config.dataDir, 'setup.json');

function switchLane(on) {
  const res = applyChanges(setup, { agents: { slack: { enabled: on } } }, { local: true });
  if (res.error) throw new Error(res.error);
  writeSetup(setupFile, res.setup);
}

async function restart(done) {
  try {
    await restartBoard();
    console.log(`${done} Board restarted.\n`);
  } catch {
    console.log(`${done} The board could not be restarted; restart it with:  ${(await restartCommand()) || 'npm start'}\n`);
  }
}

console.log('Slack lane: paste your Slack app\'s User OAuth Token (it starts with xoxp-). See docs/agents.md for how to make the app.');
const token = await hidden('Token (hidden; Enter with nothing to remove the stored one): ');

if (!token) {
  removeToken();
  switchLane(false);
  await restart('\nThe stored Slack token is removed and the Slack lane is off.');
  process.exit(0);
}
const who = await checkToken(token);
if (who.error) {
  console.error(`\n${who.error}`);
  process.exit(1);
}
if (who.bot) {
  console.log('\nNote: this is a bot token. Replies will come from the bot, not from you, and many agents ignore other bots. A user token (xoxp-) is the one to use.');
}
saveToken(token);
switchLane(true);
await restart(`\nSaved. The board will read Slack as ${who.user} in ${who.team}.`);
