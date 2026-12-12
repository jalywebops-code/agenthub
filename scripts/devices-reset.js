// Get back in if device trust locked you out: `npm run devices-reset`. Run it yourself in Terminal on this computer.
// It turns device trust off (devices you trusted stay listed) and restarts the board; log in with your PIN, then turn it
// on again in Settings → Trusted devices.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { config } from '../lib/config.js';
import { createDeviceStore } from '../lib/devices.js';
import { restartBoard, restartCommand } from '../lib/service.js';

if (!process.stdin.isTTY) {
  console.error('Run this yourself in Terminal: npm run devices-reset');
  process.exit(1);
}
const file = path.join(config.dataDir, 'devices.json');
if (!fs.existsSync(file)) { console.log('Device trust was never turned on. Nothing to do.'); process.exit(0); }
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const answer = (await rl.question('Turn device trust off so any device with the PIN can log in? Type yes: ')).trim().toLowerCase();
rl.close();
if (answer !== 'yes') { console.log('Nothing changed.'); process.exit(0); }
createDeviceStore(file).setMode('off');
let restarted = false;
try { await restartBoard(); restarted = true; } catch { /* reported below */ }
console.log(restarted
  ? '\nDevice trust is off and the board restarted. Log in with your PIN.\n'
  : `\nDevice trust is off but the board was NOT restarted, so it still enforces it. Restart it with:  ${(await restartCommand()) || 'npm start'}\n`);
