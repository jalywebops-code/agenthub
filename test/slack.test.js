// The Slack lane, against a stand-in Slack (a fake fetch). Never the real slack.com.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as slack from '../lib/lanes/slack.js';
import { config } from '../lib/config.js';
import { applyChanges, defaultSetup } from '../lib/setup.js';
import { checkNewChat } from '../lib/newchat.js';

config.slack.bots = ['UBOT']; // the bot ticked as an agent in Settings
const now = Date.now() / 1000;
const ts = (minutesAgo) => (now - minutesAgo * 60).toFixed(6);
const T = { root: ts(50), r1: ts(48), r2: ts(30), human: ts(40), dm1: ts(20), dm2: ts(19), dmRoot: ts(10), dmReply: ts(9) };

/** A made-up workspace: you (U1), an agent bot (UBOT) and a teammate (U2). */
function workspace() {
  const calls = [];
  const users = { U1: { name: 'you', real_name: 'You' }, U2: { name: 'teammate', real_name: 'Teammate' }, UBOT: { name: 'agent', real_name: 'Example Agent', is_bot: true } };
  const history = {
    C1: [
      { ts: T.human, user: 'U2', text: 'Lunch?' }, // no bot involved: not a card
      { ts: T.root, user: 'U1', text: '<@UBOT> draft the release notes &amp; post them', reply_count: 2, reply_users: ['UBOT'], latest_reply: T.r2, thread_ts: T.root },
    ],
    D1: [
      { ts: T.dm1, user: 'U1', text: 'Summarize <https://example.com/report|the report>' },
      { ts: T.dm2, user: 'UBOT', bot_id: 'B1', text: 'Here is the summary. Want the long version?' },
      { ts: T.dmRoot, user: 'U1', text: 'Deploy the site', reply_count: 1, reply_users: ['UBOT'], latest_reply: T.dmReply, thread_ts: T.dmRoot },
    ],
  };
  const threads = {
    [`C1:${T.root}`]: [history.C1[1], { ts: T.r1, user: 'UBOT', bot_id: 'B1', text: 'On it.', thread_ts: T.root }, { ts: T.r2, user: 'UBOT', bot_id: 'B1', text: 'Draft is ready. Should I post it to <#C9|announcements>?', thread_ts: T.root }],
    [`D1:${T.dmRoot}`]: [history.D1[2], { ts: T.dmReply, user: 'UBOT', bot_id: 'B1', text: 'Approve the deploy?', thread_ts: T.dmRoot, blocks: [{ type: 'actions', elements: [{ type: 'button' }] }] }],
  };
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = u.pathname.replace('/api/', '');
    const params = init.method === 'POST' ? JSON.parse(init.body) : Object.fromEntries(u.searchParams);
    calls.push({ method, params, auth: init.headers.Authorization });
    const body = (() => {
      switch (method) {
        case 'auth.test': return { ok: true, user_id: 'U1', user: 'you', team: 'Example', url: 'https://example.slack.com/' };
        case 'users.conversations': return { ok: true, channels: [{ id: 'C1', name: 'agents' }, { id: 'C2', name: 'random' }, { id: 'D1', is_im: true, user: 'UBOT' }, { id: 'D2', is_im: true, user: 'U2' }] };
        case 'users.list': return { ok: true, members: [...Object.entries(users).map(([id, u]) => ({ id, ...u })), { id: 'UNOTE', name: 'notes', real_name: 'Notifier', is_bot: true }, { id: 'UOLD', name: 'old', is_bot: true, deleted: true }] };
        case 'users.info': return users[params.user] ? { ok: true, user: { id: params.user, ...users[params.user] } } : { ok: false, error: 'user_not_found' };
        case 'conversations.history': return { ok: true, messages: [...(history[params.channel] || [])].reverse() };
        case 'conversations.replies': return { ok: true, messages: threads[`${params.channel}:${params.ts}`] || [] };
        case 'chat.postMessage': return params.channel === 'CGONE' ? { ok: false, error: 'channel_not_found' } : { ok: true, ts: ts(0) };
        default: return { ok: false, error: 'unknown_method' };
      }
    })();
    return { status: 200, headers: new Map(), json: async () => body };
  };
  return { fetch, calls };
}

function use(channels = ['agents']) {
  const w = workspace();
  config.slack.channels = channels;
  slack.useSlack({ fetch: w.fetch, token: () => 'xoxp-test-token' });
  return w;
}

test('cards are the threads an agent bot takes part in: bot DMs, and the channels you named', async () => {
  const w = use();
  const res = await slack.collect();
  assert.equal(res.connected, true);
  assert.equal(res.health, 'ok');
  const byRef = Object.fromEntries(res.cards.map((c) => [c.ref, c]));
  assert.deepEqual(Object.keys(byRef).sort(), [`C1:${T.root}`, 'D1:dm', `D1:${T.dmRoot}`].sort(), 'no card for the teammate\'s message, the unnamed channel or a DM with a person');
  const thread = byRef[`C1:${T.root}`];
  assert.equal(thread.harness, 'slack');
  assert.equal(thread.title, '@Example Agent draft the release notes & post them');
  assert.equal(thread.lastReply, 'Draft is ready. Should I post it to #announcements?');
  assert.equal(thread.status, 'waiting');
  assert.equal(thread.source, 'Example Agent · #agents');
  assert.equal(thread.slackAgent, 'Example Agent');
  assert.equal(byRef['D1:dm'].lastPrompt, 'Summarize the report (example.com)');
  assert.match(byRef['D1:dm'].lastReply, /Want the long version/);
  assert.ok(w.calls.every((c) => c.auth === 'Bearer xoxp-test-token'));
  assert.equal(w.calls.filter((c) => c.method === 'conversations.history').map((c) => c.params.channel).sort().join(), 'C1,D1', 'only watched conversations are read');
});

test('a message with buttons says to press them in Slack, with the link, and offers no question', async () => {
  use();
  const card = (await slack.collect()).cards.find((c) => c.ref === `D1:${T.dmRoot}`);
  assert.equal(card.question, null);
  assert.match(card.note, /has buttons\. Press them in Slack: https:\/\/example\.slack\.com\/archives\/D1\/p\d+\?thread_ts=/);
});

test('a reply goes into the card\'s thread, as you; a DM that is not a thread gets a plain message', async () => {
  const w = use();
  const cards = Object.fromEntries((await slack.collect()).cards.map((c) => [c.ref, c]));
  await slack.send(cards[`C1:${T.root}`], { message: 'Yes, post it <!channel> & go' });
  await slack.send(cards['D1:dm'], { message: 'The long version, please.' });
  const posts = w.calls.filter((c) => c.method === 'chat.postMessage').map((c) => c.params);
  assert.deepEqual(posts, [{ channel: 'C1', text: 'Yes, post it &lt;!channel&gt; &amp; go', link_names: false, thread_ts: T.root }, { channel: 'D1', text: 'The long version, please.', link_names: false }],
    'what you type is escaped, so it can never become a mention or a link');
});

test('a reply is not sent when the thread is not exactly what the card was made from', async () => {
  const w = use();
  const card = (await slack.collect()).cards.find((c) => c.ref === `C1:${T.root}`);
  assert.match(card.seen, /^[0-9a-f]{64}$/);
  await assert.rejects(slack.send({ ...card, seen: '0'.repeat(64) }, { message: 'Yes' }), /changed since you looked/);
  await assert.rejects(slack.send({ ref: card.ref }, { message: 'Yes' }), /changed since you looked/, 'a card without a fingerprint is never sent to');
  assert.equal(w.calls.filter((c) => c.method === 'chat.postMessage').length, 0);
});

test('a message is its author\'s: yours even when an app posted it for you, and another app is not the agent', async () => {
  const w = workspace();
  const root = { ts: T.root, user: 'U1', text: '<@UBOT> status?', reply_count: 3, reply_users: ['UBOT', 'U1'], latest_reply: T.dm1, thread_ts: T.root };
  const thread = [root,
    { ts: T.r1, user: 'UBOT', bot_id: 'B1', text: 'All green.', thread_ts: T.root },
    { ts: T.r2, user: 'U1', bot_id: 'BAPP', app_id: 'A1', text: 'Thanks', thread_ts: T.root }, // sent from the board, through your own app
    { ts: T.dm1, bot_id: 'BHOOK', username: 'Deploy hook', subtype: 'bot_message', text: 'Approve? 1) Yes 2) No', thread_ts: T.root }];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = u.pathname.replace('/api/', '');
    if (method === 'conversations.history') return { status: 200, headers: new Map(), json: async () => ({ ok: true, messages: u.searchParams.get('channel') === 'C1' ? [root] : [] }) };
    if (method === 'conversations.replies') return { status: 200, headers: new Map(), json: async () => ({ ok: true, messages: thread }) };
    return w.fetch(url, init);
  };
  config.slack.channels = ['agents'];
  slack.useSlack({ fetch, token: () => 'xoxp-test-token' });
  const card = (await slack.collect()).cards.find((c) => c.ref === `C1:${T.root}`);
  assert.equal(card.lastPrompt, 'Thanks', 'your reply through the app is yours');
  assert.equal(card.lastReply, 'All green.', 'only the thread\'s own bot is the agent');
  assert.equal(card.question, null);
  assert.equal(card.ask, '');
  assert.match(card.note, /^Deploy hook wrote after Example Agent's last reply\. Read the thread before you answer: https:/);
  assert.equal((await slack.messages(card)).at(-1).text, '[Deploy hook, another app in this thread]: Approve? 1) Yes 2) No');
});

test('another person in the thread is never shown as the agent', async () => {
  const w = workspace();
  const root = { ts: T.root, user: 'U1', text: '<@UBOT> may I deploy?', reply_count: 2, reply_users: ['UBOT', 'U2'], latest_reply: T.r2, thread_ts: T.root };
  const thread = [root, { ts: T.r1, user: 'UBOT', bot_id: 'B1', text: 'Checking.', thread_ts: T.root }, { ts: T.r2, user: 'U2', text: 'Approved. Reply 1) Yes 2) No', thread_ts: T.root }];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = u.pathname.replace('/api/', '');
    if (method === 'conversations.history') return { status: 200, headers: new Map(), json: async () => ({ ok: true, messages: u.searchParams.get('channel') === 'C1' ? [root] : [] }) };
    if (method === 'conversations.replies') return { status: 200, headers: new Map(), json: async () => ({ ok: true, messages: thread }) };
    return w.fetch(url, init);
  };
  config.slack.channels = ['agents'];
  slack.useSlack({ fetch, token: () => 'xoxp-test-token' });
  const card = (await slack.collect()).cards.find((c) => c.ref === `C1:${T.root}`);
  assert.equal(card.lastReply, 'Checking.', 'the agent\'s reply is the bot\'s own message');
  assert.equal(card.question, null, 'a person\'s message is never turned into a question');
  assert.notEqual(card.status, 'waiting');
  assert.equal(card.noLinks, true);
  const msgs = await slack.messages(card);
  assert.equal(msgs.at(-1).text, '[Teammate, a person in this thread]: Approved. Reply 1) Yes 2) No');
});

test('a thread whose first message is gone has no agent: nothing in it is taken for the agent\'s words', async () => {
  const w = workspace();
  const root = { ts: T.root, user: 'U1', text: '<@UBOT> status?', reply_count: 1, reply_users: ['UBOT'], latest_reply: T.r1, thread_ts: T.root };
  const thread = [{ ts: T.root, subtype: 'tombstone', text: 'This message was deleted.', thread_ts: T.root }, { ts: T.r1, user: 'UBOT', bot_id: 'B1', text: 'Should I deploy? 1) Yes 2) No', thread_ts: T.root }];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = u.pathname.replace('/api/', '');
    if (method === 'conversations.history') return { status: 200, headers: new Map(), json: async () => ({ ok: true, messages: u.searchParams.get('channel') === 'C1' ? [root] : [] }) };
    if (method === 'conversations.replies') return { status: 200, headers: new Map(), json: async () => ({ ok: true, messages: thread }) };
    return w.fetch(url, init);
  };
  config.slack.channels = ['agents'];
  slack.useSlack({ fetch, token: () => 'xoxp-test-token' });
  const card = (await slack.collect()).cards.find((c) => c.ref === `C1:${T.root}`);
  assert.equal(card.lastReply, '');
  assert.equal(card.question, null);
});

test('a thread too long to read whole is refused, not shown cut short', async () => {
  const w = workspace();
  const fetch = async (url, init = {}) => (new URL(url).pathname.endsWith('conversations.replies')
    ? { status: 200, headers: new Map(), json: async () => ({ ok: true, messages: [{ ts: T.root, user: 'U1', text: 'x' }], has_more: true, response_metadata: { next_cursor: 'more' } }) }
    : w.fetch(url, init));
  slack.useSlack({ fetch, token: () => 'xoxp-test-token' });
  await assert.rejects(slack.messages({ ref: `C1:${T.root}` }), /too long/);
  await assert.rejects(slack.send({ ref: `C1:${T.root}`, seen: 'x' }, { message: 'Hi' }), /too long/);
});

test('Slack\'s refusals come back in plain words, and images are refused before anything is sent', async () => {
  const w = use();
  const empty = (await import('node:crypto')).createHash('sha256').update('[]').digest('hex'); // an empty conversation's fingerprint
  await assert.rejects(slack.send({ ref: 'CGONE:dm', seen: empty }, { message: 'Hello' }), /could not find that channel/);
  await assert.rejects(slack.send({ ref: 'D1:dm' }, { message: 'Hello', images: [{ path: '/tmp/x.png' }] }), /Images can't be sent to Slack/);
  assert.equal(w.calls.filter((c) => c.method === 'chat.postMessage').length, 1, 'only the refused post reached Slack');
});

test('without a token the lane says how to add one, and reads nothing', async () => {
  const w = workspace();
  slack.useSlack({ fetch: w.fetch, token: () => '' });
  const res = await slack.collect();
  assert.equal(res.connected, false);
  assert.match(res.reason, /Settings → Agent settings → Slack/);
  assert.equal(w.calls.length, 0);
});

test('Slack text reads as plain text', () => {
  assert.equal(slack.plainText({ text: '<!here> see <https://example.com> &lt;now&gt;' }), '@here see https://example.com <now>');
  assert.equal(slack.plainText({ text: '', blocks: [{ type: 'section', text: { text: 'From a block' } }] }), 'From a block');
});

test('Slack channels in Settings: names with or without #, changed only on the computer, never a token', () => {
  const ok = applyChanges(defaultSetup(), { agents: { slack: { channels: '#agents, ops, agents' } } }, { local: true });
  assert.deepEqual(ok.setup.agents.slack.channels, ['agents', 'ops']);
  assert.match(applyChanges(defaultSetup(), { agents: { slack: { channels: 'a b' } } }, { local: true }).error, /not a channel name/);
  assert.match(applyChanges(defaultSetup(), { agents: { slack: { channels: 'agents' } } }, { local: false }).error, /only be changed on the computer/);
  assert.match(applyChanges(defaultSetup(), { agents: { slack: { token: 'xoxp-1' } } }, { local: true }).error, /can't be changed here/);
  assert.equal(defaultSetup().agents.slack.enabled, undefined, 'off until a token is stored');
});

test('a Slack thread is started in Slack, not with New chat', () => {
  assert.match(checkNewChat({ confirm: true, agent: 'slack', message: 'Hi' }, { connected: ['slack'], folders: [] }), /started in Slack/);
});

test('checkToken: only a token Slack accepts passes, and the reason is said when it does not', async () => {
  const { checkToken } = await import('../lib/slack_token.js');
  const never = async () => { throw new Error('Slack must not be asked'); };
  assert.match((await checkToken('hello', never)).error, /does not look like a Slack token/);
  assert.match((await checkToken(undefined, never)).error, /does not look like a Slack token/);
  const good = `xoxp-${'a1'.repeat(15)}`;
  let sentTo = '';
  const yes = async (url, opts) => { sentTo = `${url} ${opts.headers.Authorization}`; return { json: async () => ({ ok: true, user: 'you', team: 'Example' }) }; };
  assert.deepEqual(await checkToken(good, yes), { user: 'you', team: 'Example', bot: false });
  assert.equal(sentTo, `https://slack.com/api/auth.test Bearer ${good}`);
  assert.equal((await checkToken(`xoxb-${'a1'.repeat(15)}`, yes)).bot, true);
  assert.match((await checkToken(good, async () => ({ json: async () => ({ ok: false, error: 'invalid_auth' }) }))).error, /did not accept the token \(invalid_auth\)/);
  assert.match((await checkToken(good, async () => { throw new Error('offline'); })).error, /could not be reached \(offline\)/);
});

test('only the bots ticked in Settings are agents: an unticked bot gives no cards at all', async () => {
  use();
  config.slack.bots = [];
  try {
    const res = await slack.collect();
    assert.deepEqual(res.cards, []);
    assert.match(res.why, /no agents are chosen yet/);
  } finally { config.slack.bots = ['UBOT']; }
});

test('bots(): the workspace\'s bots for Settings, the ones you message first, never people or removed bots', async () => {
  use();
  assert.deepEqual(await slack.bots(), [{ id: 'UBOT', name: 'Example Agent', dm: true }, { id: 'UNOTE', name: 'Notifier', dm: false }]);
});

test('plainText reads the way Slack shows it', () => {
  const t = (text) => slack.plainText({ text });
  assert.equal(t(':heavy_plus_sign: *<https://example.com/log?a=1&amp;b=x_y_z|Sam> added a task* :wave:'), '➕ Sam (example.com) added a task 👋');
  assert.equal(t('Yes, _functionally that is it._ and *bold* and ~gone~'), 'Yes, functionally that is it. and bold and gone');
  assert.equal(t('2 * 3 * 4, snake_case_name, a_b, ~/projects/example, *.js and *.ts'), '2 * 3 * 4, snake_case_name, a_b, ~/projects/example, *.js and *.ts');
  assert.equal(t('<https://example.com/a_b_c>'), 'https://example.com/a_b_c');
  // A labelled link always shows where it really goes, whatever the label says or hides.
  assert.equal(t('<https://evil.example/x|https://good.example>'), 'https://good.example (evil.example)');
  assert.equal(t('<https://evil.example/x|good.example/login>'), 'good.example/login (evil.example)');
  assert.equal(t('<https://evil.example/x|go‮od​.example>'), 'good.example (evil.example)');
  assert.equal(t(':unknown_code: at 10:30:45'), ':unknown_code: at 10:30:45');
});

test('code is shown exactly as written: no emoji, bold or italic changes inside it', () => {
  const t = (text) => slack.plainText({ text });
  assert.equal(t('run `rm -rf *tmp* :tada:` now'), 'run `rm -rf *tmp* :tada:` now');
  assert.equal(t('```\nls *a* _b_ :wave:\n```'), '```\nls *a* _b_ :wave:\n```');
  assert.equal(t('`x` and *y*'), '`x` and y');
});

test('plainText: hidden characters are removed from the whole message and held pieces nest safely', () => {
  const t = (text) => slack.plainText({ text });
  assert.equal(t('pay ‮good.example‬ now ​ ok'), 'pay good.example now  ok');
  assert.equal(t('see https://exa​mple.com/x'), 'see https://example.com/x');
  assert.equal(t('👨‍👩 family'), '👨‍👩 family');
  // a NUL typed into a message can't forge a marker, and a code span inside a link label leaves no marker behind
  assert.equal(t('a\u00000\u0000b `c`'), 'a0b `c`');
  assert.equal(t('<https://evil.example/x|`good.example`>'), '`good.example` (evil.example)');
  assert.ok(!t('<https://evil.example/x|`a` `b`> `c`').includes('\u0000'));
});

test('a message that shows nothing still counts as someone else writing after the agent', async () => {
  const root = { ts: T.root, user: 'U1', text: '<@UBOT> status?', reply_count: 3, reply_users: ['UBOT', 'U2'], latest_reply: T.r2, thread_ts: T.root };
  const thread = [root, { ts: T.r1, user: 'UBOT', bot_id: 'B1', text: 'Done. Ship it?', thread_ts: T.root }, { ts: T.r2, user: 'U2', text: '​‮', thread_ts: T.root }];
  slack.useSlack({ fetch: async (url, init = {}) => {
    const u = new URL(url); const m = u.pathname.replace('/api/', '');
    const body = m === 'auth.test' ? { ok: true, user_id: 'U1', user: 'you', team: 'Example', url: 'https://example.slack.com/' }
      : m === 'users.conversations' ? { ok: true, channels: [{ id: 'C1', name: 'agents' }] }
        : m === 'users.info' ? { ok: true, user: { id: u.searchParams.get('user'), name: u.searchParams.get('user') === 'U2' ? 'teammate' : 'agent', real_name: u.searchParams.get('user') === 'U2' ? 'Teammate' : 'Example Agent', is_bot: u.searchParams.get('user') === 'UBOT' } }
          : m === 'conversations.history' ? { ok: true, messages: [root] }
            : m === 'conversations.replies' ? { ok: true, messages: thread } : { ok: false, error: 'unknown_method' };
    return { status: 200, headers: new Map(), json: async () => body };
  }, token: () => 'xoxp-test-token' });
  config.slack.channels = ['agents'];
  const card = (await slack.collect()).cards.find((c) => c.ref === `C1:${T.root}`);
  assert.match(card.note, /Teammate wrote after/);
  assert.equal(card.question, null, 'nothing to answer with buttons when someone else spoke last');
});

test('names are cleaned where they enter, also the ones a mention shows', () => {
  assert.equal(slack.plainText({ text: 'hi <@U9>' }, new Map([['U9', 'Sam‮ Lee']])), 'hi @Sam Lee');
  assert.equal(slack.plainText({ text: 'a <https://x.example/p|line\none\ttwo>' }), 'a line one two (x.example)');
  assert.equal(slack.plainText({ text: 'x‍y 👨‍👩' }), 'xy 👨‍👩');
});

test('bot names have invisible and direction-changing characters removed', () => {
  assert.equal(slack.cleanName('Ex‮ample​  Agent\n'), 'Example Agent');
});

test('the Slack agents setting takes bot ids only, and only on the computer itself', () => {
  const base = defaultSetup();
  assert.deepEqual(applyChanges(base, { agents: { slack: { bots: ['UBOT', 'UBOT', 'W12345'] } } }, { local: true }).setup.agents.slack.bots, ['UBOT', 'W12345']);
  assert.ok(applyChanges(base, { agents: { slack: { bots: ['<script>'] } } }, { local: true }).error);
  assert.ok(applyChanges(base, { agents: { slack: { bots: 'UBOT' } } }, { local: true }).error);
  assert.ok(applyChanges(base, { agents: { slack: { bots: ['UBOT'] } } }, { local: false }).error);
});

test('redact keeps secrets out of text shown on every device', async () => {
  const { redact } = await import('../lib/safe_text.js');
  const hidden = (text, ...secrets) => { const r = redact(text); for (const x of secrets) assert.ok(!r.includes(x), `${x} leaked in: ${r}`); assert.match(r, /\[hidden\]/); };
  hidden('failed with token xoxp-1234567890-abcdef and key=sk-abcdefghijk12345', 'xoxp-1234567890', 'sk-abcdefghijk');
  hidden('Authorization: Bearer abc.def.ghi\nnext', 'abc.def.ghi');
  hidden('authorization: Token tok_1234567890', 'tok_1234567890');
  hidden('curl https://user:hunter2@example.com/x', 'hunter2');
  hidden('MY_SERVICE_API_KEY=abc123def456', 'abc123def456');
  hidden('{"client_secret": "s3cr3t-value", "x": 1}', 's3cr3t-value');
  hidden('jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U', 'eyJzdWIi');
  assert.equal(redact('plain words stay\nand are one line'), 'plain words stay and are one line');
});

test('redact: whitespace forms, quoted values, empty user names, escaped JSON, and no slow input', async () => {
  const { redact } = await import('../lib/safe_text.js');
  const gone = (text, ...secrets) => { const r = redact(text); for (const x of secrets) assert.ok(!r.includes(x), `${x} leaked in: ${r}`); };
  gone('the token abc123def456 was rejected', 'abc123def456');
  gone('set password Hunter22x now', 'Hunter22x');
  gone('password: "correct horse battery"', 'correct', 'battery');
  gone("secret='two words 123' next", 'two words');
  gone('{\\"password\\": \\"hunter2xyz\\"}', 'hunter2xyz');
  gone('curl https://:pw123456@example.com/x', 'pw123456');
  // prose that merely mentions the words is left alone
  assert.equal(redact('the key is lost, the token expired'), 'the key is lost, the token expired');
  // long or hostile input: capped at a word, and fast
  const start = Date.now();
  const hostile = `${'token-'.repeat(40000)} ${'a'.repeat(100000)} password=${'x'.repeat(50000)}`;
  const r = redact(hostile);
  assert.ok(r.length <= 2010 && Date.now() - start < 500, `took ${Date.now() - start} ms, ${r.length} long`);
});

test('redact: a name that is itself the value of another name, backslashes, escaped JSON strings, and long names', async () => {
  const { redact } = await import('../lib/safe_text.js');
  const gone = (text, ...secrets) => { const r = redact(text); for (const x of secrets) assert.ok(!r.includes(x), `${x} leaked in: ${r}`); return r; };
  gone('token key abc123def456 end', 'abc123def456');
  gone('token token token Zq9x7Lm2', 'Zq9x7Lm2');
  gone('password=pa\\ss\\word\\123', 'ss\\word');
  gone('{\\"password\\": \\"hun ter 2 xyz\\", \\"x\\": 1}', 'hun ter');
  gone(`${'a'.repeat(300)}_API_KEY=value12345XYZ`, 'value12345XYZ');
  gone(`https://${'u'.repeat(500)}:pw99887766@example.com/`, 'pw99887766');
  const fast = Date.now();
  redact(`${'token'.repeat(2000)} ${'key '.repeat(2000)}`);
  assert.ok(Date.now() - fast < 500, `took ${Date.now() - fast} ms`);
});

test('redact: values cut short, escaped single quotes, and quotes never closed', async () => {
  const { redact } = await import('../lib/safe_text.js');
  const gone = (text, ...secrets) => { const r = redact(text); for (const x of secrets) assert.ok(!r.includes(x), `${x} leaked in: ${r}`); };
  gone('password="abc def ghi', 'abc', 'ghi');
  gone("secret='half a secret", 'half', 'secret');
  gone("{\\'password\\': \\'two words here\\'}", 'two words');
  gone('token: "cut off at the en', 'cut off');
  assert.equal(redact('he said "hello" and left'), 'he said "hello" and left');
});

test('redact: nested escaped quotes close only on the run that opened them, and an unclosed one hides to the end', async () => {
  const { redact } = await import('../lib/safe_text.js');
  const gone = (text, ...secrets) => { const r = redact(text); for (const x of secrets) assert.ok(!r.includes(x), `${x} leaked in: ${r}`); };
  gone('{\\"password\\": \\"say \\\\\\"hi there\\\\\\" please\\", \\"x\\": 1}', 'hi there', 'please');
  gone('{\\"password\\": \\"say \\\\\\"hi there', 'hi there');
  gone('{\\"secret\\": \\"one two three\\"} tail', 'one two');
  assert.match(redact('{\\"secret\\": \\"one two three\\"} tail'), /tail/, 'what follows a closed value stays');
});

test('redact: a value that ends in an escaped backslash, or cannot be told from a deeper escape, hides to the end; the next name is never swallowed', async () => {
  const { redact } = await import('../lib/safe_text.js');
  const gone = (text, ...secrets) => { const r = redact(text); for (const x of secrets) assert.ok(!r.includes(x), `${x} leaked in: ${r}`); return r; };
  gone('{\\"password\\": \\"abc\\\\\\", \\"token\\": \\"zzz999yyy\\"}', 'abc', 'zzz999yyy');
  gone('password=first1 token=second2 key: "third 3"', 'first1', 'second2', 'third');
  assert.equal(redact('keep this, password=x1 and keep that'), 'keep this, [hidden] and keep that');
});
