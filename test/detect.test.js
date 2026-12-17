// Detect (step C3): what it finds on a computer, what it proposes, and what it never does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acpPresets, detect, mergeChanges } from '../lib/detect.js';
import { applyChanges, defaultSetup, loadSetup } from '../lib/setup.js';

const HOME = '/Users/you';
/** A pretend computer with these programs, folders and files. */
function computer({ programs = [], folders = [], json = {}, pathDirs = ['/opt/homebrew/bin', `${HOME}/.local/bin`] } = {}) {
  const p = new Set(programs);
  const f = new Set(folders);
  return {
    home: HOME,
    isExecutable: (x) => p.has(x),
    isDir: (x) => f.has(x),
    readJson: (x) => json[x] || null,
    listDir: (x) => (x === HOME ? [...f].filter((d) => path.dirname(d) === HOME).map((d) => path.basename(d)) : []),
    pathDirs,
  };
}
const ids = (items) => items.map((i) => i.id).sort();

test('a fresh computer with only Claude Code: everything else switched off, nothing else touched', () => {
  const env = computer({ programs: [`${HOME}/.local/bin/claude`], folders: [`${HOME}/.claude`, `${HOME}/.claude/projects`] });
  const items = detect(defaultSetup(), env);
  assert.deepEqual(ids(items), ['codex:off', 'hermes:off', 'openclaw:off']);
  const { setup } = applyChanges(defaultSetup(), mergeChanges(items.filter((i) => i.suggested)), { local: true, checks: { home: HOME, isExecutable: () => true, isDir: () => true, findOnPath: () => true } });
  assert.deepEqual([setup.agents.hermes.enabled, setup.agents.openclaw.enabled, setup.agents.codex.enabled], [false, false, false]);
  assert.equal(setup.agents.claude[0].command, '~/.local/bin/claude'); // already right: left alone
});

test('a missing command is filled in from where the program really is; a working one is never replaced', () => {
  const s = defaultSetup();
  s.agents.claude[0].command = '~/old/claude'; // gone
  const env = computer({ programs: ['/opt/homebrew/bin/claude', '/opt/homebrew/bin/codex'], folders: [`${HOME}/.codex/sessions`] });
  const items = detect(s, env);
  const fix = items.find((i) => i.id === 'claude:claude:command');
  assert.deepEqual(fix.change, { agents: { claude: [{ id: 'claude', command: '/opt/homebrew/bin/claude' }] } });
  assert.ok(!items.some((i) => i.id === 'codex:command')); // `codex` is on the PATH: the default works
  assert.ok(!items.some((i) => i.id === 'codex:off'));
});

test("OpenClaw's port comes from its own settings", () => {
  const env = computer({ programs: [`${HOME}/.openclaw/bin/openclaw`], json: { [`${HOME}/.openclaw/openclaw.json`]: { gateway: { port: 19001 } } } });
  const item = detect(defaultSetup(), env).find((i) => i.id === 'openclaw:port');
  assert.deepEqual(item.change, { agents: { openclaw: { port: 19001 } } });
});

test('an agent switched off but installed is offered back, not ticked; one not found is never switched on', () => {
  const s = defaultSetup();
  s.agents.codex.enabled = false;
  s.agents.hermes.enabled = false;
  const items = detect(s, computer({ programs: ['/opt/homebrew/bin/codex'] }));
  const on = items.find((i) => i.id === 'codex:on');
  assert.equal(on.suggested, false);
  assert.ok(!items.some((i) => i.id === 'hermes:on'));
});

test('other Claude folders with chats are offered as new accounts, never ticked; known ones are skipped', () => {
  const s = defaultSetup();
  s.agents.claude[0].readOnly = [{ dir: '~/.claude-workspace' }];
  const env = computer({ programs: [`${HOME}/.local/bin/claude`], folders: [
    `${HOME}/.claude`, `${HOME}/.claude/projects`, `${HOME}/.claude-work`, `${HOME}/.claude-work/projects`,
    `${HOME}/.claude-workspace`, `${HOME}/.claude-workspace/projects`, `${HOME}/.claude-empty`] });
  const offers = detect(s, env).filter((i) => i.id.startsWith('claude:add:'));
  assert.deepEqual(offers.map((i) => i.id), ['claude:add:.claude-work']);
  assert.equal(offers[0].suggested, false);
  assert.deepEqual(offers[0].change.agents.addClaude, [{ label: 'Claude work', command: '~/.local/bin/claude', configDir: '~/.claude-work', source: 'detected' }]);
});

test('ticked findings merge into one change', () => {
  const merged = mergeChanges([
    { change: { agents: { codex: { command: 'codex' } } } },
    { change: { agents: { codex: { sessionsDir: '~/.codex/sessions' } } } },
    { change: { agents: { claude: [{ id: 'a', command: '/x' }] } } },
    { change: { agents: { claude: [{ id: 'a', configDir: '~/.a' }] } } },
    { change: { agents: { addClaude: [{ label: 'One' }] } } },
    { change: { agents: { addClaude: [{ label: 'Two' }] } } },
  ]);
  assert.deepEqual(merged, { agents: { codex: { command: 'codex', sessionsDir: '~/.codex/sessions' }, claude: [{ id: 'a', command: '/x', configDir: '~/.a' }], addClaude: [{ label: 'One' }, { label: 'Two' }] } });
});

test('a brand-new install runs Detect once; an existing setup or a seed never does', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-detect-'));
  let runs = 0;
  const onCreate = (s) => { runs++; return { ...s, usage: { rings: false } }; };
  const file = path.join(dir, 'setup.json');
  assert.equal(loadSetup(file, '', { onCreate }).usage.rings, false);
  loadSetup(file, '', { onCreate });
  assert.equal(runs, 1);
  const seed = path.join(dir, 'seed.json');
  fs.writeFileSync(seed, '{}');
  loadSetup(path.join(dir, 'other.json'), seed, { onCreate });
  assert.equal(runs, 1);
});

test('Muse Code setup distinguishes a desktop app, a working command and a replacement that needs confirmation', async () => {
  const { museInstallation } = await import('../lib/detect.js');
  const desktop = '/Applications/Muse.app/Contents/MacOS/Muse';
  const appOnly = computer({ programs: [desktop] });
  assert.deepEqual(museInstallation('muse', appOnly), { commandFound: false });
  assert.deepEqual(museInstallation(desktop, appOnly), { commandFound: false });
  const installed = computer({ programs: [desktop, `${HOME}/.local/bin/muse`, '/tools/custom'] });
  assert.deepEqual(museInstallation('muse', installed), { commandFound: true });
  assert.deepEqual(museInstallation('/tools/custom', installed), { commandFound: true });
  assert.deepEqual(museInstallation('~/gone/muse', installed), { commandFound: false, suggestedCommand: '~/.local/bin/muse' });
});

test('Muse Code: switched on when its command is found, left alone when it is not, only offered once you switched it off', () => {
  const programs = [`${HOME}/.local/bin/claude`, `${HOME}/.local/bin/muse`];
  const found = detect(defaultSetup(), computer({ programs }));
  const on = found.find((i) => i.id === 'muse:on');
  assert.equal(on.suggested, true);
  assert.deepEqual(on.change, { agents: { muse: { enabled: true } } });
  assert.equal(detect(defaultSetup(), computer({ programs: [`${HOME}/.local/bin/claude`] })).some((i) => i.agent === 'muse'), false);
  const off = defaultSetup();
  off.agents.muse.enabled = false;
  assert.equal(detect(off, computer({ programs })).find((i) => i.id === 'muse:on').suggested, false);
});

test('Cursor and Goose are offered as Agent Client Protocol agents when found, never ticked, and not twice', () => {
  const programs = [`${HOME}/.local/bin/claude`, `${HOME}/.local/bin/cursor-agent`, '/opt/homebrew/bin/goose'];
  const found = detect(defaultSetup(), computer({ programs }));
  const cursor = found.find((i) => i.id === 'acp:cursor-agent');
  assert.equal(cursor.suggested, false);
  assert.deepEqual(cursor.change, { agents: { addAcp: [{ label: 'Cursor', command: '~/.local/bin/cursor-agent', args: ['acp'], source: 'detected' }] } });
  assert.deepEqual(found.find((i) => i.id === 'acp:goose').change.agents.addAcp[0].args, ['acp']);
  // two ticked at once add up
  assert.equal(mergeChanges([cursor, found.find((i) => i.id === 'acp:goose')]).agents.addAcp.length, 2);
  // already there (by name or by command): not offered again
  const have = defaultSetup();
  have.agents.acp = [{ id: 'acp-cursor', label: 'Cursor', command: '~/.local/bin/agent', args: ['acp'], enabled: true }];
  assert.equal(detect(have, computer({ programs })).some((i) => i.id === 'acp:cursor-agent'), false);
  assert.equal(detect(defaultSetup(), computer({ programs: [`${HOME}/.local/bin/claude`] })).some((i) => i.agent === 'acp'), false);
});

test('Gemini CLI is offered as an Agent Client Protocol agent with its own flag, never ticked, and not twice', () => {
  const programs = [`${HOME}/.local/bin/claude`, '/opt/homebrew/bin/gemini'];
  const gemini = detect(defaultSetup(), computer({ programs })).find((i) => i.id === 'acp:gemini');
  assert.equal(gemini.suggested, false);
  assert.deepEqual(gemini.change, { agents: { addAcp: [{ label: 'Gemini CLI', command: '/opt/homebrew/bin/gemini', args: ['--acp'], source: 'detected' }] } });
  // already there under another name, by its command: not offered again
  const have = defaultSetup();
  have.agents.acp = [{ id: 'acp-gemini', label: 'Gemini', command: '/opt/homebrew/bin/gemini', args: ['--acp'], enabled: true }];
  assert.equal(detect(have, computer({ programs })).some((i) => i.id === 'acp:gemini'), false);
});

test('Antigravity is offered as an Agent Client Protocol agent (agy acp), never ticked, and not twice', () => {
  const programs = [`${HOME}/.local/bin/claude`, `${HOME}/.local/bin/agy`];
  const agy = detect(defaultSetup(), computer({ programs })).find((i) => i.id === 'acp:agy');
  assert.equal(agy.suggested, false);
  assert.deepEqual(agy.change, { agents: { addAcp: [{ label: 'Antigravity', command: '~/.local/bin/agy', args: ['acp'], source: 'detected' }] } });
  const have = defaultSetup();
  have.agents.acp = [{ id: 'acp-antigravity', label: 'Antigravity', command: '~/.local/bin/agy', args: ['acp'], enabled: true }];
  assert.equal(detect(have, computer({ programs })).some((i) => i.id === 'acp:agy'), false);
});

test('OpenCode and DeepSeek Harness have matching opt-in Detect and Add an agent commands', () => {
  const env = computer({ programs: [HOME + '/.opencode/bin/opencode', '/opt/homebrew/bin/dsh'] });
  const items = detect(defaultSetup(), env).filter((i) => i.agent === 'acp');
  const expected = [
    { label: 'OpenCode', command: '~/.opencode/bin/opencode', args: ['acp'] },
    { label: 'DeepSeek Harness', command: '/opt/homebrew/bin/dsh', args: ['--profile', 'acp'] },
  ];
  assert.deepEqual(ids(items), ['acp:dsh', 'acp:opencode']);
  assert.ok(items.every((i) => i.suggested === false));
  assert.deepEqual(mergeChanges(items).agents.addAcp, expected.map((a) => ({ ...a, source: 'detected' })));
  for (const agent of expected) {
    const preset = acpPresets(env).find((a) => a.label === agent.label);
    assert.equal(preset.command, agent.command);
    assert.deepEqual(preset.args, agent.args);
  }
  const have = defaultSetup();
  have.agents.acp = expected.map((a, i) => ({ ...a, label: 'Renamed ' + i, enabled: false, source: 'manual' }));
  assert.ok(!detect(have, env).some((i) => i.agent === 'acp'));
  const onPath = computer({ programs: ['/opt/homebrew/bin/opencode', HOME + '/.local/bin/dsh'] });
  assert.deepEqual(ids(detect(defaultSetup(), onPath).filter((i) => i.agent === 'acp')), ids(items));
});

test('a DeepSeek model, an unrelated distributed shell, or no installation adds no agent', () => {
  const env = computer({ programs: ['/opt/homebrew/bin/deepseek', '/opt/homebrew/bin/dsh'], folders: [HOME + '/.opencode'] });
  env.realpath = () => '/opt/homebrew/Cellar/dsh/0.25.10/bin/dsh';
  assert.ok(!detect(defaultSetup(), env).some((i) => i.agent === 'acp'));
  assert.equal(acpPresets(env).find((a) => a.id === 'deepseek').command, '', 'the wizard must not start the shell either');
  assert.ok(!detect(defaultSetup(), computer()).some((i) => i.agent === 'acp'));
  assert.equal(acpPresets(computer()).find((a) => a.id === 'deepseek').command, 'dsh');
});

test('a distributed shell before DeepSeek Harness on PATH does not hide the harness', () => {
  const programs = ['/opt/homebrew/bin/dsh', '/tools/dsh'];
  const env = computer({ programs, pathDirs: programs.map((p) => path.dirname(p)) });
  env.realpath = (file) => file === programs[0] ? '/opt/homebrew/Cellar/dsh/1/bin/dsh' : '/tools/@deepseek-ai/dsh/lib/bin.js';
  const found = detect(defaultSetup(), env).find((a) => a.id === 'acp:dsh');
  assert.equal(found.change.agents.addAcp[0].command, '/tools/dsh');
  assert.equal(acpPresets(env).find((a) => a.id === 'deepseek').command, '/tools/dsh');
});
