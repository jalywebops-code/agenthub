import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRunner, checkPull } from '../lib/promotion-runner.js';
import { run } from '../lib/util.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const repo = 'example/board-private';
const remote = 'https://github.com/' + repo + '.git';
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Example', '-c', 'user.email=test@example.com', ...args],
  { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

test('a release never merges a changed, failing, draft, forked or unreviewed pull request', () => {
  const want = { head: 'feature', base: 'stage', source: 'a'.repeat(40), destination: 'b'.repeat(40) };
  const pr = { state: 'OPEN', headRefName: 'feature', baseRefName: 'stage', headRefOid: want.source, baseRefOid: want.destination,
    isCrossRepository: false, isDraft: false, reviewDecision: '', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', statusCheckRollup: [] };
  assert.equal(checkPull(pr, want), true);
  for (const changed of [
    { reviewDecision: 'REVIEW_REQUIRED' }, { reviewDecision: 'CHANGES_REQUESTED' }, { isCrossRepository: true },
    { isDraft: true }, { state: 'CLOSED' }, { headRefOid: '0'.repeat(40) }, { baseRefOid: 'c'.repeat(40) },
    { baseRefName: 'main' }, { headRefName: 'other' }, { mergeStateStatus: 'BLOCKED' },
    { mergeable: 'CONFLICTING' }, { statusCheckRollup: null }, { statusCheckRollup: [{ conclusion: 'FAILURE' }] },
    { statusCheckRollup: [{ state: 'ERROR' }] },
  ]) assert.throws(() => checkPull({ ...pr, ...changed }, want));
  assert.equal(checkPull({ ...pr, statusCheckRollup: [{ status: 'IN_PROGRESS' }] }, want), false);
  assert.equal(checkPull({ ...pr, statusCheckRollup: [{ conclusion: 'SUCCESS' }, { state: 'SUCCESS' }] }, want), true);
});

// A real bare remote, two linked checkouts and real merge commits. The GitHub API never leaves this process.
function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'release-test-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'source');
  const bare = path.join(dir, 'remote.git');
  const live = path.join(dir, 'live');
  git(dir, 'init', '-q', '--bare', '-b', 'main', bare);
  git(dir, 'init', '-q', '-b', 'feature', source);
  const local = (...a) => git(source, ...a);
  for (const folder of ['test', 'scripts', 'public']) fs.mkdirSync(path.join(source, folder));
  fs.copyFileSync(path.join(root, 'scripts/privacy-check.js'), path.join(source, 'scripts/privacy-check.js'));
  fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ name: 'agenthub', scripts: {
    test: 'node --test test/*.test.js', 'privacy-check': 'node scripts/privacy-check.js' } }));
  fs.writeFileSync(path.join(source, 'test/one.test.js'), 'if (!process.env.AGENTHUB_DATA_DIR) process.exit(2);');
  for (const asset of ['index.html', 'app.js', 'styles.css', 'activity.js', 'theme.js', 'tactile.css', 'logo.js']) {
    fs.writeFileSync(path.join(source, 'public', asset), asset);
  }
  local('add', '.');
  local('commit', '-qm', 'base');
  local('branch', 'stage');
  local('branch', 'main');
  local('worktree', 'add', '-q', live, 'main');
  local('push', '-q', bare, 'feature', 'stage', 'main');
  local('remote', 'add', 'origin', remote);
  fs.writeFileSync(path.join(source, 'public/app.js'), 'Updated board');
  local('commit', '-qam', 'feat: better status');
  const settings = { repo, repoId: 1234, source, live, port: 4400, phone: 'https://example.ts.net:4443' };
  const refs = (r) => git(bare, 'rev-parse', r);
  const recorded = [];
  const state = { private: true, repoId: 1234, failCheck: false, restart: 0, badFile: false, reads: 0 };
  const prs = [];
  async function invoke(command, args, opts) {
    if (command === 'git') {
      // Rewrite only the transport. Validate both fetch and push URLs through real git.
      if (['ls-remote', 'push', 'fetch'].includes(args[0])) {
        assert.ok(args.includes('origin'));
        if (args[0] === 'push') {
          assert.ok(args.at(-1).endsWith(':refs/heads/feature'));
          assert.ok(!args.some((a) => a.includes('force')));
          recorded.push('push');
        }
        args = ['-c', 'url.' + bare + '.insteadOf=' + remote, ...args];
      }
      return run(command, args, opts);
    }
    if (command !== 'gh') {
      assert.ok(['npm', process.execPath].includes(command));
      assert.ok(opts.cwd.startsWith(os.tmpdir()) || opts.cwd.startsWith(fs.realpathSync(os.tmpdir())));
      assert.notEqual(opts.env.HOME, os.homedir());
      assert.ok(!opts.env.GH_TOKEN);
      return run(command, args, opts);
    }
    const value = (k) => args[args.indexOf(k) + 1];
    if (args[0] === 'api' && args.some((a) => a.endsWith('/merge'))) {
      const number = Number(args.find((a) => a.endsWith('/merge')).split('/').at(-2));
      const pr = prs[number - 1];
      const base = refs(pr.base);
      const head = refs(pr.head);
      assert.ok(args.includes('sha=' + head));
      assert.ok(args.includes('merge_method=merge'));
      const merged = git(bare, 'commit-tree', refs(pr.head + '^{tree}'), '-p', base, '-p', head, '-m', 'merge');
      git(bare, 'update-ref', 'refs/heads/' + pr.base, merged, base);
      pr.merged = true;
      recorded.push('merge-' + pr.base);
      return JSON.stringify({ merged: true, sha: merged });
    }
    if (args[0] === 'api') {
      assert.ok(args.includes('repos/' + repo));
      return JSON.stringify({ id: state.repoId, full_name: repo, private: state.private, visibility: state.private ? 'private' : 'public' });
    }
    assert.equal(value('--repo'), repo);
    if (args[1] === 'list') return JSON.stringify(prs.map((pr, i) => ({ ...pr, number: i + 1 }))
      .filter((pr) => !pr.merged && pr.head === value('--head') && pr.base === value('--base')));
    if (args[1] === 'create') {
      const base = value('--base'), head = value('--head');
      prs.push({ base, head });
      recorded.push('open-' + base);
      return 'https://github.com/' + repo + '/pull/' + prs.length;
    }
    assert.equal(args[1], 'view');
    const pr = prs[Number(args[2]) - 1];
    state.reads++;
    if (state.reads === state.failOnRead) state.failCheck = pr.base;
    return JSON.stringify({ state: 'OPEN', number: Number(args[2]), headRefName: pr.head, baseRefName: pr.base,
      headRefOid: refs(pr.head), baseRefOid: refs(pr.base), isCrossRepository: false, isDraft: false, reviewDecision: '',
      mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
      statusCheckRollup: state.failCheck === pr.base ? [{ conclusion: 'FAILURE' }] : [] });
  }
  const runner = createRunner(settings, { invoke, service: async () => 'local.agenthub', restart: async () => { state.restart++; },
    getAsset: async (url) => {
      assert.ok(['http://127.0.0.1:4400', settings.phone].includes(new URL(url).origin));
      const file = new URL(url).pathname.slice(1) || 'index.html';
      if (file === 'api/hello') return Buffer.from(JSON.stringify({ demo: false, needsPin: false }));
      return state.badFile ? Buffer.from('stale') : fs.readFileSync(path.join(live, 'public', file));
    } });
  return { source, live, local, refs, state, recorded, ...runner };
}

test('the exact tested commit goes through two PRs and a fast-forward, then both board addresses are verified', async (t) => {
  const f = fixture(t);
  const plan = await f.inspect();
  assert.equal(plan.commit, f.local('rev-parse', 'HEAD'));
  assert.match(plan.changes, /^1 commit · 1 file changed/);
  assert.deepEqual(f.recorded, []);
  let result = {};
  await f.execute(plan, (step, fields) => { result = { ...result, step, ...fields }; }, async () => {});
  assert.deepEqual(f.recorded, ['push', 'open-stage', 'merge-stage', 'open-main', 'merge-main']);
  assert.equal(f.state.restart, 1);
  assert.equal(result.status, 'restarting');
  assert.equal(result.installed, f.refs('main'));
  assert.equal(git(f.live, 'rev-parse', 'HEAD^{tree}'), plan.tree);
  await f.verify(result);
  f.state.badFile = true;
  await assert.rejects(f.verify(result), /match|verif/i);
  await assert.rejects(f.inspect(), /already|nothing/i);
});

test('a failed PR check stops before either merge or installation', async (t) => {
  const f = fixture(t);
  const plan = await f.inspect();
  f.state.failCheck = 'stage';
  await assert.rejects(f.execute(plan, () => {}, async () => {}), /check/i);
  assert.deepEqual(f.recorded, ['push', 'open-stage']);
  assert.equal(f.refs('main'), plan.main);
  assert.equal(f.state.restart, 0);
});

test('a check that turns red during the final branch check still stops the merge', async (t) => {
  const f = fixture(t);
  f.state.failOnRead = 2;
  await assert.rejects(f.execute(await f.inspect(), () => {}, async () => {}), /check/i);
  assert.deepEqual(f.recorded, ['push', 'open-stage']);
  assert.equal(f.state.restart, 0);
});

test('a new approval after stage merged reuses the open main PR and never repeats a push or merge', async (t) => {
  const f = fixture(t);
  const original = await f.inspect();
  f.state.failCheck = 'main';
  await assert.rejects(f.execute(original, () => {}, async () => {}), /check/i);
  assert.deepEqual(f.recorded, ['push', 'open-stage', 'merge-stage', 'open-main']);
  assert.equal(f.refs('main'), original.main);
  assert.equal(git(f.live, 'rev-parse', 'HEAD'), original.installed);
  assert.equal(f.state.restart, 0);
  f.state.failCheck = false;
  const retry = await f.inspect();
  assert.equal(retry.toStage, false);
  assert.equal(retry.toMain, true);
  const steps = [];
  await f.execute(retry, (step) => steps.push(step), async () => {});
  assert.ok(!steps.includes('push') && !steps.includes('stage'));
  assert.deepEqual(f.recorded, ['push', 'open-stage', 'merge-stage', 'open-main', 'merge-main']);
  assert.equal(f.state.restart, 1);
});

test('failing tests, a private pattern or a changed card stop before the first push', async (t) => {
  const f = fixture(t);
  const execute = async (check = async () => {}) => f.execute(await f.inspect(), () => {}, check);
  await assert.rejects(execute(async () => { throw Error('changed chat'); }), /changed chat/);
  fs.appendFileSync(path.join(f.source, '.git/info/exclude'), '\n/private\n');
  fs.mkdirSync(path.join(f.source, 'private'));
  fs.writeFileSync(path.join(f.source, 'private/privacy-patterns.txt'), 'Updated board');
  await assert.rejects(execute(), /privacy check failed/i);
  fs.writeFileSync(path.join(f.source, 'test/one.test.js'), 'process.exit(1);');
  f.local('commit', '-qam', 'failing test');
  await assert.rejects(execute(), /tests failed/i);
  assert.deepEqual(f.recorded, []);
  assert.equal(f.state.restart, 0);
});

test('public or mismatched remotes, changed cards, dirty work and a moved feature stop before any push', async (t) => {
  const f = fixture(t);
  f.state.private = false;
  await assert.rejects(f.inspect(), /private/i);
  f.state.private = true;
  f.state.repoId++;
  await assert.rejects(f.inspect(), /private/i);
  f.state.repoId--;
  f.local('remote', 'set-url', '--push', 'origin', 'https://github.com/example/other.git');
  await assert.rejects(f.inspect(), /origin|remote/i);
  f.local('remote', 'set-url', '--push', 'origin', remote);
  const plan = await f.inspect();
  fs.writeFileSync(path.join(f.source, 'new.txt'), 'changes');
  await assert.rejects(f.inspect(), /clean|uncommitted/i);
  f.local('add', 'new.txt'); f.local('commit', '-qm', 'another change');
  await assert.rejects(f.execute(plan, () => {}, async () => {}), /changed/i);
  assert.deepEqual(f.recorded, []);
});
