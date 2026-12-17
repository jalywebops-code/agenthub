// Start the real server in a scratch data folder and scratch home (so no real chats are read), and act as a browser.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { hashPin } from '../../lib/auth.js';
import { writeSetup } from '../../lib/setup.js';

const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

export async function boot({ setup, prepareHome } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-home-'));
  const data = path.join(home, 'data');
  fs.mkdirSync(data, { recursive: true });
  if (setup) writeSetup(path.join(data, 'setup.json'), setup); // before startup can read a personal setup.local.json
  fs.writeFileSync(path.join(data, 'pin'), hashPin('12345678'), { mode: 0o600 });
  const port = await freePort();
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..');
  prepareHome?.({ home, root, port });
  const child = spawn(process.execPath, [path.join(root, 'server.js')], { env: { PATH: process.env.PATH, HOME: home, AGENTHUB_DATA_DIR: data, AGENTHUB_PORT: String(port) }, stdio: 'ignore' });
  const base = `http://localhost:${port}`;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${base}/api/hello`)).ok) break; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { base, data, stop: () => child.kill() };
}

/** A browser: its cookie and token; `phone` forwards like Tailscale does, so it is never "this computer". */
export function browser(base, { phone = false } = {}) {
  const me = { cookie: '', token: '' };
  const call = async (method, p, body) => {
    const headers = { 'Content-Type': 'application/json', Origin: base, ...(me.cookie ? { Cookie: me.cookie } : {}), ...(me.token ? { 'X-AgentHub-Token': me.token } : {}), ...(phone ? { 'X-Forwarded-For': '100.64.0.9' } : {}) };
    const res = await fetch(`${base}${p}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie');
    if (set) me.cookie = set.split(';')[0];
    const json = await res.json().catch(() => ({}));
    if (json.token) me.token = json.token;
    return { status: res.status, ...json };
  };
  return { me, get: (p) => call('GET', p), post: (p, b) => call('POST', p, b) };
}
