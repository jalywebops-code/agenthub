// The Agent Client Protocol (agentclientprotocol.com), as a client: JSON-RPC 2.0, one JSON object per line, over the
// standard input and output of an agent process the board starts (e.g. `agent acp`). One host is one such process.
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

export const PROTOCOL_VERSION = 1;

// Every agent process the board has started. An agent may not quit when its pipe closes (Cursor's doesn't), so the board
// stops them itself when it exits or is stopped, instead of leaving one behind at every restart.
const running = new Set();
let guarding = false;
export function stopAllAgents() {
  for (const proc of running) { try { proc.kill('SIGTERM'); } catch { /* already gone */ } }
}
function guard() {
  if (guarding) return;
  guarding = true;
  process.once('exit', stopAllAgents);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(sig, () => { stopAllAgents(); process.exit(sig === 'SIGINT' ? 130 : 143); });
}

/** An error the agent answered with. `code` is JSON-RPC's (-32000 means "authentication required" in ACP). */
export class AcpError extends Error {
  constructor(error) {
    super(error?.message || 'The agent refused the request');
    this.code = error?.code;
    this.data = error?.data;
  }
}

/**
 * The environment an agent starts with: the board's own, without the board's secrets (AGENTHUB_*, e.g. a Slack token
 * given as a variable), and with a PATH that also holds the usual places a command-line agent lives (a service starts
 * with a very short one).
 */
export function agentEnv(env) {
  const extra = [path.join(os.homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  const have = String(env.PATH || '').split(':').filter(Boolean);
  const kept = Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith('AGENTHUB_')));
  return { ...kept, PATH: [...have, ...extra.filter((p) => !have.includes(p))].join(':') };
}

/**
 * One agent process and the conversation with it.
 *   info()                        what the agent said about itself when the conversation opened (capabilities, sign-in methods)
 *   request(method, params, ms)   ask and wait for the answer (starts the process first when needed)
 *   on(method, fn)                hear a notification (session/update); returns a function that stops listening
 *   handle(method, fn)            answer a request the agent makes of us (session/request_permission): `fn(params)`
 *                                 returns a promise of the result, or throws; a method with no handler gets "not supported"
 *   close()                       stop the process
 * `command` and `args` are read on every start (functions or values), so a changed setting applies to the next process.
 * `spawnFn` is for tests.
 */
export function createAcpHost({ command, args = [], version = '0', spawnFn = spawn, startTimeoutMs = 20000, cwd }) {
  let child = null;
  let ready = null;
  let nextId = 1;
  let buffer = '';
  const pending = new Map(); // request id -> { resolve, reject, timer }
  const listeners = new Map(); // method -> [fn]
  const handlers = new Map(); // method -> fn

  const write = (frame) => { try { child.stdin.write(`${JSON.stringify(frame)}\n`); } catch { /* a closed pipe is reported by 'exit' */ } };

  function emit(method, params) {
    for (const fn of listeners.get(method) || []) {
      try { fn(params || {}); } catch (e) { console.error('[acp] listener failed', e); }
    }
  }

  async function answer(frame) {
    const fn = handlers.get(frame.method);
    if (!fn) { write({ jsonrpc: '2.0', id: frame.id, error: { code: -32601, message: `Not supported by AgentHub: ${String(frame.method).slice(0, 60)}` } }); return; }
    try {
      write({ jsonrpc: '2.0', id: frame.id, result: (await fn(frame.params || {})) ?? {} });
    } catch (e) {
      write({ jsonrpc: '2.0', id: frame.id, error: { code: -32603, message: String(e?.message || 'failed').slice(0, 200) } });
    }
  }

  function onLine(line) {
    if (!line.trim()) return;
    let frame;
    try { frame = JSON.parse(line); } catch { return; }
    if (!frame || typeof frame !== 'object') return;
    if (typeof frame.method === 'string') {
      if (frame.id !== undefined && frame.id !== null) answer(frame); else emit(frame.method, frame.params);
      return;
    }
    const waiting = pending.get(frame.id);
    if (!waiting) return;
    pending.delete(frame.id);
    clearTimeout(waiting.timer);
    if (frame.error) waiting.reject(new AcpError(frame.error));
    else waiting.resolve(frame.result || {});
  }

  function stopped(reason) {
    child = null;
    ready = null;
    buffer = '';
    for (const { reject, timer } of pending.values()) { clearTimeout(timer); reject(new Error(reason)); }
    pending.clear();
    emit('host/stopped', { reason });
  }

  function send(method, params, timeoutMs) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`The agent did not answer ${method} in ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      write({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
    });
  }

  function start() {
    if (ready) return ready;
    ready = (async () => {
      const bin = typeof command === 'function' ? command() : command;
      const argv = typeof args === 'function' ? args() : args;
      const proc = spawnFn(bin, argv, { stdio: ['pipe', 'pipe', 'pipe'], env: agentEnv(process.env), ...(cwd ? { cwd } : {}) });
      child = proc;
      running.add(proc);
      guard();
      let stderr = '';
      proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-600); });
      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (chunk) => {
        buffer += chunk;
        let at;
        while ((at = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, at);
          buffer = buffer.slice(at + 1);
          onLine(line);
        }
      });
      proc.stdin.on('error', () => {});
      const gone = new Promise((_, reject) => {
        proc.on('error', (e) => { running.delete(proc); if (child === proc) stopped(`could not start ${bin}: ${e.message}`); reject(new Error(`could not start ${bin}: ${e.message}`)); });
        proc.on('exit', (code) => {
          running.delete(proc);
          const why = `${path.basename(bin)} stopped${code === null ? '' : ` (exit ${code})`}${stderr.trim() ? `: ${stderr.trim().split('\n').pop()}` : ''}`;
          if (child === proc) stopped(why);
          reject(new Error(why));
        });
      });
      gone.catch(() => {});
      // The board offers no file or terminal access to the agent: it works in its own folder with its own tools, and
      // every sensitive step comes to you as a permission request.
      const hello = send('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'agenthub', title: 'AgentHub', version },
      }, startTimeoutMs);
      return Promise.race([hello, gone]);
    })();
    ready.catch(() => { if (child) { try { child.kill(); } catch { /* already gone */ } } ready = null; });
    return ready;
  }

  return {
    info: () => start(),
    async request(method, params, timeoutMs = 30000) {
      await start();
      return send(method, params, timeoutMs);
    },
    on(method, fn) {
      listeners.set(method, [...(listeners.get(method) || []), fn]);
      return () => listeners.set(method, (listeners.get(method) || []).filter((f) => f !== fn));
    },
    handle(method, fn) { handlers.set(method, fn); },
    close() {
      const proc = child;
      if (!proc) return;
      try { proc.kill('SIGTERM'); } catch { /* already gone */ }
      // One that ignores a polite stop is not left running.
      setTimeout(() => { if (running.has(proc)) { try { proc.kill('SIGKILL'); } catch { /* gone */ } } }, 3000).unref();
    },
  };
}
