// Private board releases are independent of the public publisher and of agent command/approval routing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { writeFileAtomicSync } from './atomic.js';

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const expiresIn = 5 * 60_000;
export class ReleaseError extends Error {}

/** The owner opts in on the host. No browser or chat can set a path, repository, URL or command. */
export function readPromotionConfig({ root, port, demo, home = os.homedir() }) {
  if (demo) return null;
  try {
    const dir = path.join(home, '.local/share/agenthub');
    const file = path.join(dir, 'private-promotion.json');
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > 4096) return null;
    const { source, live, repo, repoId, port: configuredPort, phone = '' } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (configuredPort !== port || !path.isAbsolute(source) || !path.isAbsolute(live)) return null;
    if (repoId !== undefined && (!Number.isSafeInteger(repoId) || repoId < 1)) return null;
    if (typeof repo !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(repo)) return null;
    if (typeof phone !== 'string' || (phone && (!/^https:\/\/[a-z0-9.-]+\.ts\.net(:\d+)?$/.test(phone) || new URL(phone).origin !== phone))) return null;
    const installed = fs.realpathSync(live);
    const feature = fs.realpathSync(source);
    if (installed !== fs.realpathSync(root) || feature === installed || [installed, feature].some((dir) =>
      dir === path.parse(dir).root || !fs.statSync(dir).isDirectory())) return null;
    return { repo, repoId, source: feature, live: installed, port, phone, stateFile: path.join(dir, 'private-promotion-state.json') };
  } catch { return null; }
}

// Only the actual source checkout or one of its subdirectories. Never infer a repo from chat text.
function belongs(cwd, source) {
  if (!cwd || typeof cwd !== 'string' || !path.isAbsolute(cwd)) return false;
  try {
    let dir = fs.realpathSync(cwd);
    if (dir !== source && !dir.startsWith(source + path.sep)) return false;
    while (dir !== source) {
      if (fs.existsSync(path.join(dir, '.git'))) return false;
      dir = path.dirname(dir);
    }
    return true;
  } catch { return false; }
}

export function promotionStamp(card, config) {
  if (!config || !card?.id || card.closedAt || card.automated || card.needsApproval || card.pendingPrompt ||
      card.paused || card.deferred || card.readOnly || card.handoff?.to || card.delegation?.state === 'working' ||
      !['review', 'idle', 'update', 'blocked'].includes(card.status) ||
      (card.question && card.question.kind !== 'reply') || !belongs(card.cwd, config.source)) return '';
  return digest([card.id, card.ref, card.harness, card.cwd, card.title, card.status, card.lastActivity,
    card.lastPrompt, card.lastReply, card.seen, card.question]);
}

export function publicFailure(error) {
  return error instanceof ReleaseError ? error.message : 'The private release stopped. Check the repository and the board service before trying again.';
}

export function validPromotionRequest(body) {
  const { op, id, stamp, ticket, confirm } = body;
  const keys = Object.keys(body).length;
  if (op === 'status') return keys === 1;
  if (typeof id !== 'string' || !id || id.length > 1024) return false;
  if (op === 'preview') return keys === 3 && typeof stamp === 'string' && /^[a-f0-9]{64}$/.test(stamp);
  return op === 'start' && keys === 4 && confirm === true && typeof ticket === 'string' &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(ticket);
}

function loadReceipt(config) {
  try {
    const receipt = JSON.parse(fs.readFileSync(config.stateFile, 'utf8'));
    return receipt.repo === config.repo ? receipt : null;
  } catch { return null; }
}

/** One current plan per login, consumed before the first await. Only the receipt survives a board restart. */
export function createPromotions({ config, find, inspect, execute, verify, now = Date.now }) {
  const tickets = new Map();
  let receipt = loadReceipt(config);
  let busy = ['running', 'restarting'].includes(receipt?.status);
  function save(next) {
    writeFileAtomicSync(config.stateFile, JSON.stringify(next));
    receipt = next;
  }
  function report(step, data = {}) {
    save({ ...receipt, ...data, step, updatedAt: now() });
  }
  function fail(error) {
    report(receipt.step, { status: 'failed', error: publicFailure(error) });
  }
  async function checkCard(id, stamp) {
    const card = await find(id);
    if (!stamp || card?.id !== id || promotionStamp(card, config) !== stamp) {
      throw new ReleaseError('The chat changed or is no longer eligible. Refresh and review it again.');
    }
  }
  async function preview(session, id, stamp) {
    if (busy) throw new ReleaseError('A release is already in progress.');
    await checkCard(id, stamp);
    const plan = await inspect();
    if (busy) throw new ReleaseError('A release is already in progress.');
    const ticket = randomUUID();
    const login = digest(session);
    for (const [key, entry] of tickets) if (entry.until <= now() || entry.login === login) tickets.delete(key);
    if (tickets.size >= 32) tickets.delete(tickets.keys().next().value);
    tickets.set(ticket, { login, id, stamp, until: now() + expiresIn, plan });
    const { repo, commit, feature, stage, main, installed, changes, summary, toStage, toMain } = plan;
    return { ticket, repo, commit, feature, stage, main, installed, changes, summary, toStage, toMain, phone: !!config.phone };
  }
  async function start(session, id, ticket, confirm) {
    if (confirm !== true) throw new ReleaseError('Confirmation is required.');
    if (busy) throw new ReleaseError('A release is already in progress.');
    const entry = tickets.get(ticket);
    if (!entry || entry.login !== digest(session) || entry.id !== id || entry.until <= now()) {
      throw new ReleaseError('This release preview has expired or belongs to a different login. Review it again.');
    }
    tickets.clear();
    busy = true;
    try {
      const plan = await inspect();
      if (digest(plan) !== digest(entry.plan)) throw new ReleaseError('The repository changed. Preview the new commit before approving.');
      await checkCard(id, entry.stamp);
      if (entry.until <= now()) throw new ReleaseError('The release preview expired. Review it again.');
      save({ id: randomUUID(), repo: config.repo, commit: plan.commit, status: 'running', step: 'test',
        push: plan.feature !== plan.commit, toStage: plan.toStage, toMain: plan.toMain,
        startedAt: now(), updatedAt: now(), phone: !!config.phone });
      // Do not tie a confirmed release to the lifetime of the phone's HTTP connection.
      void (async () => {
        try {
          await execute(plan, report, () => checkCard(id, entry.stamp));
        } catch (error) { fail(error); }
        finally { busy = receipt.status === 'restarting'; }
      })().catch(() => { busy = false; });
      return receipt;
    } catch (error) {
      busy = false;
      throw error;
    }
  }
  async function onStartup() {
    if (receipt?.status === 'running') {
      fail(new ReleaseError('The board stopped during the release. Review the current branches before retrying.'));
      busy = false;
    } else if (receipt?.status === 'restarting') {
      busy = true;
      try {
        report('verify');
        await verify(receipt);
        report('verified', { status: 'succeeded' });
      } catch (error) { fail(error); }
      finally { busy = false; }
    }
  }
  return { preview, start, status: () => receipt, onStartup };
}
