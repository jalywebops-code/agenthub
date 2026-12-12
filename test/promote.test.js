// Promotion to the public repo: argument parsing, the "is this really the public repo" guard, and a full dry run and
// publish against throwaway local repos (a fake GitHub address is mapped to a local bare repo with url.insteadOf).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseArgs, repoOf, publicRemoteProblem, promote } from '../lib/promote.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

test('options are read strictly', () => {
  const d = { privateDir: '/p', publicDir: '/q' };
  assert.deepEqual(parseArgs([], d), { publicDir: '/q', privateDir: '/p', message: '', push: false, skipTests: false, allowBranch: false });
  const o = parseArgs(['--push', '--message', 'Release 1', '--public', '/x', '--skip-tests', '--allow-branch'], d);
  assert.equal(o.push, true); assert.equal(o.message, 'Release 1'); assert.equal(o.publicDir, '/x'); assert.equal(o.skipTests, true); assert.equal(o.allowBranch, true);
  assert.match(parseArgs(['--bogus'], d).error, /Unknown option/);
  assert.match(parseArgs(['--message'], d).error, /needs a value/);
  assert.match(parseArgs(['--message', '--push'], d).error, /needs a value/);
});

test('the public repo is recognised, and the private one is refused', () => {
  assert.equal(repoOf('https://github.com/example/agenthub.git'), 'example/agenthub');
  assert.equal(repoOf(['git', 'github.com:example/agenthub.git'].join('@')), 'example/agenthub');
  assert.equal(repoOf('/some/local/path'), '');
  assert.equal(publicRemoteProblem('https://github.com/example/agenthub.git', 'PUBLIC'), '');
  assert.match(publicRemoteProblem('https://github.com/example/agenthub-private.git', 'PUBLIC'), /private repo/);
  assert.match(publicRemoteProblem('https://github.com/example/agenthub.git', 'PRIVATE'), /private, not public/);
  assert.match(publicRemoteProblem('/some/local/path', ''), /not a GitHub address/);
  assert.equal(publicRemoteProblem('https://github.com/example/agenthub.git', ''), '', 'unknown visibility is a warning, not a block');
});

function fixture(t, { leak = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-promote-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bare = path.join(dir, 'public.git');
  const pub = path.join(dir, 'public');
  const priv = path.join(dir, 'private');
  const gitconfig = path.join(dir, 'gitconfig');
  fs.writeFileSync(gitconfig, `[url "${bare}"]\n\tinsteadOf = https://github.com/example/agenthub.git\n[user]\n\tname = Test\n\temail = test@example.com\n`);
  const env = { GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1' };
  const keep = {};
  for (const k of Object.keys(env)) { keep[k] = process.env[k]; process.env[k] = env[k]; }
  t.after(() => { for (const k of Object.keys(env)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } });

  git(dir, 'init', '-q', '--bare', '-b', 'main', bare);
  git(dir, 'clone', '-q', 'https://github.com/example/agenthub.git', pub);
  git(pub, 'checkout', '-q', '-B', 'main');
  fs.writeFileSync(path.join(pub, 'README.md'), 'old public readme\n');
  fs.writeFileSync(path.join(pub, 'stale.txt'), 'removed in private\n');
  git(pub, 'add', '-A'); git(pub, 'commit', '-q', '-m', 'first release'); git(pub, 'push', '-q', 'origin', 'main');

  fs.mkdirSync(path.join(priv, 'scripts'), { recursive: true });
  git(priv, 'init', '-q', '-b', 'main');
  fs.copyFileSync(path.join(ROOT, 'scripts', 'privacy-check.js'), path.join(priv, 'scripts', 'privacy-check.js'));
  fs.writeFileSync(path.join(priv, 'package.json'), '{"name":"x","scripts":{"test":"node -e 0"}}\n');
  fs.writeFileSync(path.join(priv, 'README.md'), leak ? `contact me at ${['someone', 'gmail.com'].join('@')}\n` : 'new readme\n');
  fs.writeFileSync(path.join(priv, '.gitignore'), '/private\n');
  fs.mkdirSync(path.join(priv, 'private'));
  fs.writeFileSync(path.join(priv, 'private', 'secret-plan.md'), 'never public\n');
  git(priv, 'add', '-A'); git(priv, 'commit', '-q', '-m', 'work');
  return { dir, pub, priv, bare };
}

const quiet = (extra = {}) => { const lines = []; return { lines, io: { log: (l) => lines.push(l), visibility: () => 'PUBLIC', ...extra } }; };

test('a dry run shows the changes and pushes nothing; private files never travel', async (t) => {
  const f = fixture(t);
  const { io, lines } = quiet();
  const before = git(f.bare, 'rev-parse', 'main');
  const r = await promote({ privateDir: f.priv, publicDir: f.pub, message: '', push: false, skipTests: true, allowBranch: false }, io);
  assert.equal(r.ok, true, JSON.stringify(r.blockers));
  assert.equal(r.pushed, false);
  assert.equal(git(f.bare, 'rev-parse', 'main'), before, 'nothing was pushed');
  assert.ok(r.changes.some((c) => /^D\s+stale\.txt$/.test(c)), 'the removed file shows as removed');
  assert.ok(r.changes.some((c) => /^M\s+README\.md$/.test(c)));
  assert.equal(r.changes.some((c) => c.includes('secret-plan')), false, 'the ignored private folder is not published');
  assert.match(lines.join('\n'), /Dry run only/);
  assert.equal(git(f.pub, 'status', '--porcelain'), '', 'your public clone was not touched');
});

test('it stops on uncommitted work, a wrong branch, a private-looking remote, and a privacy finding', async (t) => {
  const f = fixture(t);
  const opts = { privateDir: f.priv, publicDir: f.pub, message: '', push: false, skipTests: true, allowBranch: false };
  fs.writeFileSync(path.join(f.priv, 'new.txt'), 'x');
  assert.match((await promote(opts, quiet().io)).blockers.join(), /uncommitted/);
  fs.rmSync(path.join(f.priv, 'new.txt'));
  git(f.priv, 'checkout', '-q', '-b', 'feature');
  assert.match((await promote(opts, quiet().io)).blockers.join(), /public releases come from main/);
  assert.equal((await promote({ ...opts, allowBranch: true }, quiet().io)).ok, true);
  git(f.pub, 'remote', 'set-url', 'origin', 'https://github.com/example/agenthub-private.git');
  assert.match((await promote({ ...opts, allowBranch: true }, quiet().io)).blockers.join(), /private repo/);
  const bad = fixture(t, { leak: true });
  const r = await promote({ privateDir: bad.priv, publicDir: bad.pub, message: '', push: false, skipTests: true, allowBranch: false }, quiet().io);
  assert.equal(r.ok, false);
  assert.match(r.blockers.join(), /privacy check/);
});

test('publishing needs --push, a message and the typed repo name; then it is one normal commit on main', async (t) => {
  const f = fixture(t);
  const base = { privateDir: f.priv, publicDir: f.pub, message: 'Release 2', push: true, skipTests: true, allowBranch: false };
  const before = git(f.bare, 'rev-parse', 'main');
  assert.match((await promote({ ...base, message: '' }, quiet({ confirm: async () => true }).io)).blockers.join(), /--message/);
  const declined = await promote(base, quiet({ confirm: async () => false }).io);
  assert.equal(declined.pushed, false);
  assert.equal(git(f.bare, 'rev-parse', 'main'), before, 'declined: nothing pushed');
  let asked = '';
  const done = await promote(base, quiet({ confirm: async (q, expected) => { asked = expected; return true; } }).io);
  assert.equal(asked, 'example/agenthub');
  assert.equal(done.pushed, true);
  assert.equal(git(f.bare, 'log', '-1', '--format=%s', 'main'), 'Release 2');
  assert.equal(git(f.bare, 'rev-list', '--count', 'main'), '2', 'added on top of the existing history, not rewritten');
  assert.equal(git(f.bare, 'show', 'main:README.md'), 'new readme');
  assert.equal(git(f.bare, 'ls-tree', '-r', '--name-only', 'main').includes('secret-plan'), false);
  const again = await promote(base, quiet({ confirm: async () => true }).io);
  assert.match(again.blockers.join(), /Nothing to publish/);
});
