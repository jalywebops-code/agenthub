import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as ui from '../public/activity.js';

test('detached terminals, CLI logs and desktop windows stay distinct from agent control', () => {
  for (const harness of ['claude', 'codex']) {
    const name = harness === 'claude' ? 'Claude Code' : 'Codex';
    assert.equal(ui.sessionLabel({ harness, detached: true, paneId: '%2' }), name + ' · Detached tmux');
    assert.equal(ui.sessionLabel({ harness, terminalLog: true, source: 'cli' }), name + ' · Terminal log');
    assert.equal(ui.sessionLabel({ harness, inApp: true, terminalLog: true }), name + ' · App');
    assert.equal(ui.sessionController({ harness, title: 'Hermes builder', source: 'kanban', detached: true }), null);
    assert.equal(ui.sessionController({ harness, controller: { agent: '__proto__', kind: 'parent' } }), null);
  }
});

test('a helper badge belongs to the recipient during the task, never the sender', () => {
  for (const [agent, label] of [['opencode', 'OpenCode'], ['deepseek', 'DeepSeek Harness']]) {
    assert.equal(ui.sessionController({ controller: { agent, kind: 'parent' } }).caption, 'via ' + label);
  }
  const d = { state: 'working', role: 'to', from: { harness: 'hermes' } };
  assert.equal(ui.sessionController({ delegation: d }).caption, 'Task from Hermes');
  for (const change of [{ state: 'done' }, { state: 'ready' }, { role: 'from' }]) {
    assert.equal(ui.sessionController({ delegation: { ...d, ...change } }), null);
  }
});

test('the account indicator counts only the sessions with evidence, keeping direct and closed sessions separate', () => {
  const a = { harness: 'claude-a', controller: { agent: 'hermes', kind: 'kanban' } };
  const b = { harness: 'claude-b', controller: { agent: 'hermes', kind: 'parent' } };
  const cards = [a, a, b, { harness: 'claude-a' }, { ...a, closedAt: 12 }, { ...a, status: 'done' }];
  const summary = ui.controllerCounts(cards, 'claude-a');
  assert.equal(summary.length, 1);
  assert.equal(summary[0].count, 2);
  assert.equal(summary[0].caption, 'Hermes builder');
  assert.equal(ui.controllerCounts(cards, 'claude-b')[0].caption, 'via Hermes');
  assert.deepEqual(ui.controllerCounts(cards, 'codex'), []);
});

test('the Claude Code session label is separate from the account and from permission to reply', () => {
  const lane = { kind: 'claude', name: 'Claude B', tag: 'B' };
  const card = { harness: 'claude-b', canReply: false };
  assert.equal(ui.sessionLabel({ ...card, inApp: true }, lane), 'Claude Code · App');
  assert.equal(ui.sessionLabel({ ...card, entrypoint: 'cli' }, lane), 'Claude Code · Terminal');
  assert.equal(ui.sessionLabel({ ...card, paneId: '%2' }, lane), 'Claude Code · Terminal');
  assert.equal(ui.sessionLabel({ ...card, entrypoint: 'sdk-cli' }, lane), 'Claude Code · One-shot');
  assert.equal(ui.sessionLabel({ ...card, readOnlyTag: 'Tools', readOnly: 'Example' }, lane), 'Claude Code · Tools');
  assert.equal(ui.sessionLabel({ ...card, source: 'live pid 123 (idle)' }, lane), 'Claude Code · Unknown source');
});

test('Codex Desktop, terminal, editor, subagent and one-shot have distinct sources', () => {
  const label = (card) => ui.sessionLabel({ harness: 'codex', ...card });
  assert.equal(label({ inApp: true, source: 'vscode' }), 'Codex · App');
  assert.equal(label({ source: 'cli', canReply: false }), 'Codex · Terminal');
  assert.equal(label({ paneId: '%7' }), 'Codex · Terminal');
  assert.equal(label({ source: 'vscode' }), 'Codex · App or editor');
  assert.equal(label({ automated: true, subagent: true }), 'Codex · Subagent');
  assert.equal(label({ automated: true }), 'Codex · One-shot');
});

test('the source comes from channel metadata only, with a distinct local and unknown state', () => {
  const label = (source) => ui.sessionLabel({ harness: 'hermes', source, title: 'Slack', lastReply: 'Telegram' });
  for (const [source, text] of [['desktop', 'App'], ['tui', 'Terminal'], ['cli', 'Terminal'], ['slack', 'Slack'],
    ['telegram', 'Telegram'], ['local', 'Local'], ['cron', 'Scheduled'], ['kanban', 'Kanban'], ['batch', 'Batch'],
    ['__proto__', 'Unknown source'], ['private text', 'Unknown source'], ['', 'Unknown source']]) {
    assert.equal(label(source), `Hermes · ${text}`);
  }
  assert.equal(ui.sessionLabel({ harness: 'openclaw', source: 'webchat' }), 'OpenClaw · Web chat');
  assert.equal(ui.sessionLabel({ harness: 'openclaw', automated: true }), 'OpenClaw · Subagent');
});

test('a Slack card names the bot, an ACP card names its agent and Muse Code identifies the CLI', () => {
  assert.equal(ui.sessionLabel({ harness: 'slack', slackAgent: 'Helper', source: 'Helper · #private' }), 'Helper · Slack');
  assert.equal(ui.sessionLabel({ harness: 'muse', source: 'branch private' }), 'Muse Code · CLI');
  for (const name of ['Gemini CLI', 'Antigravity', 'OpenCode', 'DeepSeek Harness']) {
    assert.equal(ui.sessionLabel({ harness: 'acp-test', source: 'some tool' }, { kind: 'acp', name }), `${name} · ACP`);
  }
  assert.equal(ui.sessionLabel({ subagent: true }, { kind: 'acp', name: 'OpenCode' }), 'OpenCode · ACP · Subagent');
});
