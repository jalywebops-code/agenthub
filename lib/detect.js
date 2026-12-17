// Detect (step C3): look for each agent on this computer and propose setup values for what it finds. Read-only:
// it only checks that files and folders exist and reads OpenClaw's own config for its port (the page also knocks on
// the local ports to say what is running). It fills in values that are missing or broken and never replaces one that
// works; it never switches on an agent it did not find. Each finding is a proposal you tick before it is saved
// (Settings), except on a brand-new install, where it fills the setup once by itself (lib/setup.js).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { loginShell } from './platform.js';

/** What Detect may look at. The real one looks at this computer; tests pass their own. */
export function detectEnv(home = os.homedir()) {
  const isExecutable = (p) => { try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; } };
  const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
  const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
  const listDir = (p) => { try { return fs.readdirSync(p); } catch { return []; } };
  const realpath = (p) => { try { return fs.realpathSync(p); } catch { return ''; } };
  return { home, isExecutable, isDir, readJson, listDir, realpath, pathDirs: searchDirs(home) };
}

// The login shell's PATH is read once per process. Starting a login shell can take seconds, and doing it on the main
// thread every time Detect or the welcome ran froze the whole board (approvals included) meanwhile.
let shellPathCache = null;

/** Read the login shell's PATH without blocking; the server calls this at start so later reads hit the cache. */
export function warmShellPath() {
  if (shellPathCache !== null) return Promise.resolve(shellPathCache);
  return new Promise((resolve) => {
    execFile(loginShell(), ['-lc', 'printf %s "$PATH"'], { encoding: 'utf8', timeout: 5000 }, (err, out) => {
      shellPathCache ??= err ? '' : String(out);
      resolve(shellPathCache);
    });
  });
}

/** Where commands are looked for: the login shell's PATH (launchd's is short), then the usual install places. */
function searchDirs(home) {
  if (shellPathCache === null) {
    try {
      shellPathCache = execFileSync(loginShell(), ['-lc', 'printf %s "$PATH"'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch { shellPathCache = ''; }
  }
  const shellPath = shellPathCache;
  const dirs = [...shellPath.split(':'), ...String(process.env.PATH || '').split(':'), path.join(home, '.npm-global/bin'), path.join(home, '.local/bin'),
    '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];
  return [...new Set(dirs.filter((d) => d && path.isAbsolute(d)))];
}

const tidy = (abs, home) => (abs.startsWith(home + path.sep) ? `~/${abs.slice(home.length + 1)}` : abs);
const expand = (p, home) => (p === '~' ? home : String(p || '').startsWith('~/') ? path.join(home, p.slice(2)) : String(p || ''));

/** The first place a command is installed, or ''. */
export function findCommand(env, name, extra = [], accept = () => true) {
  for (const p of [...extra, ...env.pathDirs.map((d) => path.join(d, name))]) if (env.isExecutable(p) && accept(p)) return p;
  return '';
}

// Detect and the named choices in Add an agent use the same command and arguments.
const ACP = [
  { bin: 'cursor-agent', label: 'Cursor', args: ['acp'] },
  { bin: 'goose', label: 'Goose', args: ['acp'] },
  { bin: 'gemini', label: 'Gemini CLI', args: ['--acp'] },
  { bin: 'agy', label: 'Antigravity', args: ['acp'], id: 'antigravity' },
  { bin: 'opencode', label: 'OpenCode', args: ['acp'], id: 'opencode' },
  { bin: 'dsh', label: 'DeepSeek Harness', args: ['--profile', 'acp'], id: 'deepseek' },
];

function acpCommand(env, bin) {
  if (!env) return { command: bin };
  const extra = [path.join(env.home, '.local/bin', bin)];
  if (bin === 'opencode') extra.push(path.join(env.home, '.opencode/bin/opencode'));
  let fallback = bin;
  const found = findCommand(env, bin, extra, (file) => {
    // Homebrew's dsh is a distributed shell. Keep looking and never suggest the bare name in its place.
    if (bin !== 'dsh' || !/\/Cellar\/dsh\//.test(env.realpath?.(file) || file)) return true;
    fallback = '';
    return false;
  });
  return { found, command: found ? tidy(found, env.home) : fallback };
}

/** Only local Settings gets suggested paths. The demo uses bare commands without inspecting the computer. */
export function acpPresets(env) {
  return ACP.filter((a) => a.id).map(({ id, label, bin, args }) => {
    return { id, label, command: acpCommand(env, bin).command, args };
  });
}

/** The absolute path a stored command stands for (a bare name is looked up where the board looks), or '' when there is none. */
export function resolveCommand(env, value) {
  const v = String(value || '');
  if (!v) return '';
  if (!v.includes('/') && !v.startsWith('~')) return findCommand(env, v);
  const abs = expand(v, env.home);
  return env.isExecutable(abs) ? abs : '';
}

/** Whether a stored command works: a full path to a program, or a bare name found where the board looks. */
export function commandWorks(env, value) {
  const v = String(value || '');
  if (!v) return false;
  if (!v.includes('/') && !v.startsWith('~')) return !!findCommand(env, v);
  return env.isExecutable(expand(v, env.home));
}

// The desktop executable can launch a window even when passed --version.
export const isMuseDesktop = (command) => /(?:^|\/)Muse\.app\/Contents\/MacOS\/Muse$/i.test(command);

/** Inspect the configured Muse Code CLI without starting it. A replacement is only a proposal. */
export function museInstallation(command, env) {
  const configured = resolveCommand(env, command);
  if (configured && !isMuseDesktop(configured)) return { commandFound: true };
  const found = findCommand(env, 'muse', [path.join(env.home, '.local/bin/muse')]);
  return found ? { commandFound: false, suggestedCommand: tidy(found, env.home) } : { commandFound: false };
}

/**
 * Findings for `setup`: [{ id, agent, label, found, detail, change, suggested }]. `change` is the setup change that
 * proposal makes (the shape lib/setup.js applyChanges takes); `suggested` says whether it starts ticked.
 */
export function detect(setup, env = detectEnv()) {
  const { home } = env;
  const out = [];
  const add = (item) => out.push({ suggested: true, change: null, ...item });
  const onOff = (agent, label, found, current) => {
    if (!found && current !== false) add({ id: `${agent}:off`, agent, label: `Switch ${label} off`, found, detail: `${label} isn't installed here.`, change: { agents: { [agent]: { enabled: false } } } });
    if (found && current === false) add({ id: `${agent}:on`, agent, label: `Switch ${label} on`, found, detail: `${label} is installed but switched off.`, change: { agents: { [agent]: { enabled: true } } }, suggested: false });
  };

  // Hermes: its launcher (the board reads its Python from it) and its dashboard on 9119.
  const h = setup.agents.hermes;
  const hermesLauncher = [expand(h.launcher, home), path.join(home, '.hermes/hermes-agent/.hermes/bin/hermes')].find((p) => env.isExecutable(p)) || '';
  const hermesFound = !!hermesLauncher || env.isDir(path.join(home, '.hermes'));
  if (hermesLauncher && !env.isExecutable(expand(h.launcher, home))) {
    add({ id: 'hermes:launcher', agent: 'hermes', label: 'Hermes launcher', found: true, detail: tidy(hermesLauncher, home), change: { agents: { hermes: { launcher: tidy(hermesLauncher, home) } } } });
  }
  const kanban = path.join(home, '.hermes/kanban/boards');
  if (env.isDir(kanban) && !env.isDir(expand(h.kanbanRoot, home))) {
    add({ id: 'hermes:kanban', agent: 'hermes', label: 'Hermes kanban folder', found: true, detail: tidy(kanban, home), change: { agents: { hermes: { kanbanRoot: tidy(kanban, home) } } } });
  }
  onOff('hermes', 'Hermes', hermesFound, h.enabled);

  // OpenClaw: its command and the gateway port from its own config (18789 when it sets none).
  const o = setup.agents.openclaw;
  const ocBin = commandWorks(env, o.bin) ? expand(o.bin, home) : findCommand(env, 'openclaw', [path.join(home, '.openclaw/bin/openclaw')]);
  if (ocBin && !commandWorks(env, o.bin)) {
    add({ id: 'openclaw:bin', agent: 'openclaw', label: 'OpenClaw command', found: true, detail: tidy(ocBin, home), change: { agents: { openclaw: { bin: tidy(ocBin, home) } } } });
  }
  const ocPort = Number(env.readJson(path.join(home, '.openclaw/openclaw.json'))?.gateway?.port) || 18789;
  if (ocBin && Number(o.port) !== ocPort) {
    add({ id: 'openclaw:port', agent: 'openclaw', label: 'OpenClaw gateway port', found: true, detail: `${ocPort} (from OpenClaw's own settings)`, change: { agents: { openclaw: { port: ocPort } } } });
  }
  onOff('openclaw', 'OpenClaw', !!ocBin, o.enabled);

  // Codex: its command and its sessions folder.
  const c = setup.agents.codex;
  const codexBin = commandWorks(env, c.command) ? c.command : findCommand(env, 'codex');
  if (codexBin && !commandWorks(env, c.command)) {
    const value = findCommand(env, 'codex') ? 'codex' : tidy(codexBin, home);
    add({ id: 'codex:command', agent: 'codex', label: 'Codex command', found: true, detail: value, change: { agents: { codex: { command: value } } } });
  }
  const sessions = path.join(home, '.codex/sessions');
  if (env.isDir(sessions) && !env.isDir(expand(c.sessionsDir, home))) {
    add({ id: 'codex:sessions', agent: 'codex', label: 'Codex sessions folder', found: true, detail: tidy(sessions, home), change: { agents: { codex: { sessionsDir: tidy(sessions, home) } } } });
  }
  onOff('codex', 'Codex', !!codexBin, c.enabled);

  // Muse Code: its command (Meta's installer puts it in ~/.local/bin).
  const m = setup.agents.muse;
  const { commandFound, suggestedCommand } = museInstallation(m.command, env);
  const museFound = commandFound || !!suggestedCommand;
  if (suggestedCommand) {
    add({ id: 'muse:command', agent: 'muse', label: 'Muse Code command', found: true, detail: suggestedCommand, change: { agents: { muse: { command: suggestedCommand } } } });
  }
  // Never chosen yet (a setup from before Muse Code, or a new one): found means on. Switched off by you: only offered.
  if (museFound && m.enabled === undefined) {
    add({ id: 'muse:on', agent: 'muse', label: 'Switch Muse Code on', found: true, detail: 'Muse Code is installed here.', change: { agents: { muse: { enabled: true } } } });
  } else if (museFound && m.enabled === false) {
    onOff('muse', 'Muse Code', true, false);
  }

  // Adding an ACP agent lets the board start it. Every suggestion needs an explicit tick.
  for (const { bin, label, args } of ACP) {
    const { found, command } = acpCommand(env, bin);
    if (!found) continue;
    // Already there by name, by command name or by the program it really points at (an agent you added by hand counts).
    const have = (setup.agents.acp || []).some((x) => path.basename(String(x.command || '')) === bin || String(x.label || '').toLowerCase() === label.toLowerCase()
      || resolveCommand(env, x.command) === found);
    if (!have) {
      add({ id: `acp:${bin}`, agent: 'acp', label: `Add ${label} (Agent Client Protocol)`, found: true, detail: `${command} ${args.join(' ')}`,
        change: { agents: { addAcp: [{ label, command, args, source: 'detected' }] } }, suggested: false });
    }
  }

  // Claude Code: fix an account whose command is missing; offer other Claude folders that hold chats as new accounts
  // (not ticked: a folder may belong to something else, e.g. a read-only workspace).
  const claudeBin = findCommand(env, 'claude', [path.join(home, '.claude/local/claude')]);
  for (const a of setup.agents.claude) {
    // An account you added by hand is yours: Detect never edits it.
    if (a.source !== 'manual' && !commandWorks(env, a.command) && claudeBin) {
      add({ id: `claude:${a.id}:command`, agent: a.id, label: `${a.label || a.id}: command`, found: true, detail: tidy(claudeBin, home), change: { agents: { claude: [{ id: a.id, command: tidy(claudeBin, home) }] } } });
    }
  }
  const known = new Set(setup.agents.claude.flatMap((a) => [expand(a.configDir, home), ...(a.readOnly || []).map((r) => expand(r.dir, home))]));
  const folders = env.listDir(home).filter((n) => /^\.claude(-[A-Za-z0-9._-]+)?$/.test(n)).map((n) => path.join(home, n));
  for (const dir of folders) {
    if (known.has(dir) || !env.isDir(path.join(dir, 'projects')) || !claudeBin) continue;
    const name = path.basename(dir).replace(/^\.claude-?/, '') || 'main';
    add({ id: `claude:add:${path.basename(dir)}`, agent: 'claude', label: `Add a Claude account for ${tidy(dir, home)}`, found: true,
      detail: `A Claude folder with chats. Add it only if it is one of your accounts (signed in with its own login).`, suggested: false,
      change: { agents: { addClaude: [{ label: `Claude ${name}`, command: tidy(claudeBin, home), configDir: tidy(dir, home), source: 'detected' }] } } });
  }
  return out;
}

/** One setup change made of the ticked findings (fields of one agent merge; Claude accounts and new ones add up). */
export function mergeChanges(items) {
  const out = { agents: {} };
  for (const { change } of items) {
    for (const [key, v] of Object.entries(change?.agents || {})) {
      if (key === 'claude' || key === 'addClaude' || key === 'addAcp') out.agents[key] = [...(out.agents[key] || []), ...v];
      else out.agents[key] = { ...(out.agents[key] || {}), ...v };
    }
  }
  // Several changes to one account become one entry.
  if (out.agents.claude) {
    const byId = new Map();
    for (const a of out.agents.claude) byId.set(a.id, { ...(byId.get(a.id) || {}), ...a });
    out.agents.claude = [...byId.values()];
  }
  return out;
}
