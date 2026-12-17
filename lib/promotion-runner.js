// The private release has one fixed route. Only the host supplies its two checkouts and GitHub repository.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { run } from './util.js';
import { oneLine, redact } from './safe_text.js';
import { ReleaseError } from './private-promotion.js';

const oid = /^[a-f0-9]{40}$/;
const branches = ['feature', 'stage', 'main'];
const requireThat = (ok, message) => { if (!ok) throw new ReleaseError(message); };
const changed = 'The repository changed. Check the branches and preview the release again.';
const fields = 'number,state,headRefName,baseRefName,headRefOid,baseRefOid,isCrossRepository,isDraft,reviewDecision,mergeable,mergeStateStatus,statusCheckRollup';

// A pending check can be polled. A failed or unreadable check is final, even if GitHub would allow a merge.
export function checkPull(pr, { head, base, source, destination }) {
  requireThat(pr.state === 'OPEN' && pr.isCrossRepository === false && pr.isDraft === false &&
    pr.headRefName === head && pr.baseRefName === base && pr.headRefOid === source && pr.baseRefOid === destination, changed);
  requireThat(['', 'APPROVED'].includes(pr.reviewDecision), 'The pull request needs review on GitHub.');
  requireThat(Array.isArray(pr.statusCheckRollup), 'GitHub did not return the checks.');
  let pending = false;
  for (const check of pr.statusCheckRollup) {
    if (check.state === 'SUCCESS' || check.conclusion === 'SUCCESS') continue;
    if (check.state === 'PENDING' || ['IN_PROGRESS', 'QUEUED', 'PENDING', 'WAITING', 'REQUESTED'].includes(check.status)) pending = true;
    else throw new ReleaseError('A GitHub check did not pass. Review the pull request before retrying.');
  }
  if (pr.mergeable === 'UNKNOWN' || pr.mergeStateStatus === 'UNKNOWN' || pending) return false;
  requireThat(pr.mergeable === 'MERGEABLE' && pr.mergeStateStatus === 'CLEAN', 'GitHub blocked the merge. Review the pull request.');
  return true;
}

async function download(url) {
  const res = await fetch(url, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(6000) });
  if (!res.ok) throw new Error();
  return Buffer.from(await res.arrayBuffer());
}

const PATH = [path.dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(path.delimiter);
const gitEnv = { PATH, HOME: os.homedir(), GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', GH_HOST: 'github.com',
  GIT_NO_REPLACE_OBJECTS: '1', GH_NO_UPDATE_NOTIFIER: '1', LC_ALL: 'C' };

export function createRunner(config, { invoke = run, service, restart, getAsset = download }) {
  const { source, live, repo, port, phone } = config;
  const origin = `https://github.com/${repo}`;
  const git = async (cwd, ...args) => (await invoke('git', args, { cwd, env: gitEnv, timeoutMs: 60000 })).trim();
  const local = (...args) => git(source, ...args);
  async function gh(...args) {
    try { return (await invoke('gh', args, { cwd: source, env: gitEnv, timeoutMs: 45000 })).trim(); }
    catch { throw new ReleaseError('GitHub could not complete the request. Check the pull requests and GitHub CLI sign-in on the computer.'); }
  }
  const api = async (...args) => JSON.parse(await gh('api', '--hostname', 'github.com', ...args));
  const pr = (...args) => gh('pr', ...args, '--repo', repo);
  const tree = (sha) => local('rev-parse', sha + '^{tree}');
  const contains = async (base, head) => await local('merge-base', base, head) === head;

  async function checkout(cwd, branch) {
    requireThat(await git(cwd, 'rev-parse', '--show-toplevel') === cwd && await git(cwd, 'branch', '--show-current') === branch,
      `The ${branch} checkout is on the wrong branch or in the wrong folder.`);
    for (const extra of [[], ['--push']]) {
      const url = await git(cwd, 'remote', 'get-url', '--all', ...extra, 'origin');
      requireThat(url === origin || url === origin + '.git', 'The origin remote does not match the configured private repository.');
    }
    requireThat(!(await git(cwd, 'status', '--porcelain')), `The ${branch} checkout has uncommitted work. Review and commit it first.`);
    const sha = await git(cwd, 'rev-parse', 'HEAD');
    requireThat(oid.test(sha), changed);
    return sha;
  }

  async function heads() {
    const commit = await checkout(source, 'feature');
    const installed = await checkout(live, 'main');
    const common = (cwd) => git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    requireThat(await common(source) === await common(live), 'The live board needs to be a linked worktree of this repository.');
    requireThat(await service(), 'The board needs to be running as a service to restart after installation.');
    const info = await api('repos/' + repo);
    requireThat(info.full_name === repo && Number.isSafeInteger(info.id) && (!config.repoId || config.repoId === info.id) &&
      info.private === true && info.visibility === 'private',
      'GitHub did not confirm the configured private repository.');
    const lines = (await local('ls-remote', '--heads', 'origin', ...branches)).split('\n');
    const refs = {};
    for (const line of lines) {
      const m = /^([a-f0-9]{40})\s+refs\/heads\/(feature|stage|main)$/.exec(line);
      requireThat(m && !refs[m[2]], changed);
      refs[m[2]] = m[1];
    }
    requireThat(branches.every((b) => refs[b]), 'GitHub must have feature, stage and main branches.');
    return { repo, repoId: info.id, commit, installed, ...refs };
  }

  async function guard(expected) {
    const current = await heads();
    requireThat(Object.keys(current).every((key) => current[key] === expected[key]), changed);
  }

  async function fetchRef(branch, sha) {
    await local('fetch', '--no-tags', 'origin', `refs/heads/${branch}:refs/remotes/origin/${branch}`);
    requireThat(await local('rev-parse', 'refs/remotes/origin/' + branch) === sha, changed);
  }

  async function canMerge(base, head, expectedTree) {
    if (await contains(base, head)) {
      requireThat(await tree(base) === expectedTree, 'This branch has other changes. Review it before promoting.');
      return false;
    }
    requireThat(await local('merge-tree', '--write-tree', base, head) === expectedTree,
      'The merge would change the approved files. Reconcile the branches first.');
    return true;
  }

  async function inspect() {
    const plan = await heads();
    const { commit, feature, stage, main, installed } = plan;
    for (const branch of branches) {
      // A previous run may have stopped after a successful GitHub merge.
      try { await local('cat-file', '-e', plan[branch] + '^{commit}'); }
      catch { await fetchRef(branch, plan[branch]); }
    }
    requireThat(await contains(commit, feature) && await contains(main, installed), 'The feature or live branch has diverged. Reconcile it before promoting.');
    const target = await tree(commit);
    const toStage = await canMerge(stage, commit, target);
    const toMain = toStage || await canMerge(main, stage, target);
    requireThat(toMain || installed !== main, 'This commit is already installed on the private board.');
    const summary = oneLine(redact(await local('log', '-1', '--format=%s', commit))).slice(0, 160);
    const count = Number(await local('rev-list', '--count', installed + '..' + commit));
    const stats = await local('diff', '--shortstat', installed, commit);
    const changes = [`${count} ${count === 1 ? 'commit' : 'commits'}`, stats].filter(Boolean).join(' · ');
    return { ...plan, tree: target, summary, changes, toStage, toMain };
  }

  async function checks(plan, report) {
    report('test');
    const entries = (await local('ls-tree', '-r', '-z', plan.commit)).split('\0').filter(Boolean);
    requireThat(entries.every((row) => /^100(644|755) blob [a-f0-9]{40}\t/.test(row) &&
      !/(^|\/)(?:\.env[^/]*|\.data|private|logs|node_modules|setup\.local\.json)(\/|$)/i.test(row.slice(row.indexOf('\t') + 1))),
    'The commit contains a private path, symlink or submodule. Review the tracked files.');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-release-'));
    const cwd = path.join(dir, 'repo');
    const env = { PATH, HOME: dir, AGENTHUB_DATA_DIR: path.join(dir, 'data'), CI: '1' };
    try {
      await local('clone', '--quiet', '--no-local', '--single-branch', '--branch', 'feature', source, cwd);
      requireThat(await git(cwd, 'rev-parse', 'HEAD') === plan.commit, changed);
      const tests = fs.readdirSync(path.join(cwd, 'test')).filter((name) => name.endsWith('.test.js')).map((name) => 'test/' + name);
      requireThat(tests.length > 0, 'There are no tests to run.');
      try { await invoke(process.execPath, ['--test', ...tests], { cwd, env, timeoutMs: 300000 }); }
      catch { throw new ReleaseError('Tests failed or timed out. Run npm test on the computer to see the details.'); }
      requireThat(await git(cwd, 'rev-parse', 'HEAD') === plan.commit && !(await git(cwd, 'status', '--porcelain')),
        'The tests changed the checkout. Check the test results before promoting.');
      report('privacy');
      fs.mkdirSync(path.join(cwd, 'private'));
      for (const file of ['privacy-patterns.txt', 'privacy-allow.txt']) {
        const src = path.join(source, 'private', file);
        if (!fs.existsSync(src)) continue;
        fs.copyFileSync(src, path.join(cwd, 'private', file), fs.constants.COPYFILE_EXCL);
      }
      try { await invoke(process.execPath, ['scripts/privacy-check.js', '--all'], { cwd, env, timeoutMs: 60000 }); }
      catch { throw new ReleaseError('Privacy check failed. Run npm run privacy-check -- --all on the computer to review the findings.'); }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }

  async function merge(plan, head, base, report) {
    const source = plan[head], destination = plan[base];
    if (!(await canMerge(destination, source, plan.tree))) return;
    await guard(plan);
    const open = JSON.parse(await pr('list', '--state', 'open', '--head', head, '--base', base, '--json', 'number'));
    requireThat(Array.isArray(open) && open.length <= 1, 'Review the existing pull requests on GitHub.');
    let number = open[0]?.number;
    if (!open.length) {
      const url = await pr('create', '--head', head, '--base', base, '--title', `chore: promote ${head} to ${base}`,
        '--body', `Private board release of ${plan.commit}. Local tests and privacy checks passed.`);
      requireThat(url.startsWith(origin + '/pull/'), 'GitHub did not confirm the expected pull request.');
      number = Number(url.slice((origin + '/pull/').length));
    }
    requireThat(Number.isSafeInteger(number) && number > 0, 'GitHub did not return a pull request number.');
    report(base, { [base + 'Pr']: number });
    async function ready() {
      const current = JSON.parse(await pr('view', String(number), '--json', fields));
      requireThat(current.number === number, changed);
      return checkPull(current, { head, base, source, destination });
    }
    for (let attempt = 0; !(await ready()); attempt++) {
      requireThat(attempt < 60, 'GitHub checks are still pending. Check the pull request before retrying.');
      await delay(3000);
    }
    await guard(plan);
    // The remote branch and worktree checks take time. Re-read the PR after them, then pin the head in the merge request.
    requireThat(await ready(), 'GitHub checks changed. Review the pull request before retrying.');
    const result = await api('--method', 'PUT', `repos/${repo}/pulls/${number}/merge`, '-f', 'sha=' + source, '-f', 'merge_method=merge');
    requireThat(result.merged === true && oid.test(result.sha), 'GitHub did not confirm the merge. Review the pull request.');
    await fetchRef(base, result.sha);
    requireThat(await local('show', '-s', '--format=%P', result.sha) === destination + ' ' + source &&
      await tree(result.sha) === plan.tree, 'The merge differs from the approved release. Check GitHub before continuing.');
    plan[base] = result.sha;
  }

  async function execute(approved, report, checkCard) {
    const plan = { ...approved };
    await guard(plan);
    await checks(plan, report);
    await checkCard();
    await guard(plan);
    if (plan.feature !== plan.commit) {
      report('push');
      await local('push', 'origin', plan.commit + ':refs/heads/feature');
      plan.feature = plan.commit;
    }
    for (const [head, base] of [['feature', 'stage'], ['stage', 'main']]) {
      if (!(base === 'stage' ? plan.toStage : plan.toMain)) continue;
      report(base);
      await merge(plan, head, base, report);
    }
    report('install');
    await guard(plan);
    requireThat(await tree(plan.main) === plan.tree, changed);
    await git(live, 'merge', '--ff-only', '--no-edit', plan.main);
    requireThat(await checkout(live, 'main') === plan.main, changed);
    report('restart', { status: 'restarting', installed: plan.main, tree: plan.tree });
    await restart();
  }

  async function verify(receipt) {
    requireThat(await checkout(live, 'main') === receipt.installed && await tree(receipt.installed) === receipt.tree,
      'The installed revision does not match the approved release.');
    const files = ['index.html', 'app.js', 'styles.css', 'activity.js', 'theme.js', 'tactile.css', 'logo.js'];
    for (const address of [`http://127.0.0.1:${port}`, phone].filter(Boolean)) {
      const label = address === phone ? 'phone address' : 'local board';
      try {
        const hello = JSON.parse(await getAsset(address + '/api/hello'));
        requireThat(hello.demo === false && hello.needsPin === false, 'The board is in demo mode or needs setup.');
        await Promise.all(files.map(async (file) => {
          const data = await getAsset(address + (file === 'index.html' ? '/' : '/' + file));
          requireThat(data.equals(fs.readFileSync(path.join(live, 'public', file))), 'The board files do not match.');
        }));
      } catch { throw new ReleaseError(`Could not verify the ${label}. Check the service and refresh the board.`); }
    }
  }
  return { inspect, execute, verify };
}
