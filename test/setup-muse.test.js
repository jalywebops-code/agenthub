import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { applyChanges, defaultSetup, diskChecks } from '../lib/setup.js';
import { boot, browser } from './helpers/server.js';

test('Muse Code can be located and checked while off, without connecting or running a chat', async (t) => {
  const off = { enabled: false };
  const command = '~/tools/muse';
  const setup = defaultSetup();
  setup.agents = { ...setup.agents, hermes: off, openclaw: off, codex: off, claude: [{ ...setup.agents.claude[0], ...off }], muse: { command, ...off } };
  const srv = await boot({ setup });
  t.after(srv.stop);
  const home = path.dirname(srv.data);
  const file = path.join(home, 'tools/muse');
  const before = fs.readFileSync(path.join(srv.data, 'setup.json'), 'utf8');
  const computer = browser(srv.base);
  const phone = browser(srv.base, { phone: true });
  const probe = { type: 'muse', command };
  const getMuse = async (client) => (await client.get('/api/setup')).agents.find((a) => a.key === 'muse');
  assert.equal((await computer.post('/api/agent-test', probe)).status, 401);
  for (const client of [computer, phone]) await client.post('/api/login', { pin: '12345678' });
  assert.equal((await getMuse(computer)).commandFound, false);
  assert.equal((await computer.post('/api/agent-test', probe)).ok, false);
  assert.equal((await phone.post('/api/agent-test', probe)).status, 403);

  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, '#!/bin/sh\n[ "$1" = "--version" ] && [ "$#" = 1 ] || exit 1\necho "Muse Code test version"\n', { mode: 0o700 });
  const installed = await getMuse(computer);
  assert.equal(installed.enabled, false);
  assert.equal(installed.commandFound, true);
  assert.equal(installed.installUrl, 'https://dev.meta.ai/docs/muse-code');
  assert.equal((await getMuse(phone)).commandFound, true);
  const result = await computer.post('/api/agent-test', probe);
  assert.equal(result.ok, true, result.message);
  assert.match(result.message, /Muse Code test version/);
  assert.equal(fs.readFileSync(path.join(srv.data, 'setup.json'), 'utf8'), before);

  const changes = { agents: { muse: { enabled: true, command } } };
  const checks = diskChecks(home);
  assert.deepEqual(applyChanges(setup, changes, { local: true, checks }).setup.agents.muse, changes.agents.muse);
  assert.match(applyChanges(setup, changes, { local: false, checks }).error, /computer/);
});
