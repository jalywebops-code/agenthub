// "Add an agent" → Test connection. Answers one question: does this command (or address) respond? It runs a version check,
// or the Agent Client Protocol's first hello, and stops again. It never starts a chat and never sends anything to an agent.
import { execFile } from 'node:child_process';
import { resolveCommand, isMuseDesktop } from './detect.js';
import { createAcpHost, agentEnv } from './acp_rpc.js';

const TYPES = new Set(['hermes', 'openclaw', 'claude', 'codex', 'muse', 'acp']);
const TIMEOUT_MS = 20000;

const clean = (t) => String(t || '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]+/g, ' ').trim().slice(0, 160);

/** The arguments as a list (typed in one box, split at spaces), or null when they are not acceptable. */
function argList(args) {
  const list = Array.isArray(args) ? args : String(args ?? '').split(/\s+/).filter(Boolean);
  if (list.length > 8) return null;
  return list.every((a) => typeof a === 'string' && a && a.length <= 120 && !/[\u0000-\u001f]/.test(a)) ? list : null;
}

function version(bin) {
  return new Promise((resolve) => {
    execFile(bin, ['--version'], { timeout: 8000, env: agentEnv(process.env), encoding: 'utf8' }, (err, out, errOut) => {
      if (err) return resolve({ ok: false, message: `It did not answer "--version": ${clean(err.killed ? 'timed out' : err.message)}` });
      resolve({ ok: true, message: `Found it: ${clean(out || errOut) || 'it answered'}.` });
    });
  });
}

async function hello(bin, args) {
  const host = createAcpHost({ command: () => bin, args: () => args, version: '1' });
  try {
    const info = await Promise.race([host.info(), new Promise((_, no) => setTimeout(() => no(new Error('no answer in 20 seconds')), TIMEOUT_MS))]);
    const who = info?.agentInfo?.name ? `${clean(info.agentInfo.name)}${info.agentInfo.version ? ` ${clean(info.agentInfo.version)}` : ''}` : 'the agent';
    return { ok: true, message: `Connected: ${who} answered.` };
  } catch (e) {
    return { ok: false, message: `It did not answer the protocol's hello: ${clean(e.message)}` };
  } finally {
    host.close();
  }
}

/**
 * Test one agent as the Add flow describes it: { type, command, args, url, port }. Returns { ok, message } in plain words.
 * `knock(port)` says whether something answers on this computer's port.
 */
export async function testAgent(input, { env, knock }) {
  const type = String(input?.type || '');
  if (!TYPES.has(type)) return { ok: false, message: 'Pick what kind of agent this is first.' };
  if (type === 'hermes') {
    const port = Number(/^http:\/\/(?:127\.0\.0\.1|localhost):(\d{1,5})\/?$/.exec(String(input.url || '').trim())?.[1]);
    if (!port) return { ok: false, message: 'The address must be on this computer, like http://127.0.0.1:9119.' };
    return (await knock(port)) ? { ok: true, message: `Something answers on port ${port}.` } : { ok: false, message: `Nothing answers on port ${port}. Start Hermes's dashboard first.` };
  }
  const bin = resolveCommand(env, input.command);
  if (type === 'muse') {
    if (isMuseDesktop(bin)) return { ok: false, message: 'That opens the Muse desktop app. Enter the Muse Code command instead.' };
    if (!bin) return { ok: false, message: 'Muse Code wasn’t found. Install it from Meta or enter the full path to the muse command.' };
    const result = await version(bin);
    // A login shell may find a program outside the service's PATH. Confirm the exact program that answered.
    return result.ok ? { ...result, command: bin } : result;
  }
  if (!bin) return { ok: false, message: 'There is no program there. Give its name (if it is on your PATH) or its full path.' };
  if (type === 'acp') {
    const args = argList(input.args);
    if (!args) return { ok: false, message: 'Arguments: 8 at most, each 1 to 120 characters, no control characters.' };
    return hello(bin, args);
  }
  const found = await version(bin);
  if (type === 'openclaw' && found.ok) {
    const port = Number(input.port);
    if (Number.isInteger(port) && port > 0 && port < 65536) {
      return (await knock(port)) ? { ...found, message: `${found.message} Its gateway answers on port ${port}.` }
        : { ok: true, message: `${found.message} Its gateway is not answering on port ${port} right now (start it, or check the port).` };
    }
  }
  return found;
}
