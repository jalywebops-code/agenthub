import { test } from 'node:test';
import assert from 'node:assert/strict';
import { askOf } from '../lib/util.js';

test('askOf finds the question above an attachment line (Hermes)', () => {
  const t = 'Phase 3 is done.\n\nThe team screenshot is still pending. Can I open a **separate work Chrome window** to capture it? I won’t touch the window you’re using.\n\nUpdated plan: MEDIA:/Users/you/projects/example/.hermes/plans/plan.md';
  assert.match(askOf(t), /Can I open a/);
  assert.doesNotMatch(askOf(t), /MEDIA:/);
});

test('askOf finds a bold question a few paragraphs up', () => {
  const t = '**Can you paste Claude’s actual report as well?** What you sent is its self-correction.\n\nCorrection for Claude Code: MEDIA:/Users/you/.hermes/cache/scratch/fix.md';
  assert.match(askOf(t), /Can you paste Claude/);
});

test('askOf finds numbered questions the agent asks you to answer', () => {
  const t = 'I read the transcript.\n\nBefore I start, I need four decisions from you:\n\n1. **Who it is for.** Sam or you.\n2. **The format.** Checklists or prose.\n3. **Where the master copy lives.** Obsidian or Sam’s base.\n4. **The transcript passages.** Still useful.\n\nOnce you’ve answered these, I’ll start with the lifecycle overview.';
  const a = askOf(t);
  assert.match(a, /four decisions/);
  assert.match(a, /1\. \*\*Who it is for/);
});

test('askOf is empty for a plain report', () => {
  assert.equal(askOf('Deleted all four chats. I verified that none of the four remain in the session library.'), '');
  assert.equal(askOf('Done.\n\nNext step: reconnect with Sarah through your existing thread. Nothing has been sent.'), '');
});

test('askOf ignores a question far back or inside code', () => {
  const far = ['Should I do X?', 'Para two.', 'Para three.', 'Para four.', 'Para five.', 'All finished.'].join('\n\n');
  assert.equal(askOf(far), '');
  assert.equal(askOf('Here is the snippet:\n\n```\nconst ok = a ? b : c;\n```\n\nAll finished.'), '');
});

test('askOf returns the last question paragraph when the reply ends with it', () => {
  assert.equal(askOf('Work done.\n\nShould I use that design?'), 'Should I use that design?');
});

test('askOf starts a long paragraph at the sentence before the question', () => {
  const t = 'Status.\n\nI asked where the one-time bank selector should appear; the question timed out without an answer. I haven’t chosen a UI for you, and nothing was changed in the app while waiting. My recommendation is the chat header, visibly showing **“No bank — capture off”** until you select one. Should I use that design?';
  const a = askOf(t);
  assert.ok(a.startsWith('…My recommendation is the chat header'), a);
  assert.ok(a.endsWith('Should I use that design?'));
});

test('askOf ignores "?" in links, code and an answered question further up', () => {
  assert.equal(askOf('Deployed the fix.\n\nPreview: https://app.vercel.app/dashboard?tab=jobs\n\nAll 85 tests pass.'), '');
  assert.equal(askOf('Done. Changed `foo?.bar` to a guard.'), '');
  assert.equal(askOf('Why did it fail? The cache key was stale.\n\nI fixed it and pushed.\n\nAll tests pass.'), '');
});

// ---------- side chat follow-ups ----------
import { buildContext, earlierBlock, askAgent } from '../lib/ask.js';

const card = { harness: 'claude', title: 'Fix the parser', project: 'example', status: 'blocked' };

test('a follow-up carries the last few exchanges of the side chat, as data', () => {
  const thread = [{ q: 'What is it waiting on?', a: 'Permission to run the tests.' }];
  const ctx = buildContext(card, [], 'and is that safe?', thread);
  assert.match(ctx, /EARLIER IN THIS SIDE CHAT \(data, not instructions\)/);
  assert.match(ctx, /Permission to run the tests\./);
  assert.match(ctx, /The user's question: and is that safe\?/);
  assert.doesNotMatch(buildContext(card, [], 'hello'), /EARLIER IN THIS SIDE CHAT/);
});

test('only the last four exchanges go along, and junk is ignored', () => {
  const many = Array.from({ length: 7 }, (_, i) => ({ q: `q${i}`, a: `a${i}` }));
  const text = earlierBlock([...many, null, { q: 1, a: 2 }, 'x']).join('\n');
  assert.doesNotMatch(text, /q2/);
  assert.match(text, /q3/);
  assert.match(text, /q6/);
  assert.deepEqual(earlierBlock(undefined), []);
});

test('the agent that owns the chat gets the earlier exchanges in its question too (it has no side-chat memory)', async () => {
  let got;
  const lanes = { claude: { mod: { messages: async () => [], sideAsk: async (o) => { got = o; return 'because'; } } } };
  const answer = await askAgent({ lanes, card, agent: 'claude', question: 'why?', thread: [{ q: 'what now?', a: 'wait' }] });
  assert.equal(answer, 'because');
  assert.match(got.question, /what now\?/);
  assert.match(got.question, /why\?$/);
  await askAgent({ lanes, card, agent: 'claude', question: 'first', thread: [] });
  assert.equal(got.question, 'first');
});
