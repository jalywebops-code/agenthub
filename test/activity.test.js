import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activity } from '../public/activity.js';

test('known ACP programs use distinct local marks by command, including renamed and disabled agents', async () => {
  const { agentIconKey } = await import('../public/activity.js');
  for (const command of ['agy', '~/.local/bin/agy', '/opt/tools/agy']) {
    assert.equal(agentIconKey('acp-custom', { kind: 'acp', name: 'Other name', command }), 'antigravity');
  }
  for (const command of ['gemini', '/usr/local/bin/gemini', '~/.local/bin/gemini']) {
    assert.equal(agentIconKey('acp-custom', { kind: 'acp', command }), 'gemini');
  }
  for (const [command, key] of [['cursor-agent', 'cursor'], ['/opt/bin/cursor-agent', 'cursor'], ['goose', 'goose'], ['~/.local/bin/goose', 'goose']]) {
    assert.equal(agentIconKey('acp-custom', { kind: 'acp', name: 'Renamed', command }), key);
  }
  assert.equal(agentIconKey('acp-custom', { kind: 'acp', name: 'Cursor', command: 'agent' }), 'cursor');
  assert.equal(agentIconKey('acp-custom', { kind: 'acp', name: 'Other', command: 'agent' }), 'acp');
  assert.equal(agentIconKey('acp-custom', { kind: 'acp', name: 'Cursor', command: 'agent-helper' }), 'acp');
  for (const [command, key] of [['opencode', 'opencode'], ['~/.opencode/bin/opencode', 'opencode'], ['dsh', 'deepseek'], ['/usr/local/bin/dsh', 'deepseek'], ['deepseek', 'acp'], ['opencode-helper', 'acp']]) {
    assert.equal(agentIconKey('acp-custom', { kind: 'acp', command }), key);
  }
  for (const command of ['gemini-helper', 'other-agy', '../claude', '', undefined]) {
    assert.equal(agentIconKey('acp-antigravity', { kind: 'acp', name: 'Antigravity', command }), 'acp');
  }
  assert.equal(agentIconKey('claude-extra', { kind: 'claude', command: 'agy' }), 'claude');
  assert.equal(agentIconKey('muse'), 'muse');
});

test('lights use confirmed agent health, including idle, partial and demo states', async () => {
  const { agentStatus } = await import('../public/activity.js');
  const lane = { connected: true, health: 'ok', why: 'The gateway answers.' };
  assert.equal(agentStatus(lane).health, 'ok');
  assert.equal(agentStatus({ connected: true }).health, 'unknown');
  assert.equal(agentStatus({ ...lane, connected: false }).health, 'down');
  for (const health of ['idle', 'partial', 'down', 'demo']) {
    assert.equal(agentStatus({ ...lane, health }).health, health);
  }
  assert.equal(agentStatus(lane, { demo: true }).health, 'demo');
  assert.equal(agentStatus(lane, { restarting: true }).health, 'restarting');
});

test('an offline or stale board never reuses a green light or its explanation', async () => {
  const { agentStatus } = await import('../public/activity.js');
  const lane = { connected: true, health: 'ok', why: 'The gateway answers.' };
  for (const boardHealth of ['offline', 'stale', 'restarting']) {
    const status = agentStatus(lane, { boardHealth });
    assert.equal(status.health, 'unknown');
    assert.doesNotMatch(status.why, /gateway answers/);
  }
  assert.equal(agentStatus(lane, { boardHealth: 'ok' }).why, lane.why);
});

test('a slow agent cannot make another agent’s old reading appear current', async () => {
  const { agentStatus } = await import('../public/activity.js');
  const lane = { connected: true, health: 'ok', checkedAt: 20000, why: 'Ready to reply.' };
  const old = agentStatus(lane, { staleBefore: 30000 });
  assert.equal(old.health, 'unknown');
  assert.doesNotMatch(old.why, /Ready to reply/);
  assert.equal(agentStatus(lane, { staleBefore: 10000 }).health, 'ok');
});

test('activity lists agents with a working open card', () => {
  const a = activity([{ harness: 'codex', status: 'working' }, { harness: 'claude', status: 'idle' }]);
  assert.deepEqual([...a.working], ['codex']);
  assert.deepEqual([...a.needsYou], []);
});

test('activity ignores closed cards', () => {
  assert.equal(activity([{ harness: 'codex', status: 'working', closedAt: 1 }]).working.size, 0);
});

test('running counts stay per account and exclude waiting, idle, closed and completed chats', () => {
  const live = { harness: 'claude', status: 'working' };
  const { counts } = activity([
    ...Array.from({ length: 5 }, (_, i) => ({ ...live, id: String(i) })),
    { ...live, harness: 'claude-b' }, { ...live, closedAt: 100 }, { ...live, needsApproval: true },
    ...['review', 'blocked', 'idle', 'done', 'update'].map((status) => ({ ...live, status })),
    { harness: 'codex', status: 'idle' },
  ]);
  assert.deepEqual([...counts], [['claude', 5], ['claude-b', 1]]);
  assert.equal(activity([]).counts.size, 0);
});

test('the board uses dots for one to three running chats and an exact number above three', async () => {
  const { runningIndicator } = await import('../public/activity.js');
  const live = { boardHealth: 'ok', health: 'ok' };
  assert.deepEqual(runningIndicator(0, live), { count: 0, kind: 'none', label: '0 sessions running' });
  assert.deepEqual(runningIndicator(1, live), { count: 1, kind: 'dots', label: '1 session running' });
  for (const n of [2, 3, 4, 12]) {
    assert.deepEqual(runningIndicator(n, live), {
      count: n, kind: n > 3 ? 'number' : 'dots', label: `${n} sessions running`,
    });
  }
  assert.equal(runningIndicator(2, { ...live, dots: '0' }).kind, 'dots');
  const demo = { ...live, health: 'demo', demo: true };
  assert.equal(runningIndicator(2, demo).kind, 'dots');
  assert.equal(runningIndicator(2, { ...demo, dots: '0' }).kind, 'glow');
});

test('a stale, unavailable or restarting agent has no current running count', async () => {
  const { runningIndicator } = await import('../public/activity.js');
  for (const health of ['unknown', 'down', 'restarting']) {
    assert.equal(runningIndicator(2, { boardHealth: 'ok', health }), null);
  }
  for (const boardHealth of ['stale', 'offline', 'restarting']) {
    assert.equal(runningIndicator(2, { boardHealth, health: 'ok' }), null);
  }
  assert.equal(runningIndicator(2, { boardHealth: 'ok', health: 'partial' }).count, 2);
});

test('an agent can be both working and needing you (blocked or review)', () => {
  const a = activity([{ harness: 'hermes', status: 'working' }, { harness: 'hermes', status: 'blocked' }, { harness: 'codex', status: 'review' }]);
  assert.ok(a.working.has('hermes'));
  assert.deepEqual([...a.needsYou].sort(), ['codex', 'hermes']);
});

test('a folded project opens up under Needs you, a status chip or a search', async () => {
  const { foldApplies } = await import('../public/activity.js');
  assert.equal(foldApplies({ needs: false, q: '', status: 'all' }), true);
  assert.equal(foldApplies({ needs: true, q: '', status: 'all' }), false);
  assert.equal(foldApplies({ needs: false, q: 'label', status: 'all' }), false);
  assert.equal(foldApplies({ needs: false, q: '', status: 'blocked' }), false);
});

test('cardActions: one way to answer per situation, plus Defer where you might not be ready', async () => {
  const { cardActions } = await import('../public/activity.js');
  const can = { canReply: true };
  // A question: Answer (its choices, or a reply box), or Defer it.
  assert.deepEqual(cardActions({ ...can, status: 'blocked', ask: 'Which one?' }), ['answer', 'defer', 'ask', 'details']);
  assert.deepEqual(cardActions({ ...can, status: 'blocked', question: { kind: 'reply' } }), ['answer', 'defer', 'ask', 'details']);
  // An approval: Approve or ask for changes (its own choices replace Approve), or Defer it.
  assert.deepEqual(cardActions({ ...can, status: 'blocked', needsApproval: true }), ['approve', 'changes', 'defer', 'ask', 'details']);
  assert.deepEqual(cardActions({ ...can, status: 'blocked', needsApproval: true, question: { kind: 'approval' } }), ['changes', 'defer', 'ask', 'details']);
  // Review: the first button matches what the agent handed over (no Approve when nothing asks for one).
  assert.deepEqual(cardActions({ ...can, status: 'review', reviewKind: 'check' }), ['review', 'reply', 'defer', 'ask', 'details']);
  assert.deepEqual(cardActions({ ...can, status: 'review', reviewKind: 'approval' }), ['approve', 'reply', 'defer', 'ask', 'details']);
  assert.deepEqual(cardActions({ ...can, status: 'review', reviewKind: 'request' }), ['reply', 'defer', 'ask', 'details']);
  // An update (nothing asked of you, agent stopped): Continue pushes it on to its next gate.
  assert.deepEqual(cardActions({ ...can, status: 'update' }), ['continue', 'reply', 'ask', 'details']);
  assert.deepEqual(cardActions({ canReply: false, status: 'update' }), ['ask', 'details']);
  // Anything else: reply.
  for (const status of ['working', 'idle', 'done']) assert.deepEqual(cardActions({ ...can, status }), ['reply', 'ask', 'details']);
  // A session the board can only read (not in tmux): nothing that would act.
  assert.deepEqual(cardActions({ canReply: false, status: 'blocked', ask: 'Which one?' }), ['ask', 'details']);
  // A menu the board can't answer: no Defer either (it has to be handled in the terminal).
  assert.ok(!cardActions({ ...can, status: 'blocked', question: { kind: 'menu', unsupported: 'an update menu' } }).includes('defer'));
  // A terminal menu where Esc would quit (folder trust): no Defer.
  assert.ok(!cardActions({ ...can, status: 'blocked', needsApproval: true, pendingPrompt: 'Trust?', menuEscSafe: false }).includes('defer'));
  // Already closed (e.g. deferred): no Defer.
  assert.ok(!cardActions({ ...can, status: 'blocked', closedAt: 5 }).includes('defer'));
});

test('boardLayout: Needs you on top, then folded projects with Home and No project last', async () => {
  const { boardLayout } = await import('../public/activity.js');
  const card = (id, project, status, lastActivity) => ({ id, project, status, lastActivity });
  const cards = [
    card('h1', 'Home', 'blocked', 50),
    card('m1', 'client-site', 'review', 40),
    card('m2', 'client-site', 'done', 90),
    card('a1', 'agenthub', 'idle', 30),
    card('l1', 'shop', 'working', 10),
    card('h2', 'Home', 'idle', 99),
    card('n1', 'No project', 'idle', 100),
  ];
  const { needs, projects } = boardLayout(cards);
  // Needs you: Blocked and Review from every project, in the order given (the server's order).
  assert.deepEqual(needs.map((c) => c.id), ['h1', 'm1']);
  // Projects: something running first, then most recent activity; Home, then No project, always last.
  assert.deepEqual(projects.map((p) => p.name), ['shop', 'client-site', 'agenthub', 'Home', 'No project']);
  // A project's own list leaves out what is already in Needs you, and says how many are above.
  const site = projects.find((p) => p.name === 'client-site');
  assert.deepEqual(site.cards.map((c) => c.id), ['m2']);
  assert.equal(site.above, 1);
  // Counts still describe the whole project.
  assert.deepEqual(site.all.map((c) => c.id), ['m1', 'm2']);
});

test('Needs you: the most recent first, Blocked and Review together (you work on several projects at once)', async () => {
  const { boardLayout, newestFirst } = await import('../public/activity.js');
  const cards = [
    { id: 'old-blocked', project: 'a', status: 'blocked', waitingSince: 10, lastActivity: 10 },
    { id: 'new-review', project: 'b', status: 'review', waitingSince: 90, lastActivity: 90 },
    { id: 'mid-blocked', project: 'c', status: 'blocked', waitingSince: 50, lastActivity: 50 },
    { id: 'no-wait', project: 'c', status: 'review', lastActivity: 70 },
  ];
  assert.deepEqual(boardLayout(cards).needs.map((c) => c.id), ['new-review', 'no-wait', 'mid-blocked', 'old-blocked']);
  assert.deepEqual(newestFirst(cards).map((c) => c.id), ['new-review', 'no-wait', 'mid-blocked', 'old-blocked']);
});

// Below Needs you: the work in progress you can't see at a glance (running, updates, recently quiet).
test('boardLayout: Recent is everything else that moved in the last 24 hours, newest first', async () => {
  const { boardLayout } = await import('../public/activity.js');
  const now = 100 * 3600000;
  const ago = (h) => now - h * 3600000;
  const card = (id, status, hoursAgo, extra = {}) => ({ id, project: 'P', status, lastActivity: ago(hoursAgo), ...extra });
  const cards = [
    card('needs', 'review', 1),
    card('running', 'working', 0.1),
    card('update', 'update', 2),
    card('idle-recent', 'idle', 5),
    card('done-recent', 'done', 20),
    card('old', 'idle', 30),
    card('closed', 'update', 1, { closedAt: 5 }),
    card('silent', 'idle', 0.5, { lastReply: '' }),
    card('saved-without-replay', 'idle', 1, { lastReply: '', resumeOnReply: true }),
    card('update-newer-than-running', 'update', 0.05),
    card('automatic-run', 'done', 0.2, { automated: true }), // a one-off run Hermes or Kanban started: projects only
  ];
  for (const c of cards) if (c.lastReply === undefined) c.lastReply = 'Something.';
  const { needs, recent } = boardLayout(cards, now);
  assert.deepEqual(needs.map((c) => c.id), ['needs']);
  // What moved last is on top, whatever its status; nothing-said-yet cards skipped.
  assert.deepEqual(recent.map((c) => c.id), ['update-newer-than-running', 'running', 'saved-without-replay', 'update', 'idle-recent', 'done-recent']);
});

test('the Continue message asks the agent to carry on to its next gate and say what it needs', async () => {
  const { CONTINUE_TEXT } = await import('../public/activity.js');
  assert.match(CONTINUE_TEXT, /keep going/i);
  assert.match(CONTINUE_TEXT, /next gate/i);
  assert.match(CONTINUE_TEXT, /what you need/i);
});

test('the view: a device choice wins, else Compact on a phone and Cards on a computer; Columns need a computer', async () => {
  const { effectiveView } = await import('../public/activity.js');
  assert.equal(effectiveView('', false), 'compact');
  assert.equal(effectiveView('', true), 'cards');
  assert.equal(effectiveView('compact', true), 'compact');
  assert.equal(effectiveView('cards', false), 'cards');
  assert.equal(effectiveView('columns', true), 'columns');
  assert.equal(effectiveView('columns', false), 'compact');
  assert.equal(effectiveView('nonsense', true), 'cards');
});

test('every card lands in exactly one column', async () => {
  const { columnOf } = await import('../public/activity.js');
  assert.equal(columnOf({ status: 'blocked' }), 'blocked');
  assert.equal(columnOf({ status: 'working', needsApproval: true }), 'blocked');
  assert.equal(columnOf({ status: 'review' }), 'review');
  assert.equal(columnOf({ status: 'update' }), 'update');
  assert.equal(columnOf({ status: 'working' }), 'working');
  assert.equal(columnOf({ status: 'idle' }), 'quiet');
  assert.equal(columnOf({ status: 'done' }), 'quiet');
});

test('an answered card stays off the board until the agent moves or the time is up; a failed send brings it back', async () => {
  const { createGoneCards } = await import('../public/activity.js');
  let t = 1000;
  const gone = createGoneCards(20000, () => t);
  const card = { id: 'claude:1', lastActivity: 50 };
  assert.equal(gone.isGone(card), false);
  gone.hide(card);
  assert.equal(gone.isGone(card), true);
  assert.equal(gone.isGone({ id: 'claude:2', lastActivity: 50 }), false, 'only that card');
  t += 19000;
  assert.equal(gone.isGone(card), true, 'still the same state: still away');
  assert.equal(gone.isGone({ ...card, lastActivity: 60 }), false, 'the agent moved: it can show again');
  gone.hide(card);
  gone.show(card);
  assert.equal(gone.isGone(card), false, 'a failed send brings it back');
  gone.hide(card);
  t += 21000;
  assert.equal(gone.isGone(card), false, 'after 20 seconds it can come back');
});
