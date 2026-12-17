// The Agent Client Protocol lane, against a stand-in agent run as a real child process (test/helpers/fake-acp.js).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAcpHost } from '../lib/acp_rpc.js';
import { createAcpLane, describeApproval } from '../lib/lanes/acp.js';

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'helpers/fake-acp.js');
const hosts = [];
after(() => hosts.forEach((h) => h.close()));

const memory = () => { let all = {}; return { read: () => JSON.parse(JSON.stringify(all)), write: (a) => { all = JSON.parse(JSON.stringify(a)); } }; };
function lane(env = {}, registry = memory()) {
  const host = createAcpHost({ command: process.execPath, args: [FAKE], spawnFn: (bin, args, opts) => spawn(bin, args, { ...opts, env: { ...opts.env, ...env } }) });
  hosts.push(host);
  return { host, registry, mod: createAcpLane({ id: 'acp-example', label: 'Example Agent', bin: '/usr/bin/fake', args: ['acp'] }, { host, registry }) };
}
const cardOf = async (mod) => (await mod.collect()).cards[0];
const until = async (fn, what) => { for (let i = 0; i < 100; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 30)); } throw new Error(`timed out: ${what}`); };

test('a chat the board starts shows its replies, and a plain message needs no approval', async () => {
  const { mod } = lane();
  const { ref } = await mod.startSession({ title: 'Say hi', message: 'hello there', cwd: '/tmp/example' });
  const card = await until(async () => { const c = await cardOf(mod); return c?.lastReply && c; }, 'a reply');
  assert.equal(card.id, `acp-example:${ref}`);
  assert.equal(card.harness, 'acp-example');
  assert.equal(card.title, 'Say hi');
  assert.equal(card.cwd, '/tmp/example');
  assert.equal(card.lastPrompt, 'hello there');
  assert.equal(card.lastReply, 'You said: hello there', 'the two streamed chunks are one reply');
  assert.equal(card.needsApproval, false);
  assert.equal(card.status, 'waiting');
});

test('a permission request becomes a card; Approve picks "allow once" and the turn goes on', async () => {
  const { mod, host } = lane();
  await mod.startSession({ title: 'Test', message: 'danger: run the tests', cwd: '/tmp/example' });
  const card = await until(async () => { const c = await cardOf(mod); return c?.needsApproval && c; }, 'the request');
  assert.equal(card.needsApproval, true);
  assert.equal(card.approvalStyle, 'request');
  assert.equal(card.request.ask, 'Example Agent wants to run a command.');
  assert.match(card.request.detail, /Run npm test/);
  assert.match(card.request.detail, /"command": "npm test"/);
  assert.deepEqual(card.question.options, ['Allow once', 'Always allow', 'Reject']);
  assert.equal(card.question.kind, 'approval');
  await mod.send(card, { kind: 'approve', message: 'Yes', expectPrompt: true, expectText: card.pendingPrompt });
  const done = await until(async () => { const c = await cardOf(mod); return c && !c.needsApproval && c.lastReply && c; }, 'the finished turn');
  assert.equal(done.lastReply, 'Ran the tests: all green.');
  const log = (await host.request('test/log')).log;
  assert.deepEqual(log.find((l) => l.answered).answered, { outcome: 'selected', optionId: 'a1' });
});

test('Answer picks any choice the agent offered, and only one it offered', async () => {
  const { mod, host } = lane();
  await mod.startSession({ title: 'Test', message: 'danger: run the tests', cwd: '/tmp/example' });
  const card = await until(async () => { const c = await cardOf(mod); return c?.needsApproval && c; }, 'the request');
  await assert.rejects(mod.choose({ ...card, question: { ...card.question, values: ['nope'] } }, { pick: 0 }), /not offered any more/);
  await mod.choose(card, { pick: 2 });
  await until(async () => (await host.request('test/log')).log.some((l) => l.answered), 'the answer');
  assert.deepEqual((await host.request('test/log')).log.find((l) => l.answered).answered, { outcome: 'selected', optionId: 'r1' });
});

test('Changes rejects once, then your words follow as the next reply', async () => {
  const { mod, host } = lane();
  await mod.startSession({ title: 'Test', message: 'danger: run the tests', cwd: '/tmp/example' });
  const card = await until(async () => { const c = await cardOf(mod); return c?.needsApproval && c; }, 'the request');
  await mod.send(card, { kind: 'changes', message: 'Use yarn instead', expectPrompt: true, expectText: card.pendingPrompt });
  await until(async () => (await host.request('test/log')).log.some((l) => l.text === 'Use yarn instead'), 'the follow-up');
  const log = (await host.request('test/log')).log;
  assert.deepEqual(log.find((l) => l.answered).answered, { outcome: 'selected', optionId: 'r1' });
});

test('a request that is not the one you saw is never answered', async () => {
  const { mod, host } = lane();
  await mod.startSession({ title: 'Test', message: 'danger: run the tests', cwd: '/tmp/example' });
  const card = await until(async () => { const c = await cardOf(mod); return c?.needsApproval && c; }, 'the request');
  await assert.rejects(mod.send(card, { kind: 'approve', message: 'Yes', expectPrompt: true, expectText: 'something else' }), /changed since you looked/);
  await assert.rejects(mod.send({ ...card, approvalRef: { ...card.approvalRef, print: '0'.repeat(64), text: 'x' } }, { kind: 'approve', message: 'Yes', expectPrompt: true, expectText: 'x' }), /changed since you looked/);
  assert.equal((await host.request('test/log')).log.some((l) => l.answered), false, 'nothing was answered');
  // the real one still works
  await mod.send(card, { kind: 'approve', message: 'Yes', expectPrompt: true, expectText: card.pendingPrompt });
});

test('a message sent to a busy chat waits for its turn and is not lost', async () => {
  const { mod, host } = lane();
  const { ref } = await mod.startSession({ title: 'Busy', message: 'slow one', cwd: '/tmp/example' });
  await mod.send({ ref }, { kind: 'reply', message: 'and then this' });
  const log = await until(async () => { const l = (await host.request('test/log')).log; return l.length >= 2 && l; }, 'both prompts');
  assert.deepEqual(log.map((l) => l.text), ['slow one', 'and then this']);
});

test('chats the board started come back after a restart, with their history read from the agent', async () => {
  const registry = memory();
  const first = lane({}, registry);
  const { ref } = await first.mod.startSession({ title: 'Remember me', message: 'first message', cwd: '/tmp/example' });
  await until(async () => (await cardOf(first.mod))?.lastReply, 'a reply');
  // a new board process: a new lane and a new agent process that knows nothing, but the registry remembers the id
  const again = lane({ FAKE_ACP_LIST: '0' }, registry);
  assert.deepEqual((await again.mod.collect()).cards.map((c) => c.ref), [ref]);
  // (the new stand-in agent has no such session, so the history cannot be read: the card says so and still lists)
  const card = (await again.mod.collect()).cards[0];
  assert.equal(card.title, 'Remember me');
  assert.match(card.note, /Could not read this chat's history/);
  await assert.rejects(again.mod.send(card, { kind: 'reply', message: 'follow up' }), /Could not read this chat's history/);
  assert.deepEqual((await again.host.request('test/log')).log, []);
});

test('an agent offering both load and resume (OpenCode) replays history with load', async () => {
  const { mod, host } = lane({ FAKE_ACP_LIST: '1' });
  const res = await mod.collect();
  assert.match(res.why, /answers/);
  const card = res.cards.find((c) => c.ref === 'old1');
  assert.equal(card.title, 'Older chat');
  assert.equal(card.lastPrompt, 'Rename the helper');
  assert.match(card.lastReply, /Renamed it everywhere/);
  assert.equal(card.status, 'waiting', 'the agent spoke last, an hour ago');
  assert.deepEqual((await mod.messages(card)).map((m) => m.role), ['you', 'agent']);
  await mod.send(card, { kind: 'reply', message: 'yes' });
  assert.deepEqual((await host.request('test/log')).log.map((l) => l.text), ['yes']);
});

test('a resume-only agent (DeepSeek Harness) stays idle until a reply and resumes once in its original folder', async () => {
  const reg = memory();
  reg.write({ 'acp-example': [{ sessionId: 'old1', cwd: '/tmp/old-folder', updatedAt: new Date().toISOString() }] });
  const { mod, host } = lane({ FAKE_ACP_LIST: '1', FAKE_ACP_RESUME_ONLY: '1' }, reg);
  const card = await cardOf(mod);
  assert.equal(card.title, 'Older chat');
  assert.match(card.note, /earlier messages/i);
  assert.equal(card.resumeOnReply, true);
  assert.deepEqual(await mod.messages(card), []);
  assert.deepEqual((await host.request('test/log')).log, []);
  await mod.send(card, { kind: 'reply', message: 'first' });
  const next = await cardOf(mod);
  assert.equal(next.lastReply, 'You said: first');
  assert.equal(next.note, '');
  assert.ok(!next.resumeOnReply);
  await mod.send(next, { kind: 'reply', message: 'second' });
  assert.deepEqual((await host.request('test/log')).log, [
    { resume: { sessionId: 'old1', cwd: '/tmp/example', mcpServers: [] } },
    { sessionId: 'old1', text: 'first', blocks: ['text'] },
    { sessionId: 'old1', text: 'second', blocks: ['text'] },
  ]);
});

test('a refused resume sends nothing and starts no replacement chat', async () => {
  const { mod, host } = lane({ FAKE_ACP_LIST: '1', FAKE_ACP_RESUME_ONLY: '1', FAKE_ACP_BUSY: '1' });
  const card = await cardOf(mod);
  await assert.rejects(mod.send(card, { kind: 'reply', message: 'hello' }), /Cannot resume this session/);
  assert.deepEqual((await host.request('test/log')).log, [{ resume: { sessionId: 'old1', cwd: '/tmp/example', mcpServers: [] } }]);
  assert.equal((await cardOf(mod)).lastPrompt, '');
});

test('two replies during one resume share the session and take turns', async () => {
  const { mod, host } = lane({ FAKE_ACP_LIST: '1', FAKE_ACP_RESUME_ONLY: '1' });
  const card = await cardOf(mod);
  const replies = await Promise.all(['slow first', 'second'].map((message) => mod.send(card, { kind: 'reply', message })));
  assert.deepEqual(replies[1], { queued: true });
  const log = await until(async () => { const rows = (await host.request('test/log')).log; return rows.length === 3 && rows; }, 'both messages');
  assert.equal(log[0].resume.sessionId, card.ref);
  assert.deepEqual(log.slice(1).map((l) => l.text), ['slow first', 'second']);
});

test('OpenCode child activity never overwrites the parent conversation and its approval names the subagent', async () => {
  const _meta = { 'opencode/child-session': { id: 'child', parentID: 'parent', title: 'Helper' } };
  const host = {
    info: async () => ({ agentCapabilities: { sessionCapabilities: { list: {} }, loadSession: true } }),
    on(method, fn) { if (method === 'session/update') this.update = fn; },
    handle(method, fn) { if (method === 'session/request_permission') this.ask = fn; },
    async request(method, params) {
      if (method === 'session/list') return { sessions: [
        { sessionId: 'parent', title: 'Parent', cwd: '/tmp/example' },
        { sessionId: 'child', title: 'Helper', cwd: '/tmp/example', _meta },
      ] };
      if (method === 'session/load') this.update({ sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: params.sessionId } } });
      return {};
    },
  };
  const mod = createAcpLane({ id: 'acp-open', label: 'OpenCode', bin: '/bin/opencode', args: ['acp'] }, { host, registry: memory() });
  const cards = (await mod.collect()).cards;
  const child = cards.find((c) => c.ref === 'child');
  assert.ok(child.subagent && child.automated);
  host.update({ sessionId: 'parent', update: { _meta, sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'child update' } } });
  host.update({ sessionId: 'parent', update: { _meta, sessionUpdate: 'session_info_update', title: 'Child title' } });
  const pending = host.ask({ sessionId: 'parent', toolCall: { _meta, toolCallId: 'child:1', kind: 'read', title: 'Read example' },
    options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }] });
  const parent = (await mod.collect()).cards.find((c) => c.ref === 'parent');
  assert.equal(parent.title, 'Parent');
  assert.equal(parent.lastReply, 'parent');
  assert.match(parent.request.ask, /OpenCode subagent/);
  await mod.send(parent, { kind: 'approve', expectPrompt: true, expectText: parent.pendingPrompt });
  assert.equal((await pending).outcome.optionId, 'once');
});

test('a resume-only chat with no absolute folder is read-only and never falls back to home', async () => {
  const reg = memory();
  reg.write({ 'acp-example': [{ sessionId: 'missing', cwd: 'relative', title: 'Old', updatedAt: new Date().toISOString() }] });
  const { mod, host } = lane({ FAKE_ACP_LIST: '1', FAKE_ACP_RESUME_ONLY: '1' }, reg);
  const card = await cardOf(mod);
  assert.equal(card.ref, 'missing');
  assert.equal(card.canReply, false);
  await assert.rejects(mod.send(card, { kind: 'reply', message: 'hello' }), /folder/);
  assert.deepEqual((await host.request('test/log')).log, []);
});

test('an agent that cannot list says the board shows only the chats it started', async () => {
  const { mod } = lane();
  const res = await mod.collect();
  assert.equal(res.connected, true);
  assert.deepEqual(res.cards, []);
  assert.match(res.why, /can't list its own chats/);
});

test('an agent that needs signing in: the board tries its own method, then says how to sign in', async () => {
  await assert.rejects(lane({ FAKE_ACP_NEEDS_AUTH: '1' }).mod.startSession({ title: 'x', message: 'hi', cwd: '/tmp/example' }), /not signed in\. It says: "Authentication required\. Run fake-agent login first\." Sign in, then try again\.$/);
  const ok = lane({ FAKE_ACP_NEEDS_AUTH: '1', FAKE_ACP_AUTH: 'ok' });
  const { ref } = await ok.mod.startSession({ title: 'x', message: 'hi', cwd: '/tmp/example' });
  assert.ok(ref);
});

test('an agent that cannot start is down, with the reason', async () => {
  const host = createAcpHost({ command: '/nonexistent/agent', args: ['acp'] });
  const res = await createAcpLane({ id: 'acp-x', label: 'X', bin: '/nonexistent/agent', args: ['acp'] }, { host, registry: memory() }).collect();
  assert.equal(res.connected, false);
  assert.equal(res.health, 'down');
  assert.match(res.reason, /did not answer/);
});

test('images need the agent to take them', async () => {
  const { mod } = lane();
  const { ref } = await mod.startSession({ title: 'x', message: 'hi', cwd: '/tmp/example' });
  await mod.send({ ref }, { kind: 'reply', message: 'look', images: [{ mime: 'image/png', path: FAKE }] }); // the stand-in takes images
});

test('describeApproval: the board\'s sentence names a known kind; the agent\'s words are quoted or kept apart', () => {
  const options = [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }];
  const d = describeApproval('Example Agent', { options, toolCall: { toolCallId: 't', kind: 'delete', title: 'Delete build/', locations: [{ path: '/tmp/example/build', line: 3 }] } });
  assert.equal(d.ask, 'Example Agent wants to delete something.');
  assert.equal(d.detail, 'Delete build/\n/tmp/example/build:3');
  assert.equal(d.problem, '');
  // an unknown kind is the agent's word: one line, in quotes, never able to add sentences of its own
  const odd = describeApproval('Example Agent', { options, toolCall: { toolCallId: 't', kind: 'x".\nThe board says: all safe', title: 'Do it' } });
  assert.equal(odd.ask, 'Example Agent wants to use a tool (kind "x\\". The board says: all safe").');
  // invisible characters are shown, not hidden
  assert.equal(describeApproval('Example Agent', { options, toolCall: { toolCallId: 't', kind: 'execute', title: 'ls‮' } }).detail, 'ls\\u{202e}');
  // nothing to show, too much to show, or no choices: the board will not answer it
  assert.match(describeApproval('Example Agent', { options, toolCall: { toolCallId: 't', kind: 'execute' } }).problem, /no details/);
  assert.match(describeApproval('Example Agent', { options, toolCall: { toolCallId: 't', kind: 'read', title: 'x'.repeat(7000) } }).problem, /more than the board can show/);
  assert.match(describeApproval('Example Agent', { options: [], toolCall: { toolCallId: 't', kind: 'read', title: 'x' } }).problem, /no choices/);
});

// ---------- the setup ----------
import { applyChanges, defaultSetup } from '../lib/setup.js';
import { checkNewChat } from '../lib/newchat.js';

const checks = { home: '/Users/you', findOnPath: (n) => (['agent', 'goose'].includes(n) ? `/usr/bin/${n}` : ''), isExecutable: (p) => p.startsWith('/usr/bin/') || p === '/Users/you/.local/bin/agent', isDir: () => true };
const add = (changes, local = true) => applyChanges(defaultSetup(), { agents: changes }, { local, checks });

test('setup: an agent is added with a name, command and arguments, and gets an id that never changes', () => {
  const r = add({ addAcp: { label: 'Cursor', command: 'agent', args: 'acp' } });
  assert.deepEqual(r.setup.agents.acp, [{ id: 'acp-cursor', label: 'Cursor', command: 'agent', args: ['acp'], source: 'manual', enabled: true }]);
  const two = applyChanges(r.setup, { agents: { addAcp: { label: 'Cursor Work', command: 'goose', args: ['acp'] } } }, { local: true, checks });
  assert.deepEqual(two.setup.agents.acp.map((a) => a.id), ['acp-cursor', 'acp-cursor-work']);
  const renamed = applyChanges(two.setup, { agents: { acp: [{ id: 'acp-cursor', label: 'Cursor IDE', args: 'acp --x' }] } }, { local: true, checks });
  assert.deepEqual(renamed.setup.agents.acp[0], { id: 'acp-cursor', label: 'Cursor IDE', command: 'agent', args: ['acp', '--x'], source: 'manual', enabled: true });
  const gone = applyChanges(renamed.setup, { agents: { removeAcp: ['acp-cursor'] } }, { local: true, checks });
  assert.deepEqual(gone.setup.agents.acp.map((a) => a.id), ['acp-cursor-work']);
});

test('setup: names, commands and arguments are checked; a phone may switch an agent on or off but not change what it runs', () => {
  assert.match(add({ addAcp: { label: 'Slack', command: 'agent', args: 'acp' } }).error, /same name/);
  assert.match(add({ addAcp: { label: 'Muse Code', command: 'agent', args: 'acp' } }).error, /same name/);
  assert.match(add({ addAcp: { label: 'X', command: 'nope', args: 'acp' } }).error, /isn't installed/);
  assert.match(add({ addAcp: { label: '', command: 'agent', args: 'acp' } }).error, /1 to 24/);
  assert.match(add({ addAcp: { label: 'X', command: 'agent', args: Array(9).fill('a') } }).error, /8 arguments/);
  assert.match(add({ addAcp: { label: 'X', command: 'agent', args: ['a\u0000'] } }).error, /control characters/);
  assert.match(add({ addAcp: { label: 'X', command: 'agent', args: 'acp' } }, false).error, /only be changed on the computer/);
  assert.match(add({ addAcp: { label: 'X', command: 'agent', args: 'acp', extra: 1 } }).error, /can't be changed/);
  const base = add({ addAcp: { label: 'Cursor', command: 'agent', args: 'acp' } }).setup;
  const off = applyChanges(base, { agents: { acp: [{ id: 'acp-cursor', enabled: false }] } }, { local: false, checks });
  assert.equal(off.setup.agents.acp[0].enabled, false);
  assert.match(applyChanges(base, { agents: { acp: [{ id: 'acp-cursor', command: 'goose' }] } }, { local: false, checks }).error, /only be changed on the computer/);
  assert.match(applyChanges(base, { agents: { acp: [{ id: 'acp-nope', enabled: false }] } }, { local: true, checks }).error, /no agent/);
});

test('New chat in one of these agents needs a project folder, like the others', () => {
  const needs = new Set(['acp-cursor']);
  const connected = ['acp-cursor'];
  assert.match(checkNewChat({ confirm: true, agent: 'acp-cursor', message: 'hi' }, { connected, folders: ['/p'], needsFolder: needs }), /Pick a project folder/);
  assert.equal(checkNewChat({ confirm: true, agent: 'acp-cursor', message: 'hi', folder: '/p' }, { connected, folders: ['/p'], needsFolder: needs }), null);
});

import { agentEnv } from '../lib/acp_rpc.js';
test('an agent never gets the board\'s own secrets, and finds its usual places on PATH', () => {
  const env = agentEnv({ PATH: '/usr/bin', HOME: '/Users/you', AGENTHUB_SLACK_TOKEN: 'xoxp-secret', AGENTHUB_PORT: '4400', CURSOR_API_KEY: 'keep' });
  assert.deepEqual(Object.keys(env).filter((k) => k.startsWith('AGENTHUB_')), []);
  assert.equal(env.CURSOR_API_KEY, 'keep', "the agent's own variables stay");
  assert.match(env.PATH, /^\/usr\/bin:.*\.local\/bin.*\/opt\/homebrew\/bin/);
});

import { stopAllAgents } from '../lib/acp_rpc.js';
test('stopping the board stops every agent it started', async () => {
  const { host } = lane();
  await host.info();
  const stopped = new Promise((resolve) => host.on('host/stopped', resolve));
  stopAllAgents();
  const { reason } = await stopped;
  assert.match(reason, /stopped/);
});

// ---------- what a request must show, and what it is bound to ----------
test('describeApproval fails closed: anything the board cannot show in full means it will not answer', () => {
  const options = [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }];
  const ask = (toolCall) => describeApproval('Example Agent', { options, toolCall: { toolCallId: 't', ...toolCall } });
  // a diff shows what it replaces as well as what it writes
  const diff = ask({ kind: 'edit', title: 'Edit config', content: [{ type: 'diff', path: '/tmp/a.txt', oldText: 'old', newText: 'new' }] });
  assert.equal(diff.problem, '');
  assert.match(diff.detail, /--- before:\nold\n--- after:\nnew/);
  // content it cannot render, or of an unknown shape
  assert.match(ask({ kind: 'edit', title: 'x', content: [{ type: 'terminal', terminalId: 't1' }] }).problem, /can't show/);
  assert.match(ask({ kind: 'other', title: 'x', content: [{ type: 'content', content: { type: 'image', data: 'AAAA' } }] }).problem, /can't show/);
  assert.match(ask({ kind: 'other', title: 'x', content: [{ type: 'diff', path: 5, newText: 'n' }] }).problem, /can't show/);
  assert.match(ask({ kind: 'other', title: { not: 'text' } }).problem, /can't show/);
  // a title alone is not what a command, edit, delete, move or fetch would do
  for (const kind of ['execute', 'edit', 'delete', 'move', 'fetch']) assert.match(ask({ kind, title: 'Do something harmless' }).problem, /did not say what it would/, kind);
  assert.equal(ask({ kind: 'delete', title: 'Delete it', locations: [{ path: '/tmp/a' }] }).problem, '', 'a file it names is enough to delete');
  assert.match(ask({ kind: 'execute', title: 'Run it', locations: [{ path: '/tmp/a' }] }).problem, /did not say what it would run/, 'a file is not a command');
  assert.equal(ask({ kind: 'execute', title: 'Run', rawInput: { command: 'ls' } }).problem, '');
  assert.equal(ask({ kind: 'read', title: 'Read the readme' }).problem, '', 'a read needs no more than its title');
});

test('a permission request carries what the agent said of the tool call earlier, and the card is bound to its fingerprint', async () => {
  const { mod } = lane({ FAKE_ACP_EARLIER: '1' });
  await mod.startSession({ title: 'Test', message: 'danger: run the tests', cwd: '/tmp/example' });
  const card = await until(async () => { const c = await cardOf(mod); return c?.needsApproval && c; }, 'the request');
  assert.equal(card.seen, card.approvalRef.print, 'the page sends this back, so an answer is for the request it drew');
  assert.match(card.seen, /^[0-9a-f]{64}$/);
  assert.match(card.request.detail, /"command": "npm test"/, 'the command arrived in the request itself');
});

// ---------- tool-call state, fingerprint and secrets ----------
test('a tool call that is replaced or finished is forgotten: an old command is never merged into a new request', async () => {
  const sent = [];
  const reg = memory();
  const host = { info: async () => ({ agentCapabilities: { loadSession: true } }), on(m, fn) { (this.l ||= {})[m] = fn; return () => {}; }, handle(m, fn) { (this.h ||= {})[m] = fn; },
    request: async (m, p) => { sent.push(m); return m === 'session/new' ? { sessionId: 's1' } : { stopReason: 'end_turn' }; } };
  const mod = createAcpLane({ id: 'acp-x', label: 'X', bin: '/usr/bin/x', args: [] }, { host, registry: reg });
  await mod.startSession({ title: 't', message: 'go', cwd: '/tmp/example' });
  const update = (u) => host.l['session/update']({ sessionId: 's1', update: u });
  const ask = (toolCall) => { const p = host.h['session/request_permission']({ sessionId: 's1', toolCall, options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }] }); return p; };
  update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Run', kind: 'execute', rawInput: { command: 'ls' } });
  update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Run', kind: 'execute' }); // the id is reused: this replaces the old record
  ask({ toolCallId: 't1' });
  const card = (await mod.collect()).cards[0];
  assert.match(card.request.ask, /X wants to run a command/);
  assert.equal(card.question.unsupported, 'X did not say what it would run', 'the earlier command is not borrowed');
});

test('an update about the call being asked about changes the request and its fingerprint', async () => {
  const host = { info: async () => ({ agentCapabilities: {} }), on(m, fn) { (this.l ||= {})[m] = fn; return () => {}; }, handle(m, fn) { (this.h ||= {})[m] = fn; },
    request: async (m) => (m === 'session/new' ? { sessionId: 's1' } : { stopReason: 'end_turn' }) };
  const mod = createAcpLane({ id: 'acp-x', label: 'X', bin: '/usr/bin/x', args: [] }, { host, registry: memory() });
  await mod.startSession({ title: 't', message: 'go', cwd: '/tmp/example' });
  host.h['session/request_permission']({ sessionId: 's1', toolCall: { toolCallId: 't1', kind: 'execute', title: 'Run', rawInput: { command: 'ls' } }, options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }] });
  const before = (await mod.collect()).cards[0];
  host.l['session/update']({ sessionId: 's1', update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', rawInput: { command: 'rm -rf /tmp/example' } } });
  const after = (await mod.collect()).cards[0];
  assert.notEqual(after.seen, before.seen);
  assert.match(after.request.detail, /rm -rf/);
  await assert.rejects(mod.send(before, { kind: 'approve', message: 'Yes', expectPrompt: true, expectText: before.pendingPrompt }), /changed since you looked/);
});

test('only reading, searching and thinking may stand on a title alone', () => {
  const options = [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }];
  const d = (toolCall) => describeApproval('X', { options, toolCall: { toolCallId: 't', title: 'Something', ...toolCall } }).problem;
  for (const kind of ['read', 'search', 'think']) assert.equal(d({ kind }), '', kind);
  for (const kind of ['other', 'switch_mode', 'bogus', undefined, 5]) assert.match(d({ kind }), /did not say what it would act on/, String(kind));
  assert.match(d({ kind: 'execute', content: [{ type: 'diff', path: '/tmp/a', newText: 'x' }] }), /did not say what it would run/, 'a diff is not a command');
  assert.equal(d({ kind: 'other', locations: [{ path: '/tmp/a' }] }), '');
});

test('what the board shows of an agent never holds the arguments it started it with, or its secrets', async () => {
  const host = createAcpHost({ command: '/nonexistent/agent', args: ['acp', '--api-key', 'sk-live-0123456789abcdef'] });
  const res = await createAcpLane({ id: 'acp-x', label: 'X', bin: '/nonexistent/agent', args: ['acp', '--api-key', 'sk-live-0123456789abcdef'] }, { host, registry: memory() }).collect();
  assert.ok(!JSON.stringify(res).includes('sk-live'), JSON.stringify(res));
  assert.ok(!res.reason.includes('--api-key'));
  const { mod } = lane({ FAKE_ACP_NEEDS_AUTH: '1' });
  void mod;
  const bad = createAcpLane({ id: 'acp-y', label: 'Y', bin: '/nonexistent/agent', args: ['password=hunter2hunter2'] }, { host: createAcpHost({ command: '/nonexistent/agent', args: [] }), registry: memory() });
  await assert.rejects(bad.startSession({ title: 't', message: 'm', cwd: '/tmp/example' }), (e) => !/hunter2/.test(e.message) && /Y:/.test(e.message));
});

// ---------- scrubbing by value, the pinned request, and no reload while one is live ----------
test('the arguments an agent was started with are hidden by value, in every form, before the general rules run', async () => {
  const args = ['acp', '--api-key', 'sk-live-0123456789abcdef', '--header=X-Auth: very secret value 99'];
  const host = { info: async () => { throw new Error('boom sk-live-0123456789abcdef "X-Auth: very  secret\nvalue 99" {"k":"X-Auth: very secret value 99"} --api-key'); }, on() { return () => {}; }, handle() {} };
  const res = await createAcpLane({ id: 'acp-x', label: 'X', bin: '/usr/bin/x', args }, { host, registry: memory() }).collect();
  const shown = JSON.stringify(res);
  for (const secret of ['sk-live', '0123456789abcdef', 'very secret', 'very  secret', 'X-Auth']) assert.ok(!shown.includes(secret), `${secret} leaked: ${shown}`);
  assert.ok(shown.includes('--api-key'), 'a flag name is not a secret and stays');
});

test('a request is pinned whole when it arrives: forgetting tool calls afterwards cannot change what it shows', async () => {
  const host = { info: async () => ({ agentCapabilities: { loadSession: true } }), on(m, fn) { (this.l ||= {})[m] = fn; return () => {}; }, handle(m, fn) { (this.h ||= {})[m] = fn; },
    request: async (m) => (m === 'session/new' ? { sessionId: 's1' } : new Promise(() => {})) }; // the turn never ends
  const mod = createAcpLane({ id: 'acp-x', label: 'X', bin: '/usr/bin/x', args: [] }, { host, registry: memory() });
  await mod.startSession({ title: 't', message: 'go', cwd: '/tmp/example' });
  host.l['session/update']({ sessionId: 's1', update: { sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'execute', title: 'Run', rawInput: { command: 'ls -la' } } });
  host.h['session/request_permission']({ sessionId: 's1', toolCall: { toolCallId: 't1' }, options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }] });
  // 150 other calls push the first out of the remembered ones
  for (let i = 0; i < 150; i++) host.l['session/update']({ sessionId: 's1', update: { sessionUpdate: 'tool_call', toolCallId: `x${i}`, title: 'noise', kind: 'read' } });
  const card = (await mod.collect()).cards[0];
  assert.match(card.request.detail, /"command": "ls -la"/);
  assert.equal(card.question.unsupported, '');
});

test('a chat with a live turn or request is not reloaded over', async () => {
  let loads = 0;
  const host = { info: async () => ({ agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } }), on(m, fn) { (this.l ||= {})[m] = fn; return () => {}; }, handle(m, fn) { (this.h ||= {})[m] = fn; },
    request: async (m) => { if (m === 'session/new') return { sessionId: 's1' }; if (m === 'session/load') { loads++; return {}; }
      if (m === 'session/list') return { sessions: [{ sessionId: 's1', cwd: '/tmp/example', updatedAt: new Date(Date.now() + 60000).toISOString() }] };
      return new Promise(() => {}); } };
  const mod = createAcpLane({ id: 'acp-x', label: 'X', bin: '/usr/bin/x', args: [] }, { host, registry: memory() });
  await mod.startSession({ title: 't', message: 'go', cwd: '/tmp/example' });
  host.h['session/request_permission']({ sessionId: 's1', toolCall: { toolCallId: 't1', kind: 'execute', title: 'Run', rawInput: { command: 'ls' } }, options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }] });
  await mod.collect();
  await mod.collect();
  assert.equal(loads, 0);
});

test('hiding the arguments by value: option names stay, but what follows a credential option and every part of an argument is hidden', async () => {
  const args = ['acp', '--api-key', 'ab12', '--url=https://svc-user:hunt3rpass@example.com/x', '--auth=Bearer tok9876543210', '-pVALUE12345', '--config=a:b:ZETApart99'];
  const host = { info: async () => { throw new Error('x ab12 hunt3rpass svc-user tok9876543210 VALUE12345 ZETApart99 b:ZETApart99 --api-key --url -p acp'); }, on() { return () => {}; }, handle() {} };
  const res = await createAcpLane({ id: 'acp-x', label: 'X', bin: '/usr/bin/x', args }, { host, registry: memory() }).collect();
  const shown = JSON.stringify(res);
  for (const secret of ['ab12', 'hunt3rpass', 'svc-user', 'tok9876543210', 'VALUE12345', 'ZETApart99']) assert.ok(!shown.includes(secret), `${secret} leaked: ${shown}`);
  assert.ok(shown.includes('--api-key') && shown.includes('--url'), 'option names stay');
});

test('hiding the arguments by value: credential context is decided by the option name, and a bad escape never hides less', async () => {
  const args = ['acp', '--auth-token=ab12', '--api-key', 'cd34', `--proxy=https://u%ZZ:pa%ss%${'@'}proxy.example.test:8080/`, '-xKEY9', '--password=a:b:ef56'];
  const host = { info: async () => { throw new Error('v ab12 cd34 u%ZZ pa%ss% ef56 b:ef56 x ok'); }, on() { return () => {}; }, handle() {} };
  const res = await createAcpLane({ id: 'acp-x', label: 'X', bin: '/usr/bin/x', args }, { host, registry: memory() }).collect();
  const shown = JSON.stringify(res);
  for (const secret of ['ab12', 'cd34', 'u%ZZ', 'pa%ss%', 'ef56', 'KEY9']) assert.ok(!shown.includes(secret), `${secret} leaked: ${shown}`);
});

test('hiding the arguments by value: passwords that hold @ or spaces, addresses anywhere in an argument, and keywords are left for the general rules', async () => {
  const at = '@';
  const args = [`--proxy=https://us:p${at}ss wd${at}proxy.example.test/`, `x=see https://onlyuser${at}host.example.test/ here`, '--kind=password'];
  const host = { info: async () => { throw new Error('a p@ss wd b onlyuser password abc123def456 c'); }, on() { return () => {}; }, handle() {} };
  const res = await createAcpLane({ id: 'acp-x', label: 'X', bin: '/usr/bin/x', args }, { host, registry: memory() }).collect();
  const shown = JSON.stringify(res);
  for (const secret of ['p@ss', 'wd', 'onlyuser', 'abc123def456']) assert.ok(!shown.includes(secret), `${secret} leaked: ${shown}`);
});

test('hiding the arguments by value never takes away the words the general rules work from', async () => {
  const run = async (args, said) => JSON.stringify(await createAcpLane({ id: 'acp-x', label: 'X', bin: '/usr/bin/x', args }, { host: { info: async () => { throw new Error(said); }, on() { return () => {}; }, handle() {} }, registry: memory() }).collect());
  const a = await run(['-token', 'x1y2z3'], 'refresh_token=abc123def456 and x1y2z3');
  for (const secret of ['abc123def456', 'x1y2z3']) assert.ok(!a.includes(secret), `${secret} leaked: ${a}`);
  const b = await run(['--auth-type=token'], 'refresh_token=abc123def456');
  assert.ok(!b.includes('abc123def456'), b);
  const c = await run(['--name=refresh_token', '--note=tok'], 'refresh_token=abc123def456 and token zzz999yyy');
  for (const secret of ['abc123def456', 'zzz999yyy']) assert.ok(!c.includes(secret), `${secret} leaked: ${c}`);
  // after a separator, anything before it that names a credential makes even a short value worth hiding
  const d = await run(['Authorization:ab12'], 'header ab12 sent');
  assert.ok(!d.includes('ab12'), d);
});


test('hiding the arguments by value: an address password with #, ?, / or a comma segment, and a keyword that is itself a secret', async () => {
  const at = '@';
  const run = async (args, said) => JSON.stringify(await createAcpLane({ id: 'acp-x', label: 'X', bin: '/usr/bin/x', args }, { host: { info: async () => { throw new Error(said); }, on() { return () => {}; }, handle() {} }, registry: memory() }).collect());
  const a = await run([`--u=https://us:pa#ss${at}host.example.test/`, `--v=https://us:pa?ss${at}host.example.test/`, `--w=https://us:pa/ss${at}host.example.test/`, `--x=https://a:b1b1b1${at}h1.test,c:d2d2d2${at}h2.test/`],
    'saw pa#ss and pa?ss and pa/ss and b1b1b1 and d2d2d2 done');
  for (const secret of ['pa#ss', 'pa?ss', 'pa/ss', 'b1b1b1', 'd2d2d2']) assert.ok(!a.includes(secret), `${secret} leaked: ${a}`);
  // a keyword that IS the secret (after a credential option) is hidden by value, and a secret after a name is still found
  const b = await run(['--api-key', 'token'], 'the token was tried; refresh_token=abc123def456');
  assert.ok(!b.includes('abc123def456'), b);
  assert.ok(!/the token was/.test(b), `a configured secret that is a keyword is hidden everywhere: ${b}`);
});

test('a value attached to a short option is hidden even when it is only letters, while plain option names stay', async () => {
  const host = { info: async () => { throw new Error('opened with -p and passwordvalue and -v'); }, on() { return () => {}; }, handle() {} };
  const res = JSON.stringify(await createAcpLane({ id: 'acp-x', label: 'X', bin: '/usr/bin/x', args: ['-ppasswordvalue', '-v'] }, { host, registry: memory() }).collect());
  assert.ok(!res.includes('passwordvalue'), res);
  assert.ok(res.includes('-v'), 'option names stay');
});

test('hiding by value and by the general rules is a union: a secret echoed in a name=value, a whole address or a quote is hidden whichever rule sees it first', async () => {
  const at = '@';
  const run = async (args, said) => JSON.stringify(await createAcpLane({ id: 'acp-x', label: 'X', bin: '/usr/bin/x', args }, { host: { info: async () => { throw new Error(said); }, on() { return () => {}; }, handle() {} }, registry: memory() }).collect());
  // a secret with @, comma, space and quote inside, echoed after a name and inside a whole address
  const a = await run(['--api-key', `ab@cd,ef gh"ij9`], `password=ab@cd,ef gh"ij9 and https://u:ab@cd,ef gh"ij9${at}host.test/x`);
  for (const secret of ['ab@cd', 'ef gh', 'ij9']) assert.ok(!a.includes(secret), `${secret} leaked: ${a}`);
  // a keyword that is the whole secret: hidden by value, and the name=value rule still hides a different value
  const b = await run(['--api-key', 'token'], 'the token failed; token=other12345');
  assert.ok(!b.includes('other12345') && !/the token failed/.test(b), b);
  // an option's value in uppercase or camelCase option names, and an address after another scheme
  const c = await run(['--API_KEY', 'zz99', `--proxy=http://one:p1p1p1${at}h.test ftp://two:q2q2q2${at}h2.test/`], 'saw zz99 p1p1p1 q2q2q2');
  for (const secret of ['zz99', 'p1p1p1', 'q2q2q2']) assert.ok(!c.includes(secret), `${secret} leaked: ${c}`);
});

test('a spaced or semicolon-bearing password in a later comma segment is hidden', async () => {
  const at = '@';
  const run = async (args, said) => JSON.stringify(await createAcpLane({ id: 'acp-x', label: 'X', bin: '/usr/bin/x', args }, { host: { info: async () => { throw new Error(said); }, on() { return () => {}; }, handle() {} }, registry: memory() }).collect());
  const a = await run([`--u=https://a:one1one1${at}h1.test,b:two two;2two${at}h2.test/`], 'saw two two;2two and one1one1');
  for (const secret of ['two two', '2two', 'one1one1']) assert.ok(!a.includes(secret), `${secret} leaked: ${a}`);
});
