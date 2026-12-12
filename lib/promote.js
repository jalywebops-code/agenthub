// Promotion from the private repo to the public one: `npm run promote`. Never automatic, never a force-push, and it only
// pushes when you pass --push, type the public repo's name yourself, and every check has passed.
//
// What it does, in order, without touching either of your working folders:
//   1. looks at the private repo (branch, uncommitted changes, the commit it would publish);
//   2. checks the public clone really is the PUBLIC repo (its address is not the private one; GitHub says it is public);
//   3. builds the release in a scratch copy of the public repo's latest main: exactly the files of the private HEAD;
//   4. runs the privacy check on that copy (with your own patterns from private/) and the test suite on it;
//   5. shows what would change, and stops (a dry run) unless --push.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** `--public <dir> --private <dir> --message <text> --push --skip-tests --allow-branch` into options (or { error }). */
export function parseArgs(argv, defaults) {
  const o = { publicDir: defaults.publicDir, privateDir: defaults.privateDir, message: '', push: false, skipTests: false, allowBranch: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--push') o.push = true;
    else if (a === '--skip-tests') o.skipTests = true;
    else if (a === '--allow-branch') o.allowBranch = true;
    else if (a === '--public' || a === '--private' || a === '--message') {
      const v = argv[++i];
      if (!v || v.startsWith('--')) return { error: `${a} needs a value.` };
      if (a === '--public') o.publicDir = path.resolve(v); else if (a === '--private') o.privateDir = path.resolve(v); else o.message = v;
    } else return { error: `Unknown option ${a}. Options: --public <dir>, --private <dir>, --message <text>, --push, --skip-tests, --allow-branch.` };
  }
  return o;
}

/** "owner/repo" from a GitHub address (https or ssh), or ''. */
export function repoOf(url) {
  const m = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(String(url).trim());
  return m ? `${m[1]}/${m[2]}` : '';
}

/** Why this address can't be the place to publish (a message), or ''. `visibility` is GitHub's word for it, or '' if unknown. */
export function publicRemoteProblem(url, visibility) {
  const repo = repoOf(url);
  if (!repo) return `The public clone's origin (${url || 'none'}) is not a GitHub address I recognise.`;
  if (/private/i.test(repo.split('/')[1])) return `${repo} looks like the private repo. The public clone's origin must be the public one.`;
  if (visibility && visibility !== 'PUBLIC') return `GitHub says ${repo} is ${visibility.toLowerCase()}, not public.`;
  return '';
}

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const tryGit = (cwd, ...args) => { try { return git(cwd, ...args); } catch { return ''; } };

function ghVisibility(repo) {
  try { return execFileSync('gh', ['repo', 'view', repo, '--json', 'visibility', '-q', '.visibility'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000 }).trim(); } catch { return ''; }
}

/** Run a command, returning { ok, output } (never throws). */
function sh(cwd, cmd, args) {
  try { return { ok: true, output: execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }) }; } catch (e) { return { ok: false, output: `${e.stdout || ''}${e.stderr || ''}` }; }
}

/** Everything but .git from `dir`, removed. */
function emptyTree(dir) {
  for (const name of fs.readdirSync(dir)) if (name !== '.git') fs.rmSync(path.join(dir, name), { recursive: true, force: true });
}

/**
 * The whole promotion. `io`: { log(text), confirm(question) -> Promise<boolean>, visibility(repo) -> string } (injectable for tests).
 * Returns { ok, blockers, changes, pushed }.
 */
export async function promote(opts, io = {}) {
  const log = io.log || (() => {});
  const visibility = io.visibility || ghVisibility;
  const blockers = [];
  const warnings = [];
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-promote-'));
  try {
    // 1. the private repo
    const root = opts.privateDir;
    const branch = tryGit(root, 'rev-parse', '--abbrev-ref', 'HEAD');
    const head = tryGit(root, 'rev-parse', '--short', 'HEAD');
    const dirty = tryGit(root, 'status', '--porcelain').split('\n').filter(Boolean);
    log(`Private repo: ${root}\n  branch ${branch || '?'}, commit ${head || '?'}, ${dirty.length ? `${dirty.length} uncommitted change(s)` : 'clean'}`);
    if (!head) blockers.push('The private folder is not a git repository with a commit.');
    if (dirty.length) blockers.push(`The private repo has ${dirty.length} uncommitted change(s). Only committed work is published: commit (or set aside) first.`);
    if (branch && branch !== 'main') (opts.allowBranch ? warnings : blockers).push(`The private repo is on "${branch}", and public releases come from main (promote feature → stage → main first). Use --allow-branch only if you mean it.`);

    // 2. the public clone
    const pub = opts.publicDir;
    log(`Public clone: ${pub}`);
    if (!fs.existsSync(path.join(pub, '.git'))) {
      blockers.push(`There is no public clone at ${pub}. Make one: git clone https://github.com/<owner>/agenthub.git ${pub}`);
      return finish();
    }
    const remote = tryGit(pub, 'config', '--get', 'remote.origin.url'); // as written, not rewritten by any url.insteadOf
    const vis = repoOf(remote) ? visibility(repoOf(remote)) : '';
    const remoteProblem = publicRemoteProblem(remote, vis);
    if (remoteProblem) { blockers.push(remoteProblem); return finish(); }
    if (!vis) warnings.push(`Could not ask GitHub whether ${repoOf(remote)} is public (is gh signed in?). Check it yourself.`);
    log(`  publishes to ${repoOf(remote)}${vis ? ` (${vis.toLowerCase()})` : ''}`);
    const fetched = sh(pub, 'git', ['fetch', 'origin', 'main']);
    if (!fetched.ok) { blockers.push(`Could not read the public repo's main: ${fetched.output.trim().split('\n').pop()}`); return finish(); }

    // 3. the release, built in a scratch copy of the public repo's latest main
    const work = path.join(scratch, 'release');
    fs.mkdirSync(work);
    git(work, 'init', '-q');
    git(work, 'fetch', '-q', pub, 'refs/remotes/origin/main:refs/heads/release');
    git(work, 'checkout', '-q', 'release');
    git(work, 'remote', 'add', 'origin', remote);
    emptyTree(work);
    const tarball = path.join(scratch, 'head.tar');
    git(root, 'archive', '--format=tar', '-o', tarball, 'HEAD');
    const untar = sh(work, 'tar', ['-xf', tarball]);
    if (!untar.ok) { blockers.push(`Could not unpack the private HEAD: ${untar.output.trim()}`); return finish(); }
    git(work, 'add', '-A');
    const changes = git(work, 'diff', '--cached', '--name-status').split('\n').filter(Boolean);
    const count = (s) => changes.filter((l) => l.startsWith(s)).length;
    log(`\nWhat would change in the public repo: ${changes.length} file(s): ${count('A')} added, ${count('M')} changed, ${count('D')} removed`);
    log(git(work, 'diff', '--cached', '--stat').split('\n').slice(-12).join('\n'));
    if (!changes.length) blockers.push('Nothing to publish: the public repo already matches the private HEAD.');

    // 4. checks on exactly what would be published
    for (const f of ['privacy-patterns.txt', 'privacy-allow.txt']) { // your own patterns, never committed
      const from = path.join(root, 'private', f);
      if (fs.existsSync(from)) { fs.mkdirSync(path.join(work, 'private'), { recursive: true }); fs.copyFileSync(from, path.join(work, 'private', f)); }
    }
    const privacy = sh(work, process.execPath, ['scripts/privacy-check.js']);
    log(`\nPrivacy check on the release: ${privacy.ok ? 'clean' : 'FOUND SOMETHING'}`);
    if (!privacy.ok) { log(privacy.output.trim().split('\n').slice(0, 20).join('\n')); blockers.push('The privacy check found something that must not be public (see above).'); }
    if (opts.skipTests) warnings.push('Tests were skipped (--skip-tests).');
    else {
      const tests = sh(work, 'npm', ['test', '--silent']);
      const summary = tests.output.split('\n').filter((l) => /^# (tests|pass|fail)/.test(l)).join(', ');
      log(`Tests on the release: ${tests.ok ? 'passed' : 'FAILED'}${summary ? ` (${summary.replace(/# /g, '')})` : ''}`);
      if (!tests.ok) blockers.push('The tests fail on the release copy.');
    }

    // 5. report, and publish only when asked
    for (const w of warnings) log(`Note: ${w}`);
    if (blockers.length) log(`\nNot ready:\n${blockers.map((b) => `  - ${b}`).join('\n')}`);
    if (!opts.push) {
      log(blockers.length ? '\nDry run only.' : `\nReady. Dry run only: nothing was pushed. To publish: npm run promote -- --message "<release note>" --push`);
      return finish(changes, false);
    }
    if (blockers.length) return finish(changes, false);
    if (!opts.message.trim()) { blockers.push('--message "<release note>" is needed to publish.'); log('\n  - --message "<release note>" is needed to publish.'); return finish(changes, false); }
    const repo = repoOf(remote);
    if (!(await (io.confirm || (async () => false))(`This pushes ${changes.length} file change(s) to ${repo} (the public repo) as one commit on main. Type the repo name to confirm: `, repo))) {
      log('\nNot confirmed. Nothing was pushed.');
      return finish(changes, false);
    }
    const name = tryGit(pub, 'config', 'user.name') || tryGit(root, 'config', 'user.name');
    const email = tryGit(pub, 'config', 'user.email') || tryGit(root, 'config', 'user.email');
    if (!name || !email) { blockers.push('Set git user.name and user.email first.'); return finish(changes, false); }
    git(work, '-c', `user.name=${name}`, '-c', `user.email=${email}`, 'commit', '-q', '-m', opts.message.trim());
    git(work, 'push', 'origin', 'HEAD:main'); // never forced: if main moved, this fails and nothing is lost
    log(`\nPublished to ${repo}: ${git(work, 'rev-parse', '--short', 'HEAD')}. In your public clone, run: git pull`);
    return finish(changes, true);

    function finish(changes = [], pushed = false) { return { ok: !blockers.length, blockers, warnings, changes, pushed }; }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
