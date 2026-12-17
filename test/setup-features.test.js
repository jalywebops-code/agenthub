import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyChanges, defaultSetup, loadSetup, writeSetup } from '../lib/setup.js';
import { boot, browser } from './helpers/server.js';

test('fresh and older setups start with all optional features off and loading leaves the file alone', () => {
  assert.deepEqual(defaultSetup().features, {});
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-features-')), 'setup.json');
  assert.deepEqual(loadSetup(file).features, {});
  const older = JSON.stringify({ version: 1, usage: { rings: false } });
  fs.writeFileSync(file, older);
  const setup = loadSetup(file);
  assert.deepEqual(setup.features, {});
  assert.equal(setup.usage.rings, false);
  assert.equal(fs.readFileSync(file, 'utf8'), older);
});

test('a malformed saved feature cannot turn on or become a switch in Settings', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-features-')), 'setup.json');
  for (const features of [null, true, [true], 'off']) {
    writeSetup(file, { features });
    assert.deepEqual(loadSetup(file).features, {});
  }
  writeSetup(file, { features: { playfulLogo: 'true', exampleMode: true, other: false, wrong: 'false', nested: {}, constructor: true, ['__proto__']: true } });
  assert.deepEqual(loadSetup(file).features, { exampleMode: true, other: false });
});

test('only a local change can toggle a declared switch, without replacing the others', () => {
  const before = { ...defaultSetup(), features: { exampleMode: false, second: true } };
  const change = { features: { exampleMode: true } };
  assert.match(applyChanges(before, change).error, /only.*computer/);
  const { setup, error } = applyChanges(before, change, { local: true });
  assert.equal(error, undefined);
  assert.deepEqual(setup.features, { exampleMode: true, second: true });
  assert.equal(before.features.exampleMode, false);
  assert.deepEqual(applyChanges(setup, { usage: { rings: false } }).setup.features, setup.features);
  assert.deepEqual(applyChanges(setup, { features: { exampleMode: false } }, { local: true }).setup, before);
});

test('invalid, undeclared or inherited switches reject the entire change', () => {
  const before = { ...defaultSetup(), features: { exampleMode: false } };
  for (const features of [null, [], true, 'yes', { exampleMode: 'true' }, { exampleMode: 1 }, { exampleMode: {} },
    { exampleMode: true, unknown: true }, { constructor: true }, { ['__proto__']: true }, { toString: false }]) {
    const result = applyChanges(before, { features, usage: { rings: false } }, { local: true });
    assert.ok(result.error, JSON.stringify(features));
    assert.equal(result.setup, undefined);
  }
  assert.equal(before.usage.rings, true);
  assert.equal(before.features.exampleMode, false);
});

test('Settings shows switches on both devices but requires a local, signed-in, confirmed save', async (t) => {
  const off = { enabled: false };
  const srv = await boot({ setup: {
    features: { exampleMode: false },
    agents: { hermes: off, openclaw: off, codex: off, claude: [{ ...defaultSetup().agents.claude[0], ...off }] },
    usage: { rings: false },
  } });
  t.after(srv.stop);
  const file = path.join(srv.data, 'setup.json');
  const computer = browser(srv.base);
  const phone = browser(srv.base, { phone: true });
  const changes = { features: { exampleMode: true } };
  const save = { changes, confirm: true };
  assert.equal((await computer.get('/api/setup')).status, 401);
  assert.equal((await computer.post('/api/setup', save)).status, 401);
  await computer.post('/api/login', { pin: '12345678' });
  await phone.post('/api/login', { pin: '12345678' });
  const local = await computer.get('/api/setup');
  assert.equal(local.fromThisComputer, true);
  assert.deepEqual(local.features, { exampleMode: false });
  assert.equal((await phone.get('/api/setup')).fromThisComputer, false);
  assert.equal((await phone.post('/api/setup', { ...save, local: true })).status, 403);
  assert.equal((await computer.post('/api/setup', { changes })).status, 400);
  const token = computer.me.token;
  computer.me.token = '';
  assert.equal((await computer.post('/api/setup', save)).status, 403);
  computer.me.token = token;
  assert.deepEqual(loadSetup(file).features, { exampleMode: false });
  assert.equal((await computer.post('/api/setup', save)).status, 200);
  assert.deepEqual(loadSetup(file).features, { exampleMode: true });
  assert.deepEqual((await phone.get('/api/setup')).features, { exampleMode: true });
  assert.equal((await phone.post('/api/setup', { changes: { features: { exampleMode: false } }, confirm: true })).status, 403);
  assert.deepEqual(loadSetup(file).features, { exampleMode: true });
});

test('a former shared logo setting never overrides a device or exposes a server switch', async (t) => {
  const off = { enabled: false };
  const srv = await boot({ setup: {
    agents: { hermes: off, openclaw: off, codex: off, claude: [{ ...defaultSetup().agents.claude[0], ...off }] },
    usage: { rings: false }, features: { playfulLogo: true, other: true },
  } });
  t.after(srv.stop);
  for (const phone of [false, true]) {
    const device = browser(srv.base, { phone });
    await device.post('/api/login', { pin: '12345678' });
    assert.deepEqual((await device.get('/api/setup')).features, { other: true });
    const board = await device.get('/api/board');
    assert.equal(board.playfulLogo, undefined);
    assert.equal(board.features, undefined);
    const stale = await device.post('/api/setup', { changes: { features: { playfulLogo: false } }, confirm: true });
    assert.equal(stale.status, phone ? 403 : 400);
  }
  const file = path.join(srv.data, 'setup.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).features, { playfulLogo: true, other: true });
});
