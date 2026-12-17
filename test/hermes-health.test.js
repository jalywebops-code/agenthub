// Stand-ins for the dashboard and the local bridge. No real chat, launcher or gateway is used.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../lib/config.js';
import { collect } from '../lib/lanes/hermes.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-hermes-'));
const python = path.join(root, 'fake-python3');
fs.writeFileSync(python, '#!/bin/sh\ncat "$2"\n', { mode: 0o700 });
config.hermes.launcher = path.join(root, 'launcher');
config.hermes.bridge = path.join(root, 'bridge-response');
fs.writeFileSync(config.hermes.launcher, `exec ${python} -I\n`);
const ready = { gateway_running: true, gateway_state: 'running', gateway_heartbeat_stale_s: null };
const live = { ok: true, sessions: [] };

async function read(t, status, answer = live) {
  fs.writeFileSync(config.hermes.bridge, JSON.stringify(answer));
  t.mock.method(globalThis, 'fetch', async (url) => {
    const { pathname } = new URL(url);
    if (pathname === '/') return new Response('window.__HERMES_SESSION_TOKEN__ = "test"');
    if (pathname === '/api/status') return status ? Response.json(status) : new Response('', { status: 404 });
    if (pathname === '/api/sessions') return Response.json({ total: 1, sessions: [{ id: 'sample', source: 'local', last_active: Date.now() / 1000 }] });
    if (pathname === '/api/sessions/sample/messages') return Response.json({ messages: [{ role: 'assistant', content: 'Saved history.' }] });
    throw new Error('Unexpected request');
  });
  return collect();
}

test('Hermes is ready with a running gateway and a valid empty live session list', async (t) => {
  const lane = await read(t, ready);
  assert.equal(lane.health, 'ok');
  assert.equal(lane.connected, true);
  assert.equal(lane.cards[0].canReply, true);
  assert.match(lane.why, /gateway/i);
});

for (const [name, status, answer] of [
  ['gateway unavailable', ready, { ok: false, error: 'gateway unavailable' }],
  ['no session list', ready, { ok: true }],
  ['invalid bridge acknowledgement', ready, { ok: 'false', sessions: [] }],
  ['invalid session entry', ready, { ok: true, sessions: [null] }],
  ['dashboard reports stopped', { gateway_running: false, gateway_state: 'stopped' }, live],
  ['gateway starting up', { ...ready, gateway_state: 'starting' }, live],
]) {
  test(`Hermes keeps history read-only with the dashboard up but ${name}`, async (t) => {
    const lane = await read(t, status, answer);
    assert.equal(lane.connected, false);
    assert.equal(lane.health, 'down');
    assert.match(lane.why, /gateway/i);
    assert.equal(lane.cards[0].lastReply, 'Saved history.');
    assert.equal(lane.cards[0].canReply, false);
    assert.match(lane.cards[0].replyBlockedReason, /gateway/i);
  });
}

for (const [name, status, answer] of [
  ['stale heartbeat', { ...ready, gateway_heartbeat_stale_s: 150 }, live],
  ['degraded gateway', { ...ready, gateway_state: 'degraded' }, live],
  ['degraded dashboard check', { ...ready, overall: 'degraded' }, live],
  ['dashboard relay failure', { ...ready, session_relay: { state: 'unavailable' } }, live],
  ['messaging channel reconnect', { ...ready, gateway_platforms: { chat: { state: 'connecting' } } }, live],
  ['sign-in failure', { ...ready, nous_session_valid: 'terminal' }, live],
  ['channel problem', { ...ready, gateway_platforms: { chat: { state: 'disconnected', needs_attention: true, error: 'private detail' } } }, live],
  ['unreadable approval', ready, { ok: true, sessions: [{ session_key: 'other', approval_error: 'private detail' }] }],
]) {
  test(`Hermes warns about ${name} without disabling a working local chat`, async (t) => {
    const lane = await read(t, status, answer);
    assert.equal(lane.health, 'partial');
    assert.equal(lane.connected, true);
    assert.equal(lane.cards[0].canReply, true);
    assert.doesNotMatch(lane.why, /private detail/);
  });
}

test('Hermes ignores disabled platforms and an unknown optional provider', async (t) => {
  const lane = await read(t, { ...ready, overall: 'ok', gateway_platforms: { a: { state: 'connected' }, b: { state: 'disabled' } },
    session_relay: { state: 'ready' }, nous_session_valid: 'unknown' });
  assert.equal(lane.health, 'ok');
  assert.equal(lane.connected, true);
});

test('the Hermes session with an unreadable request is read-only until the next good check', async (t) => {
  const lane = await read(t, ready, { ok: true, sessions: [{ session_key: 'sample', clarify_error: 'private detail' }] });
  assert.equal(lane.health, 'partial');
  assert.equal(lane.cards[0].canReply, false);
  assert.doesNotMatch(JSON.stringify(lane), /private detail/);
  fs.writeFileSync(config.hermes.bridge, JSON.stringify(live));
  const recovered = await collect();
  assert.equal(recovered.health, 'ok');
  assert.equal(recovered.cards[0].canReply, true);
});

test('an older Hermes dashboard without status can still use a verified bridge, with no green light', async (t) => {
  const lane = await read(t, null);
  assert.equal(lane.health, 'unknown');
  assert.equal(lane.connected, true);
  assert.equal(lane.cards[0].canReply, true);
});
