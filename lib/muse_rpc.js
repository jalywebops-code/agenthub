// Muse Code's own protocol (the Muse Session Protocol): JSON-RPC 2.0, one JSON object per line, over the standard
// input and output of `muse serve`. The board keeps one such process and restarts it when it exits.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';

/** A UUIDv7 (time-ordered): the id Muse Code requires on every command, so a retry never runs twice. */
export function uuidv7(now = Date.now()) {
  const b = crypto.randomBytes(16);
  b.writeUIntBE(now, 0, 6);
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** An error Muse Code answered with. `kind` is its own word for it (e.g. "sessionInUse"), '' when it sent none. */
export class MuseError extends Error {
  constructor(error) {
    super(error?.message || 'Muse Code refused the request');
    this.code = error?.code;
    this.kind = error?.data?.kind || '';
    this.data = error?.data || {};
  }
}

/**
 * One `muse serve` process and the conversation with it.
 *   request(method, params)  ask and wait for the answer (starts the process first when needed)
 *   on(method, fn)           hear a notification, or a request the server sends (those are acknowledged for you);
 *                            returns a function that stops listening
 *   close()                  stop the process
 * `bin` is read on every start, so a changed setting applies to the next process. `spawnFn` is for tests.
 */
export function createMuseHost({ bin, version = '0', spawnFn = spawn, startTimeoutMs = 15000 }) {
  let child = null;
  let ready = null;
  let nextId = 1;
  let buffer = '';
  const pending = new Map(); // request id -> { resolve, reject, timer }
  const listeners = new Map(); // method -> [fn]

  function write(frame) {
    child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  function emit(method, params) {
    for (const fn of listeners.get(method) || []) {
      try { fn(params || {}); } catch (e) { console.error('[muse] listener failed', e); }
    }
  }

  function onLine(line) {
    if (!line.trim()) return;
    let frame;
    try { frame = JSON.parse(line); } catch { return; }
    if (frame.method) {
      // A request from the server (an approval or a question it re-sends): acknowledge it, then hand it on.
      if (frame.id !== undefined && frame.id !== null) write({ jsonrpc: '2.0', id: frame.id, result: {} });
      emit(frame.method, frame.params);
      return;
    }
    const waiting = pending.get(frame.id);
    if (!waiting) return;
    pending.delete(frame.id);
    clearTimeout(waiting.timer);
    if (frame.error) waiting.reject(new MuseError(frame.error));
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
        reject(new Error(`Muse Code did not answer ${method} in ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      write({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
    });
  }

  function start() {
    if (ready) return ready;
    ready = (async () => {
      const command = typeof bin === 'function' ? bin() : bin;
      const proc = spawnFn(command, ['serve'], { stdio: ['pipe', 'pipe', 'pipe'] });
      child = proc;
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
      proc.stdin.on('error', () => {}); // a closed pipe is reported by 'exit'
      const gone = new Promise((_, reject) => {
        proc.on('error', (e) => { if (child === proc) stopped(`could not start ${command}: ${e.message}`); reject(new Error(`could not start ${command}: ${e.message}`)); });
        proc.on('exit', (code) => {
          const why = `muse serve stopped${code === null ? '' : ` (exit ${code})`}${stderr.trim() ? `: ${stderr.trim().split('\n').pop()}` : ''}`;
          if (child === proc) stopped(why);
          reject(new Error(why));
        });
      });
      gone.catch(() => {});
      const hello = send('initialize', { clientInfo: { name: 'agenthub', title: 'AgentHub', version } }, startTimeoutMs);
      const info = await Promise.race([hello, gone]);
      write({ jsonrpc: '2.0', method: 'initialized' });
      return info;
    })();
    ready.catch(() => { if (child) { try { child.kill(); } catch { /* already gone */ } } ready = null; });
    return ready;
  }

  return {
    /** What Muse Code said about itself when the conversation opened (its version, home folder). */
    info: () => start(),
    async request(method, params, timeoutMs = 20000) {
      await start();
      return send(method, params, timeoutMs);
    },
    on(method, fn) {
      listeners.set(method, [...(listeners.get(method) || []), fn]);
      return () => listeners.set(method, (listeners.get(method) || []).filter((f) => f !== fn));
    },
    close() {
      if (child) { try { child.kill(); } catch { /* already gone */ } }
    },
  };
}
