// Only synthetic projects, sessions and servers. None of these tests use the owner's GitHub account.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPromotions, readPromotionConfig, promotionStamp } from '../lib/private-promotion.js';

const homes = [];
afterEach(() => { for (const dir of homes.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'board-release-'));
  homes.push(home);
  const dir = path.join(home, '.local/share/agenthub');
  const source = path.join(home, 'example');
  const live = source + '-live';
  for (const p of [dir, source, live]) fs.mkdirSync(p, { recursive: true });
  const file = path.join(dir, 'private-promotion.json');
  const settings = { repo: 'example/board-private', source, live, port: 4400, phone: 'https://example.ts.net:4443' };
  const options = { home, root: live, port: 4400 };
  const save = (s = settings) => fs.writeFileSync(file, JSON.stringify(s), { mode: 0o600 });
  const card = { id: 'codex:1', cwd: source, harness: 'codex', ref: '1', title: 'Check release', status: 'review',
    lastReply: 'The work is ready.', lastActivity: 20 };
  return { home, dir, source, live, file, settings, options, save, card };
}

test('private promotion is opt-in and bound to this installation, port and private local configuration', () => {
  const { options, file, save, settings, source } = fixture();
  assert.equal(readPromotionConfig(options), null);
  save();
  const approved = readPromotionConfig(options);
  assert.equal(approved.repo, settings.repo);
  assert.equal(approved.source, fs.realpathSync(source));
  for (const opts of [{ demo: true }, { root: source }, { port: 4444 }]) {
    assert.equal(readPromotionConfig({ ...options, ...opts }), null);
  }
  for (const change of [{ repo: 'other/../project' }, { repo: 'https://example.com/other' }, { repoId: -1 }, { source: settings.live },
    { phone: 'https://example.org' }, { phone: 'https://example.ts.net/path' }, { phone: 'http://example.ts.net' }]) {
    save({ ...settings, ...change });
    assert.equal(readPromotionConfig(options), null);
  }
  save();
  fs.chmodSync(file, 0o644);
  assert.equal(readPromotionConfig(options), null);
});

test('only the configured project can release, never an agent permission prompt or an unrelated folder', () => {
  const { options, save, source, card } = fixture();
  save();
  const config = readPromotionConfig(options);
  const stamp = (c) => promotionStamp(c, config);
  assert.match(stamp(card), /^[a-f0-9]{64}$/);
  assert.notEqual(stamp(card), stamp({ ...card, lastReply: 'Changed' }));
  const sub = path.join(source, 'sub');
  fs.mkdirSync(sub);
  assert.ok(stamp({ ...card, cwd: sub }));
  fs.mkdirSync(path.join(sub, '.git'));
  for (const change of [{ cwd: sub }, { cwd: source + '-live' }, { cwd: '' }, { closedAt: 1 }, { automated: true },
    { status: 'working' }, { status: 'done' }, { needsApproval: true }, { pendingPrompt: 'Yes?' }, { question: { kind: 'menu' } }]) {
    assert.equal(stamp({ ...card, ...change }), '');
  }
  assert.equal(promotionStamp(card, null), '');
});

const sha = (ch) => ch.repeat(40);
function controller() {
  const f = fixture();
  f.save();
  const config = readPromotionConfig(f.options);
  const plan = { repo: config.repo, commit: sha('a'), tree: sha('b'), stage: sha('c'), main: sha('d'), feature: sha('e'), installed: sha('d') };
  let runs = 0;
  let now = 1700000000000;
  let finish;
  const hold = new Promise((resolve) => { finish = resolve; });
  const service = createPromotions({ config, now: () => now, find: async () => f.card,
    inspect: async () => ({ ...plan }), execute: async (_plan, report) => {
      runs++;
      report('test');
      await hold;
      throw Error('secret raw output');
    } });
  const prepare = () => service.preview('session', f.card.id, promotionStamp(f.card, config));
  const start = (ticket, session = 'session', confirm = true) => service.start(session, f.card.id, ticket, confirm);
  return { ...f, config, service, prepare, start, plan, runs: () => runs, advance: () => { now += 600000; }, finish };
}

test('a preview cannot grant another login approval, bypass confirmation or survive changed cards or revisions', async () => {
  const f = controller();
  assert.equal(f.runs(), 0);
  await assert.rejects(f.service.preview('session', f.card.id, ''), /changed/i);
  let p = await f.prepare();
  assert.equal(p.commit, f.plan.commit);
  assert.ok(!JSON.stringify(p).includes(f.source));
  await assert.rejects(f.start(p.ticket, 'another'), /preview|login/i);
  await assert.rejects(f.start(p.ticket, 'session', false), /confirm/i);
  p = await f.prepare();
  f.advance();
  await assert.rejects(f.start(p.ticket), /expir|preview/i);
  p = await f.prepare();
  f.card.lastActivity++;
  await assert.rejects(f.start(p.ticket), /changed/i);
  p = await f.prepare();
  f.plan.main = sha('f');
  await assert.rejects(f.start(p.ticket), /changed/i);
  assert.equal(f.runs(), 0);
});

test('one approval starts one run, survives closing the sheet and never exposes raw runner errors', async () => {
  const f = controller();
  const p = await f.prepare();
  const outcomes = await Promise.allSettled([f.start(p.ticket), f.start(p.ticket)]);
  assert.equal(outcomes.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(f.runs(), 1);
  assert.equal(f.service.status().step, 'test');
  await assert.rejects(f.prepare(), /progress|running/i);
  f.finish();
  await new Promise((resolve) => setImmediate(resolve));
  const receipt = f.service.status();
  assert.equal(receipt.status, 'failed');
  assert.ok(!JSON.stringify(receipt).includes('secret'));
  await assert.rejects(f.start(p.ticket), /preview|expired/i);
  assert.equal(f.runs(), 1);
});

test('after a restart only verification can resume, never a merge or an install', async () => {
  const f = controller();
  let verifies = 0;
  const restart = async (status, broken = false) => {
    fs.writeFileSync(f.config.stateFile, JSON.stringify({ status, step: 'restart', repo: f.config.repo, installed: sha('c') }), { mode: 0o600 });
    const service = createPromotions({ config: f.config, verify: async (receipt) => {
      verifies++;
      assert.equal(receipt.installed, sha('c'));
      if (broken) throw Error('private output');
    } });
    await service.onStartup();
    await service.onStartup();
    return service.status();
  };
  assert.equal((await restart('running')).status, 'failed');
  assert.equal(verifies, 0);
  assert.equal((await restart('restarting')).status, 'succeeded');
  assert.equal(verifies, 1);
  const failure = await restart('restarting', true);
  assert.equal(failure.status, 'failed');
  assert.doesNotMatch(failure.error, /private output/);
  assert.equal(verifies, 2);
});
