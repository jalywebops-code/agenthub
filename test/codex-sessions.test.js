// Only synthetic rollout logs and a recording stand-in for tmux.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../lib/config.js';
import * as codex from '../lib/lanes/codex.js';
import { fakeTmux } from './helpers/fake-tmux.js';

const terminal = fakeTmux({ paneIs: 'codex' });
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-codex-'));
config.codex.sessionsDir = root;
const now = new Date();
const day = path.join(root, String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'));
fs.mkdirSync(day, { recursive: true });

function rollout(id, originator, source) {
  const meta = { type: 'session_meta', payload: { id, cwd: '/example', originator, source } };
  const question = { type: 'response_item', payload: { type: 'message', role: 'user', content: 'Test prompt' } };
  fs.writeFileSync(path.join(day, `rollout-${id}.jsonl`), [meta, question].map((e) => JSON.stringify(e)).join('\n') + '\n');
}

test('a local Codex Desktop rollout is identified by its originator, not the shared vscode source', async () => {
  rollout('desktop', 'Codex Desktop', 'vscode');
  rollout('other', 'codex-tui', 'vscode');
  rollout('child', 'Codex Desktop', { subagent: {} });
  const { cards } = await codex.collect();
  const app = cards.find((c) => c.ref === 'desktop');
  assert.equal(app.inApp, true);
  assert.equal(app.canReply, false);
  assert.match(app.replyBlockedReason, /Codex app/);
  assert.equal(cards.find((c) => c.ref === 'other').inApp, false);
  const child = cards.find((c) => c.ref === 'child');
  assert.equal(child.inApp, false);
  assert.equal(child.automated, true);
  assert.equal(child.subagent, true);
  await assert.rejects(codex.send(app, { kind: 'reply', message: 'test' }), /Codex app/);
  assert.deepEqual(terminal.keys(), []);
});

test('a Codex controller requires the exact log and never labels an app, editor or subagent', async () => {
  rollout('controlled', 'codex-tui', 'cli');
  rollout('other-terminal', 'codex-tui', 'cli');
  rollout('editor', 'codex-tui', 'vscode');
  rollout('desktop', 'Codex Desktop', 'vscode');
  rollout('child', 'Codex Desktop', { subagent: {} });
  const controller = { agent: 'hermes', kind: 'parent' };
  const { cards } = await codex.collect((agent, pid, file) => {
    assert.equal(agent, 'codex');
    assert.match(file, /rollout-(controlled|other-terminal)\.jsonl$/);
    return file.endsWith('/rollout-controlled.jsonl') ? controller : undefined;
  });
  const card = cards.find((c) => c.ref === 'controlled');
  assert.deepEqual(card.controller, controller);
  assert.equal(card.canReply, false);
  assert.equal(cards.filter((c) => c.controller).length, 1);
  assert.equal(cards.find((c) => c.ref === 'other-terminal').terminalLog, true);
});

test('a project folder alone cannot attach a desktop chat, an editor or a one-shot run to tmux', () => {
  const cwd = '/example';
  const logs = new Map([
    ['desktop', { cwd, source: 'vscode', inApp: true }],
    ['editor', { cwd, source: 'vscode' }],
    ['one-shot', { cwd, oneShot: true }],
  ]);
  assert.equal(codex.rolloutForPane([], cwd, logs), '');
  logs.set('cli', { cwd, source: 'cli' });
  assert.equal(codex.rolloutForPane([], cwd, logs), 'cli');
  assert.equal(codex.rolloutForPane(['desktop'], cwd, logs), '');
  assert.equal(codex.rolloutForPane(['cli'], cwd, logs), 'cli');
  assert.equal(codex.rolloutForPane([], '/another-folder', logs), '');
});

test('two terminals using one folder need an unambiguous open log to identify the chat', () => {
  const cwd = '/example';
  const logs = new Map([['chat-1', { cwd, source: 'cli' }], ['chat-2', { cwd, source: 'cli' }]]);
  assert.equal(codex.rolloutForPane([], cwd, logs), '');
  assert.equal(codex.rolloutForPane(['chat-2'], cwd, logs), 'chat-2');
  assert.equal(codex.rolloutForPane(['chat-1', 'chat-2'], cwd, logs), '');
  logs.delete('chat-1');
  assert.equal(codex.rolloutForPane([], cwd, logs, false), '');
  assert.equal(codex.rolloutForPane(['chat-2'], cwd, logs, false), 'chat-2');
});
