// The release path shares the board login, action-token and wake guards. Use an empty, isolated board.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { boot, browser } from './helpers/server.js';
import { startDemo } from './helpers/demo-server.js';

const route = '/api/private-promotion';
const off = { enabled: false };
const setup = { usage: { rings: false }, agents: { hermes: off, openclaw: off, codex: off, muse: off, claude: [] } };
async function login(base, options) {
  const client = browser(base, options);
  assert.equal((await client.post('/api/login', { pin: '12345678' })).status, 200);
  return client;
}

test('the signed-in board shows the action only on this project, never on a pending tool request', async (t) => {
  const agent = { id: 'acp-example', label: 'Example', command: process.execPath,
    args: [fileURLToPath(new URL('./helpers/fake-acp.js', import.meta.url))], enabled: true };
  let folder;
  const server = await boot({ setup: { ...setup, agents: { ...setup.agents, acp: [agent] } }, prepareHome({ home, root, port }) {
    const dir = path.join(home, '.local/share/agenthub');
    folder = path.join(home, 'projects', 'example');
    for (const name of [dir, folder, folder + '-other']) fs.mkdirSync(name, { recursive: true });
    fs.writeFileSync(path.join(dir, 'private-promotion.json'), JSON.stringify({
      repo: 'example/board-private', repoId: 1234, source: folder, live: root, port }), { mode: 0o600 });
  } });
  t.after(server.stop);
  const computer = await login(server.base);
  await computer.post('/api/refresh', {});
  for (const [message, cwd] of [['Ready', folder], ['Other', folder + '-other'], ['danger: approve', folder]]) {
    const res = await computer.post('/api/new-chat', { agent: agent.id, folder: cwd, message, confirm: true });
    assert.equal(res.status, 200, res.error);
  }
  let cards;
  for (let n = 0; n < 30; n++) {
    cards = (await computer.post('/api/refresh', {})).cards;
    if (cards.some((c) => c.needsApproval) && cards.every((c) => c.status !== 'working')) break;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.ok(cards.some((c) => c.needsApproval));
  const eligible = cards.filter((c) => c.promotion);
  assert.equal(eligible.length, 1);
  assert.equal(eligible[0].lastPrompt, 'Ready');
  assert.match(eligible[0].promotion, /^[a-f0-9]{64}$/);
  const get = await computer.get('/api/board');
  assert.equal(get.cards.find((c) => c.id === eligible[0].id).promotion, eligible[0].promotion);
  const unconfigured = await login(server.base, { phone: true });
  assert.ok((await unconfigured.get('/api/board')).cards.every((c) => !c.promotion));
});

test('no release on the demo, on an unconfigured board or with only a login cookie', async (t) => {
  const demo = await startDemo();
  t.after(demo.stop);
  assert.equal((await demo.request('POST', route, { body: { op: 'start', confirm: true } })).status, 403);
  const server = await boot({ setup });
  t.after(server.stop);
  const guest = browser(server.base);
  assert.equal((await guest.post(route, { op: 'status' })).status, 401);
  const computer = await login(server.base);
  guest.me.cookie = computer.me.cookie;
  assert.equal((await guest.post(route, { op: 'status' })).status, 403);
  assert.equal((await computer.post(route, { op: 'status' })).status, 403);
});

test('only a configured local board accepts the exact request fields, never a path, command or unknown card', async (t) => {
  let file;
  const server = await boot({ setup, prepareHome({ home, root, port }) {
    const dir = path.join(home, '.local/share/agenthub');
    const source = path.join(home, 'example');
    for (const folder of [source, dir]) fs.mkdirSync(folder, { recursive: true });
    file = path.join(dir, 'private-promotion.json');
    fs.writeFileSync(file, JSON.stringify({ repo: 'example/board-private', source, live: root, port }), { mode: 0o600 });
  } });
  t.after(server.stop);
  const computer = await login(server.base);
  const phone = await login(server.base, { phone: true });
  assert.equal((await phone.post(route, { op: 'status' })).status, 403);
  assert.deepEqual(await computer.post(route, { op: 'status' }), { status: 200, release: null });
  const fake = { op: 'start', id: 'codex:1', ticket: 'a'.repeat(36), confirm: true };
  for (const body of [{ op: 'status', repo: 'example/other' }, { op: 'public' }, { ...fake, command: 'no' },
    { ...fake, cwd: '../' }, { ...fake, confirm: false }, { op: 'preview', id: 'codex:1' }]) {
    assert.equal((await computer.post(route, body)).status, 400);
  }
  assert.equal((await computer.post(route, { op: 'preview', id: 'codex:1', stamp: 'f'.repeat(64) })).status, 409);
  assert.equal((await computer.post(route, { ...fake, ticket: '01234567-1234-1234-1234-123456789abc' })).status, 409);
  const foreign = await fetch(server.base + route, { method: 'POST', body: '{}', headers: {
    'Content-Type': 'application/json', Origin: 'https://example.org', Cookie: computer.me.cookie, 'X-AgentHub-Token': computer.me.token } });
  assert.equal(foreign.status, 403);
  fs.chmodSync(file, 0o644);
  assert.equal((await computer.post(route, { op: 'status' })).status, 403);
});
