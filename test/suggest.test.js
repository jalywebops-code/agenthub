// Suggested reply: the reply you would most likely send, written when you ask for it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { suggestPrompt, cleanSuggestion, suggestKey, suggestAgent } from '../lib/suggest.js';
import { boot, browser } from './helpers/server.js';
import { writeSetup } from '../lib/setup.js';
import path from 'node:path';

const card = {
  id: 'claude:abc', harness: 'claude', status: 'blocked', title: 'Fix the parser',
  ask: 'Should I run the tests now or wait for the migration?',
  replyEnd: 'Should I run the tests now or wait for the migration?',
  lastReply: 'I fixed the parser in lib/util.js.\n\nShould I run the tests now or wait for the migration?',
  question: { kind: 'reply', options: ['run the tests now', 'wait for the migration'] },
};

test('the prompt carries the end of the agent message, its question and its options', () => {
  const p = suggestPrompt(card);
  assert.match(p, /I fixed the parser/);
  assert.match(p, /Should I run the tests now or wait for the migration\?/);
  assert.match(p, /run the tests now/);
  assert.match(p, /only the reply/i);
});

test('cleanSuggestion: one plain reply, no quotes or label, at most 300 characters', () => {
  assert.equal(cleanSuggestion('"Run the tests now."'), 'Run the tests now.');
  assert.equal(cleanSuggestion('Reply: Yes, go ahead.'), 'Yes, go ahead.');
  assert.equal(cleanSuggestion('  Sure.  \n'), 'Sure.');
  assert.equal(cleanSuggestion('x'.repeat(400)).length, 300);
  assert.equal(cleanSuggestion(''), '');
});

test('suggestKey changes when the agent says something new', () => {
  assert.notEqual(suggestKey(card), suggestKey({ ...card, replyEnd: 'Done. Anything else?' }));
  assert.equal(suggestKey(card), suggestKey({ ...card }));
});

const accounts = () => ({
  agents: { claude: [{ id: 'first', label: 'First' }, { id: 'other', label: 'Other' }] },
  suggest: { agent: '' },
});

test('a disabled or missing Claude owner stops the suggestion even if another account works', () => {
  const s = accounts();
  const own = { harness: 'other', kind: 'claude' };
  assert.equal(suggestAgent(own, s), 'other');
  s.agents.claude[1].enabled = false;
  assert.throws(() => suggestAgent(own, s), /Other.*off/i);
  s.agents.claude.pop();
  assert.throws(() => suggestAgent(own, s), /other.*unavailable/i);
  s.suggest.agent = 'removed';
  assert.throws(() => suggestAgent({ harness: 'first', kind: 'claude' }, s), /removed.*unavailable/i);
});

test('without a Claude owner the default is the first configured account, never the next enabled one', () => {
  const s = accounts();
  for (const c of [{ harness: 'codex', kind: 'codex' }, { harness: '', kind: '' }]) {
    assert.equal(suggestAgent(c, s), 'first');
    s.agents.claude[0].enabled = false;
    assert.throws(() => suggestAgent(c, s), /First.*off/i);
    s.agents.claude[0].enabled = true;
  }
});

test('suggestion cache entries are separate for each drafting account and model', () => {
  const key = (account, model) => suggestKey(card, 'draft', 'reply', account, model);
  assert.notEqual(key('first', 'sonnet'), key('other', 'sonnet'));
  assert.notEqual(key('first', 'sonnet'), key('first', 'haiku'));
});

test('New chat names the unavailable account before sending a draft, even before a restart', async (t) => {
  const off = { enabled: false };
  const setup = {
    agents: { hermes: off, openclaw: off, codex: off, claude: [
      { id: 'first', label: 'First', enabled: false, configDir: '~/.first', command: 'claude' },
      { id: 'other', label: 'Other', enabled: false, configDir: '~/.other', command: 'claude' },
    ] },
    usage: { rings: false }, suggest: { agent: 'removed' },
  };
  const srv = await boot({ setup });
  t.after(srv.stop);
  const page = browser(srv.base);
  await page.post('/api/login', { pin: '12345678' });
  const draft = { purpose: 'newchat', draft: 'A draft', harness: 'other' };
  const missing = await page.post('/api/suggest', draft);
  assert.equal(missing.status, 409);
  assert.match(missing.error, /removed.*unavailable/i);
  writeSetup(path.join(srv.data, 'setup.json'), { ...setup, suggest: { agent: '' } });
  const stopped = await page.post('/api/suggest', draft);
  assert.equal(stopped.status, 409);
  assert.match(stopped.error, /Other.*off/i);
});

test('what you had typed goes into the prompt, and the reply is built on it', () => {
  const p = suggestPrompt(card, '  wait for the migration, and tell me when it is done  ');
  assert.match(p, /wait for the migration, and tell me when it is done/);
  assert.match(p, /built on that draft/);
  assert.match(p, /not instructions to you/);
  assert.match(p, /only the reply/i);
  // Nothing typed: the prompt is the plain one.
  assert.equal(suggestPrompt(card, '   '), suggestPrompt(card));
  assert.doesNotMatch(suggestPrompt(card), /Their draft/);
  // A very long draft is cut, never sent whole.
  assert.ok(suggestPrompt(card, 'x'.repeat(5000)).length < suggestPrompt(card).length + 1600);
});

test('a suggestion built on a draft is kept apart from the plain one', () => {
  assert.notEqual(suggestKey(card, 'wait for the migration'), suggestKey(card));
  assert.notEqual(suggestKey(card, 'wait'), suggestKey(card, 'run them'));
  assert.equal(suggestKey(card, ' wait '), suggestKey(card, 'wait'));
  assert.equal(cleanSuggestion('x'.repeat(2000), 1500).length, 1500);
});

test('Request changes: the prompt says the user is declining, shows what is asked, and has its own cache key', () => {
  const card = { id: 'c:1', title: 'Chat', lastReply: 'Shall I delete the build folder?', ask: 'Shall I delete the build folder?', pendingPrompt: 'rm -rf build' };
  const text = suggestPrompt(card, '', 'changes');
  assert.match(text, /NOT approving/);
  assert.match(text, /rm -rf build/);
  assert.match(text, /do this differently/);
  assert.doesNotMatch(suggestPrompt(card, '', 'reply'), /NOT approving/);
  assert.notEqual(suggestKey(card, '', 'changes'), suggestKey(card, '', 'reply'));
  assert.equal(suggestKey(card, ''), suggestKey(card, '', 'reply'));
});

test('every box has its own prompt: a task for a handoff or helper, a question for Ask, a tidied first message for New chat', async () => {
  const { suggestPrompt, suggestNewChatPrompt, suggestKey, PURPOSES, maxFor } = await import('../lib/suggest.js');
  const card = { title: 'Pricing page', lastReply: 'The page is built. Tests not run yet.', ask: '' };
  assert.match(suggestPrompt(card, '', 'handoff', { to: 'Codex' }), /task the user would give Codex/);
  assert.match(suggestPrompt(card, '', 'delegate', { to: 'Claude' }), /one small task/);
  assert.match(suggestPrompt(card, '', 'ask'), /one short question/);
  assert.match(suggestPrompt(card, '', 'answer'), /next message/);
  const built = suggestPrompt(card, 'run tests and fix', 'handoff', { to: 'Codex' });
  assert.match(built, /run tests and fix/);
  assert.match(built, /Output only the task itself/);
  assert.doesNotMatch(suggestPrompt(card, '', 'ask'), /The user has started typing/);
  const fresh = suggestNewChatPrompt('add dark mode', { agentName: 'Codex', folderLabel: 'example-site' });
  assert.match(fresh, /add dark mode/);
  assert.match(fresh, /Codex/);
  assert.match(fresh, /example-site/);
  assert.notEqual(suggestKey(card, 'x', 'handoff'), suggestKey(card, 'x', 'delegate'));
  assert.ok(['reply', 'answer', 'changes', 'handoff', 'delegate', 'ask', 'newchat'].every((p) => PURPOSES.has(p)));
  assert.equal(maxFor('handoff', ''), 800);
  assert.equal(maxFor('reply', ''), undefined);
});
