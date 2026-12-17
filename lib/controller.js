// Display-only attribution. Never use a controller to find a pane, enable actions or choose an account.
import path from 'node:path';
import { processTable, openFiles, IS_MAC } from './platform.js';
import { run } from './util.js';

const tools = new Map([
  ['hermes', 'hermes'], ['hermes-agent', 'hermes'], ['openclaw', 'openclaw'], ['openclaw-gateway', 'openclaw'],
  ['claude', 'claude'], ['claude.exe', 'claude'], ['codex', 'codex'], ['agy', 'antigravity'], ['gemini', 'gemini'],
  ['opencode', 'opencode'],
]);
const interpreters = /^(?:python(?:\d+(?:\.\d+)*)?|node|nodejs)$/i;
const boundaries = new Set(['tmux', 'tmux:', 'tmux: server', 'launchd', 'systemd', 'login', 'sshd']);

async function commandOf(pid) {
  // macOS comm is the executable, which can just be Python. Inspect only a candidate
  // interpreter in the parent chain. Never request an environment or pass arguments to the page.
  if (!IS_MAC) return '';
  return (await run('/bin/ps', ['-p', String(pid), '-o', 'command='], { timeoutMs: 1200 })).trim();
}

function interpreted(args) {
  const [, name, script] = /^\S+\s+(?:(?:-P|-I|-u|-B)\s+)*(?:-m\s+(\S+)|(\S+))/.exec(args) || [];
  if (name) {
    if (name === 'hermes_cli.kanban_worker_client') return { agent: 'hermes', kind: 'kanban' };
    if (name === 'hermes_cli' || name === 'hermes_cli.main') return { agent: 'hermes', kind: 'parent' };
    return;
  }
  // The npm launcher may be the dsh symlink or its package entry. A native dsh can be a distributed shell.
  if (/^(?:\S*\/)?node(?:js)?\s+/.test(args) && (script?.endsWith('/@deepseek-ai/dsh/lib/bin.js')
    || (path.basename(script || '') === 'dsh' && /^\S+\s+\S+\s+--profile\s+acp(?:\s|$)/.test(args)))) {
    return { agent: 'deepseek', kind: 'parent' };
  }
  const agent = tools.get(path.basename(script || ''));
  if (agent) return { agent, kind: 'parent' };
}

/** Match a verified agent process to its nearest known parent and, for agents without
 * a registry, one unambiguous open transcript. Rebuild every refresh so a resumed chat
 * never inherits an old owner. There is deliberately no match by project or prompt. */
export async function readControllers({ processes = processTable, filesOf = openFiles, readCommand = commandOf } = {}) {
  const table = await processes();
  const parents = new Map();
  const byPid = new Map();
  const byLog = new Map();
  async function parentOf(pid, agent) {
    const visited = new Set([pid]);
    let parent = table.get(pid)?.ppid;
    while (parent > 1 && table.has(parent) && !visited.has(parent) && visited.size <= 12) {
      visited.add(parent);
      const proc = table.get(parent);
      const name = path.basename(proc.comm);
      if (boundaries.has(name)) break;
      const program = tools.get(name) || (name === 'Hermes' && proc.comm.endsWith('/Hermes.app/Contents/MacOS/Hermes') ? 'hermes' : '');
      if (program && program !== agent) return { agent: program, kind: 'parent' };
      if (interpreters.test(name)) {
        if (!parents.has(parent)) parents.set(parent, (proc.args ? Promise.resolve(proc.args) : readCommand(parent)).then(interpreted).catch(() => null));
        const match = await parents.get(parent);
        if (match && match.agent !== agent) return match;
      }
      parent = proc.ppid;
    }
  }
  const agents = [...table].filter(([, p]) => /^(claude(?:\.exe)?|codex)$/.test(path.basename(p.comm)));
  const controlled = new Set();
  await Promise.all(agents.map(async ([pid, p]) => {
    const agent = tools.get(path.basename(p.comm));
    const parent = await parentOf(pid, agent);
    if (!parent) return;
    byPid.set(pid, { agent, parent });
    controlled.add(agent);
  }));
  // A second process (even a direct launch) sharing a log makes that log ambiguous.
  // Skip file lookups entirely when there is no controller for this program.
  await Promise.all(agents.map(async ([pid, p]) => {
    const agent = tools.get(path.basename(p.comm));
    if (!controlled.has(agent)) return;
    const pattern = agent === 'codex' ? /\/rollout-[^/]+\.jsonl$/ : /\/projects\/[^/]+\/[^/]+\.jsonl$/;
    const logs = new Set((await filesOf(pid).catch(() => [])).filter((f) => pattern.test(f)));
    for (const file of logs) byLog.set(file, logs.size === 1 && !byLog.has(file) ? byPid.get(pid) : null);
  }));
  return (agent, pid, file) => {
    const match = pid ? byPid.get(pid) : byLog.get(file);
    return match?.agent === agent ? match.parent : undefined;
  };
}
