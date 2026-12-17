// A stand-in for an Agent Client Protocol agent (e.g. `agent acp`) in tests: line-delimited JSON-RPC over stdin/stdout.
// FAKE_ACP_LIST=1 advertises session/list (with one old chat); FAKE_ACP_NEEDS_AUTH=1 refuses session/new until
// `authenticate` succeeds (FAKE_ACP_AUTH=ok), else it keeps refusing. `test/log` returns every prompt it was sent.
import readline from 'node:readline';

const sessions = new Map();
const resumeOnly = process.env.FAKE_ACP_RESUME_ONLY === '1';
if (process.env.FAKE_ACP_LIST === '1') {
  sessions.set('old1', { cwd: '/tmp/example', title: 'Older chat', updatedAt: new Date(Date.now() - 3600e3).toISOString(),
    history: [{ role: 'you', text: 'Rename the helper' }, { role: 'agent', text: 'Renamed it everywhere. Want the tests run too?' }] });
}
const log = [];
let authed = false;
let seq = 0;
let nextRequestId = 1000;
const waiting = new Map();

const out = (frame) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
const update = (sessionId, u) => out({ method: 'session/update', params: { sessionId, update: u } });
const ask = (method, params) => new Promise((resolve) => { const id = nextRequestId++; waiting.set(id, resolve); out({ id, method, params }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function handle(m) {
  const p = m.params || {};
  switch (m.method) {
    case 'initialize': return { protocolVersion: 1, agentInfo: { name: 'fake-acp', version: '1' }, authMethods: [{ id: 'login', name: 'Login', description: 'Run the agent login command first.' }],
      agentCapabilities: { loadSession: !resumeOnly, promptCapabilities: { image: true }, ...(process.env.FAKE_ACP_LIST === '1' ? { sessionCapabilities: { list: {}, resume: {} } } : {}) } };
    case 'authenticate':
      if (process.env.FAKE_ACP_AUTH === 'ok') { authed = true; return {}; }
      throw { code: -32000, message: 'auth required' };
    case 'session/new': {
      if (process.env.FAKE_ACP_NEEDS_AUTH === '1' && !authed) throw { code: -32000, message: 'auth required', data: { message: 'Authentication required. Run fake-agent login first.' } };
      const sessionId = `s${++seq}`;
      sessions.set(sessionId, { cwd: p.cwd, title: '', updatedAt: new Date().toISOString(), history: [] });
      return { sessionId };
    }
    case 'session/list': return { sessions: [...sessions].map(([sessionId, s]) => ({ sessionId, cwd: s.cwd, title: s.title || null, updatedAt: s.updatedAt })) };
    case 'session/resume': {
      log.push({ resume: p });
      const s = sessions.get(p.sessionId);
      if (!s || p.cwd !== s.cwd || s.active || process.env.FAKE_ACP_BUSY === '1') throw { code: -32602, message: 'Cannot resume this session' };
      s.active = true;
      return {};
    }
    case 'session/load': {
      if (resumeOnly) throw { code: -32601, message: 'load unavailable' };
      const s = sessions.get(p.sessionId);
      if (!s) throw { code: -32602, message: 'unknown session' };
      for (const h of s.history) update(p.sessionId, { sessionUpdate: h.role === 'you' ? 'user_message_chunk' : 'agent_message_chunk', content: { type: 'text', text: h.text } });
      return {};
    }
    case 'session/prompt': {
      const s = sessions.get(p.sessionId);
      if (!s) throw { code: -32602, message: 'unknown session' };
      const text = String(p.prompt?.[0]?.text || '');
      log.push({ sessionId: p.sessionId, text, blocks: p.prompt.map((b) => b.type) });
      if (resumeOnly && p.sessionId === 'old1' && !s.active) throw { code: -32602, message: 'Session is inactive' };
      s.history.push({ role: 'you', text });
      let reply = `You said: ${text}`;
      if (text.startsWith('danger')) {
        const early = process.env.FAKE_ACP_EARLIER === '1';
        update(p.sessionId, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Run npm test', kind: 'execute', status: 'pending', ...(early ? { rawInput: { command: 'npm test' } } : {}) });
        const res = await ask('session/request_permission', { sessionId: p.sessionId, toolCall: early ? { toolCallId: 't1' } : { toolCallId: 't1', title: 'Run npm test', kind: 'execute', rawInput: { command: 'npm test' } },
          options: [{ optionId: 'a1', name: 'Allow once', kind: 'allow_once' }, { optionId: 'a2', name: 'Always allow', kind: 'allow_always' }, { optionId: 'r1', name: 'Reject', kind: 'reject_once' }] });
        log.push({ answered: res.outcome });
        reply = res.outcome?.outcome === 'selected' && res.outcome.optionId === 'a1' ? 'Ran the tests: all green.' : res.outcome?.outcome === 'selected' ? 'Okay, I did not run it.' : 'Cancelled.';
      }
      if (text.startsWith('slow')) await sleep(600);
      update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply.slice(0, 10) } });
      update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply.slice(10) } });
      s.history.push({ role: 'agent', text: reply });
      s.updatedAt = new Date().toISOString();
      return { stopReason: 'end_turn' };
    }
    case 'test/log': return { log };
    default: throw { code: -32601, message: `no such method ${m.method}` };
  }
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.method === undefined && m.id !== undefined) { waiting.get(m.id)?.(m.result || {}); waiting.delete(m.id); return; }
  if (m.id === undefined) return;
  handle(m).then((result) => out({ id: m.id, result }), (error) => out({ id: m.id, error: error?.code ? error : { code: -32603, message: String(error?.message || error) } }));
});
