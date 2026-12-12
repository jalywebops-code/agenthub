// Add an agent: what the setup records about who added it, that Detect leaves your own entries alone, and the connection test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyChanges, defaultSetup } from '../lib/setup.js';
import { detect } from '../lib/detect.js';
import { testAgent } from '../lib/agent_test.js';

const HOME = '/Users/you';
const checks = { home: HOME, isExecutable: () => true, isDir: () => true, findOnPath: () => true, addresses: () => [] };
const here = path.dirname(fileURLToPath(import.meta.url));

const computer = (programs) => ({ home: HOME, isExecutable: (x) => programs.includes(x), isDir: () => false, readJson: () => null, listDir: () => [], pathDirs: [`${HOME}/.local/bin`] });

test('an agent added by hand is marked manual; one from a Detect suggestion is marked detected', () => {
  const byHand = applyChanges(defaultSetup(), { agents: { addAcp: { label: 'Mine', command: '/bin/mine', args: 'acp' } } }, { local: true, checks });
  assert.equal(byHand.setup.agents.acp[0].source, 'manual');
  const suggested = applyChanges(defaultSetup(), { agents: { addAcp: [{ label: 'Goose', command: '/bin/goose', args: ['acp'], source: 'detected' }] } }, { local: true, checks });
  assert.equal(suggested.setup.agents.acp[0].source, 'detected');
  const claude = applyChanges(defaultSetup(), { agents: { addClaude: { label: 'Claude Work', command: '/bin/claude', configDir: '~/.claude-work' } } }, { local: true, checks });
  assert.equal(claude.setup.agents.claude.at(-1).source, 'manual');
  // from a phone: refused
  assert.ok(applyChanges(defaultSetup(), { agents: { addAcp: { label: 'Mine', command: '/bin/mine' } } }, { local: false, checks }).error);
});

test('Detect never offers an agent you already added by hand, even under another name', () => {
  const s = defaultSetup();
  s.agents.acp = [{ id: 'acp-mine', label: 'My own name', command: `${HOME}/tools/agy-link`, args: ['acp'], enabled: true, source: 'manual' }];
  const programs = [`${HOME}/.local/bin/claude`, `${HOME}/.local/bin/agy`];
  assert.equal(detect(s, computer(programs)).some((i) => i.id === 'acp:agy'), true, 'a different program is still offered');
  s.agents.acp[0].command = `${HOME}/.local/bin/agy`;
  assert.equal(detect(s, computer(programs)).some((i) => i.id === 'acp:agy'), false);
});

test('Detect leaves a manual Claude account alone even when its command is missing', () => {
  const s = defaultSetup();
  s.agents.claude = [{ id: 'claude-work', label: 'Claude Work', command: '/gone/claude', configDir: '~/.claude-work', enabled: true, source: 'manual', readOnly: [] }];
  const items = detect(s, computer([`${HOME}/.local/bin/claude`]));
  assert.equal(items.some((i) => i.id === 'claude:claude-work:command'), false);
  delete s.agents.claude[0].source;
  assert.equal(detect(s, computer([`${HOME}/.local/bin/claude`])).some((i) => i.id === 'claude:claude-work:command'), true);
});

test('Test connection: a version check for plain agents, the protocol hello for ACP, plain words when it fails', async () => {
  const env = { home: HOME, isExecutable: (x) => x === process.execPath, pathDirs: [] };
  const knock = async (port) => port === 9119;
  const ok = await testAgent({ type: 'codex', command: process.execPath }, { env, knock });
  assert.equal(ok.ok, true);
  assert.match(ok.message, /v\d+/);
  assert.equal((await testAgent({ type: 'codex', command: '/nope/agent' }, { env, knock })).ok, false);
  assert.equal((await testAgent({ type: 'nothing' }, { env, knock })).ok, false);
  assert.equal((await testAgent({ type: 'hermes', url: 'http://127.0.0.1:9119' }, { env, knock })).ok, true);
  assert.equal((await testAgent({ type: 'hermes', url: 'http://127.0.0.1:1' }, { env, knock })).ok, false);
  assert.equal((await testAgent({ type: 'hermes', url: 'http://example.com:9119' }, { env, knock })).ok, false);
  assert.equal((await testAgent({ type: 'acp', command: process.execPath, args: Array(9).fill('x') }, { env, knock })).ok, false);
  const hello = await testAgent({ type: 'acp', command: process.execPath, args: [path.join(here, 'helpers/fake-acp.js')] }, { env, knock });
  assert.equal(hello.ok, true, hello.message);
});
