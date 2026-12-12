#!/usr/bin/env node
// npm run promote            a dry run: checks everything and shows what would be published, pushes nothing
// npm run promote -- --message "Release note" --push    publishes, after you type the public repo's name
// Options: --public <dir> (default ../agenthub-public), --private <dir>, --skip-tests, --allow-branch. See lib/promote.js.
import path from 'node:path';
import readline from 'node:readline/promises';
import { parseArgs, promote } from '../lib/promote.js';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const opts = parseArgs(process.argv.slice(2), { privateDir: root, publicDir: path.resolve(root, '..', 'agenthub-public') });
if (opts.error) { console.error(opts.error); process.exit(2); }
if (opts.push && !process.stdin.isTTY) { console.error('Publishing needs you at the keyboard: run it yourself in Terminal.'); process.exit(2); }

const result = await promote(opts, {
  log: (t) => console.log(t),
  confirm: async (question, expected) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await rl.question(question)).trim();
    rl.close();
    return answer === expected;
  },
});
process.exit(result.ok ? 0 : 1);
