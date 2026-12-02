// A stand-in for `muse serve` in tests: speaks the same line-delimited JSON-RPC over stdin/stdout, with three made-up
// sessions held in memory. `test/log` returns every command it was sent.
import readline from 'node:readline';

const now = new Date().toISOString();
const session = (sessionId, more = {}) => ({ sessionId, status: 'notLoaded', kind: 'root', activeTurnId: null, createdAt: now, updatedAt: now,
  lastActivityAt: now, forkedFrom: null, modelId: 'muse-test', providerId: null, path: '', turnCount: 1, workspaceRoot: '/tmp/example', ...more });
const item = (itemId, kind, text, more = {}) => ({ itemId, kind, text, revision: 1, status: 'completed', recordedAt: now, ...more });
const approval = {
  approvalId: 'ap1', sessionId: 's-approval', itemId: 'i3', turnId: 't1', taskId: 'k1', toolCallId: 'c1', toolName: 'shell', rawArgs: '{}',
  judgeEscalated: false, protectedWrite: false, viewCursor: 'v3', sourceRange: {},
  currentRequirementId: { approvalId: 'ap1', sourceIndex: 0 },
  subject: { kind: 'shell', command: 'npm run build', workspaceRoot: '/tmp/example', stages: [] },
  availableChoices: [
    { choiceId: 'allow-once', decision: 'approved', label: 'Allow once', scope: 'once' },
    { choiceId: 'allow-prefix', decision: 'approvedPolicyAmendment', label: 'Always allow', scope: 'localPersistent', rulePreview: 'npm run *' },
    { choiceId: 'deny', decision: 'denied', label: 'Deny', scope: 'once', acceptsFeedback: true },
  ],
};
const input = { userInputId: 'ui1', sessionId: 's-question', itemId: 'i2', turnId: 't1', toolCallId: 'c2', toolName: 'ask', viewCursor: 'v2',
  questions: [{ id: 'q1', header: 'Database', question: 'Which database should the import use?', selection: { mode: 'single' },
    options: [{ label: 'Postgres' }, { label: 'SQLite' }] }] };
const state = {
  sessions: {
    's-approval': { session: session('s-approval', { name: 'Build the site', attention: ['approvalPending'] }),
      items: [item('i1', 'userMessage', 'Build the site'), item('i2', 'agentMessage', 'Thinking about it.', { messagePhase: 'commentary' }), item('i3', 'toolCall', '', { status: 'inProgress' })] },
    's-question': { session: session('s-question', { title: 'Import the data' }),
      items: [item('i1', 'userMessage', 'Import the data'), item('i2', 'toolCall', '', { status: 'inProgress' })] },
    's-done': { session: session('s-done', { firstUserPrompt: 'Fix the typo' }),
      items: [item('i1', 'userMessage', 'Fix the typo'), item('i2', 'agentMessage', 'Fixed the typo in the heading. Anything else?', { messagePhase: 'finalAnswer' })] },
    's-busy': { session: session('s-busy', { name: 'Open elsewhere' }), items: [item('i1', 'userMessage', 'Hello'), item('i2', 'agentMessage', 'Hi.')] },
    's-failed': { session: session('s-failed', { name: 'Not signed in' }), items: [item('i1', 'userMessage', 'Hello')],
      lastTurn: { turnId: 't1', terminal: 'failed', reason: 'not logged in', error: { kind: 'authRequired', message: 'not logged in', retryable: false } } },
    's-child': { session: session('s-child', { kind: 'subagent', parentSessionId: 's-done' }), items: [] },
  },
  approvals: { 's-approval': [approval] },
  inputs: { 's-question': [input] },
  log: [],
};

const out = (frame) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
const fail = (id, code, kind, message) => out({ id, error: { code, message, data: { kind } } });

function handle({ id, method, params = {} }) {
  if (id === undefined) return; // a notification from the client ("initialized") or its receipt for a server request
  if (!method) return;
  if (method !== 'test/log') state.log.push({ method, params });
  const s = state.sessions[params.sessionId];
  switch (method) {
    case 'initialize':
      return out({ id, result: { serverInfo: { name: 'muse', version: '0.0.0-test' }, schema: { version: 1 }, grantedCapabilities: [], experimentalApi: false,
        museHome: '/tmp/muse-home', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake', sessionDurability: 'durable' } });
    case 'test/log': return out({ id, result: { log: state.log } });
    case 'session/list': return out({ id, result: { sessions: Object.values(state.sessions).map((x) => x.session) } });
    case 'session/read': {
      if (!s) return fail(id, -32020, 'sessionNotFound', 'no such session');
      const pending = [...(state.approvals[params.sessionId] || []).map((a) => ({ kind: 'approval', approvalId: a.approvalId, viewCursor: 'v' })),
        ...(state.inputs[params.sessionId] || []).map((u) => ({ kind: 'userInput', userInputId: u.userInputId, viewCursor: 'v' }))];
      return out({ id, result: { session: s.session, viewCursor: 'v9', pendingRequests: pending, ...(s.lastTurn ? { lastTurn: s.lastTurn } : {}),
        history: params.excludeItems === false ? { mode: 'inline', items: s.items, snapshot: null } : { mode: 'none', items: null, snapshot: null, noneReason: 'excluded' } } });
    }
    case 'approval/listPending': return out({ id, result: { approvals: state.approvals[params.sessionId] || [], userInputs: state.inputs[params.sessionId] || [] } });
    case 'session/resume': {
      if (params.sessionId === 's-busy') return fail(id, -32021, 'sessionInUse', 'session is held by another host');
      out({ id, result: { session: { ...s.session, status: 'idle' }, viewCursor: 'v9', pendingRequests: [], history: { mode: 'none', items: null, snapshot: null } } });
      // As the real host does: pending requests are sent again, as requests the client must acknowledge.
      for (const a of state.approvals[params.sessionId] || []) out({ id: `srv-${a.approvalId}`, method: 'approval/request', params: a });
      return undefined;
    }
    case 'approval/decide': {
      const a = (state.approvals[params.sessionId] || []).find((x) => x.approvalId === params.approvalId);
      if (!a) return fail(id, -32050, 'approvalNotFound', 'no such approval');
      if (!a.availableChoices.some((c) => c.choiceId === params.choiceId)) return fail(id, -32052, 'approvalChoiceInvalid', 'choice not offered');
      if (params.requirementId?.sourceIndex !== a.currentRequirementId.sourceIndex) return fail(id, -32053, 'approvalRequirementStale', 'stale requirement');
      state.approvals[params.sessionId] = [];
      return out({ id, result: { approvalId: a.approvalId, commandId: params.commandId, status: 'accepted', terminal: true } });
    }
    case 'userInput/answer':
      state.inputs[params.sessionId] = [];
      return out({ id, result: { commandId: params.commandId, status: 'accepted', userInputId: params.userInputId } });
    case 'session/start': {
      const sid = 's-new';
      state.sessions[sid] = { session: session(sid, { workspaceRoot: params.workspaceRoot, status: 'idle' }), items: [] };
      return out({ id, result: { session: state.sessions[sid].session, viewCursor: 'v0' } });
    }
    case 'turn/start':
      out({ id, result: { commandId: params.commandId, disposition: 'started', startedNewTurn: true, status: 'accepted', turnId: 't-new' } });
      return setTimeout(() => out({ method: 'turn/completed', params: { sessionId: params.sessionId, turnId: 't-new', terminal: 'completed', viewCursor: 'v10', sourceRange: {} } }), 20);
    case 'session/leave': return out({ id, result: { commandId: params.commandId, status: 'accepted' } });
    case 'model/complete':
      out({ id, result: { commandId: params.commandId, status: 'accepted' } });
      return out({ method: 'model/completed', params: { commandId: params.commandId, outcome: 'completed', text: ' A short answer. ', stopReason: 'end' } });
    default: return fail(id, -32601, 'methodNotFound', `unknown method ${method}`);
  }
}

readline.createInterface({ input: process.stdin }).on('line', (line) => { if (line.trim()) handle(JSON.parse(line)); });
