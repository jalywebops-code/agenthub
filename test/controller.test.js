import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readControllers } from '../lib/controller.js';
import { _setTmux, listPanes } from '../lib/tmux.js';

const proc = (comm, ppid, args = '') => ({ comm, ppid, args });
const index = (procs, files = {}, commandOf = async () => '') => readControllers({
  processes: async () => new Map(Object.entries(procs).map(([pid, row]) => [Number(pid), row])),
  filesOf: async (pid) => files[pid] || [],
  readCommand: commandOf,
});
const log = '/test/.codex/sessions/2026/01/01/rollout-example.jsonl';
const transcript = '/test/.claude/projects/example/session.jsonl';

test('OpenCode and the DeepSeek Harness launcher can own helpers, but an unrelated dsh cannot', async () => {
  const lookup = await index({
    2: proc('/tools/opencode', 1), 3: proc('codex', 2),
    4: proc('node', 1, 'node /tools/@deepseek-ai/dsh/lib/bin.js --profile acp'), 5: proc('claude', 4),
    6: proc('dsh', 1), 7: proc('codex', 6),
    8: proc('node', 1, 'node /bin/wrapper.js --command dsh --profile acp'), 9: proc('claude', 8),
    10: proc('node', 1, 'node /tools/bin/dsh --profile acp'), 11: proc('codex', 10),
  });
  assert.deepEqual(lookup('codex', 3), { agent: 'opencode', kind: 'parent' });
  assert.deepEqual(lookup('claude', 5), { agent: 'deepseek', kind: 'parent' });
  assert.equal(lookup('codex', 7), undefined);
  assert.equal(lookup('claude', 9), undefined);
  assert.deepEqual(lookup('codex', 11), { agent: 'deepseek', kind: 'parent' });
});

test('a Hermes worker can launch through a shell, with no raw arguments or process ids on the card', async () => {
  const lookup = await index({
    10: proc('python3.12', 1, '/bin/python3.12 -P -m hermes_cli.kanban_worker_client'),
    11: proc('/bin/sh', 10), 12: proc('/tools/claude', 11), 13: proc('/bin/codex', 10),
  }, { 12: [transcript], 13: [log, '/test/other.txt'] });
  const worker = { agent: 'hermes', kind: 'kanban' };
  assert.deepEqual(lookup('claude', 12), worker);
  assert.deepEqual(lookup('claude', null, transcript), worker);
  assert.deepEqual(lookup('codex', null, log), worker);
  assert.equal(lookup('claude', 13), undefined);
  assert.equal(lookup('claude', 44, transcript), undefined);
});

test('parent tools count, shell arguments, folder names and an unrelated tmux ancestor do not', async () => {
  const lookup = await index({
    2: proc('/apps/Hermes.app/Contents/MacOS/Hermes', 1),
    3: proc('tmux', 2), 4: proc('claude', 3),
    5: proc('python', 1, 'python /tmp/script.py --note hermes'), 6: proc('codex', 5),
    7: proc('sh', 1, 'sh -c "hermes codex"'), 8: proc('claude', 7),
    9: proc('codex', 2), 10: proc('claude', 9),
    11: proc('/tmp/hermes/repo/runner', 1), 12: proc('codex', 11),
    13: proc('openclaw', 1), 14: proc('codex', 13),
  });
  for (const pid of [4, 6, 8, 12]) assert.equal(lookup(pid === 6 || pid === 12 ? 'codex' : 'claude', pid), undefined);
  assert.deepEqual(lookup('codex', 9), { agent: 'hermes', kind: 'parent' });
  assert.deepEqual(lookup('claude', 10), { agent: 'codex', kind: 'parent' });
  assert.deepEqual(lookup('codex', 14), { agent: 'openclaw', kind: 'parent' });
});

test('the interpreter check looks only at the program being run and fails closed', async () => {
  let reads = 0;
  const launch = await index({ 40: proc('/usr/bin/Python', 1), 41: proc('codex', 40), 42: proc('claude', 40) }, {}, async () => {
    reads++;
    return '/usr/bin/Python /local/bin/hermes gateway run';
  });
  assert.deepEqual(launch('codex', 41), { agent: 'hermes', kind: 'parent' });
  assert.equal(reads, 1);
  const noAccess = await index({ 2: proc('python', 1), 3: proc('claude', 2) }, {}, async () => { throw Error('gone'); });
  assert.equal(noAccess('claude', 3), undefined);
});

test('no log match on more than one open log or more than one process sharing a log', async () => {
  const procs = { 2: proc('hermes', 1), 3: proc('codex', 2), 4: proc('codex', 2) };
  const multi = await index(procs, { 3: [log, log.replace('example', 'other')] });
  assert.equal(multi('codex', null, log), undefined);
  const shared = await index(procs, { 3: [log], 4: [log] });
  assert.equal(shared('codex', null, log), undefined);
  const mixed = await index({ ...procs, 4: proc('codex', 1) }, { 3: [log], 4: [log] });
  assert.equal(mixed('codex', null, log), undefined);
  const plain = await index({ 2: proc('Terminal', 1), 3: proc('codex', 2) }, { 3: [log] });
  assert.equal(plain('codex', null, log), undefined);
});

test('tmux reports detached sessions separately and preserves the pane folder', async (t) => {
  _setTmux(async () => '%1|#|42|#|test:1.0|#|0|#|/a b\n%2|#|43|#|other:1.0|#|1|#|/repo');
  t.after(() => _setTmux(null));
  const panes = await listPanes();
  assert.deepEqual(panes.map((p) => [p.detached, p.cwd]), [[true, '/a b'], [false, '/repo']]);
});
