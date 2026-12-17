// A review gate for server-side network changes. Scan source without contacting any of these hosts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

// Origins are scoped to their file. The second group consists of links, example addresses and UI text.
const origins = {
  'lib/usage.js': ['https://api.anthropic.com'],
  'lib/lanes/slack.js': ['https://slack.com'],
  'lib/slack_token.js': ['https://slack.com'],

  'lib/welcome.js': ['https://code.claude.com', 'https://developers.openai.com', 'https://hermes-agent.nousresearch.com', 'https://docs.openclaw.ai', 'https://dev.meta.ai'],
  'lib/promote.js': ['https://github.com'],
  'lib/promotion-runner.js': ['https://github.com', 'http://127.0.0.1:${port}'],
  'lib/notify.js': ['http://100.64.0.5:2586'],
  'lib/agent_test.js': ['http://127.0.0.1:9119'],
  'lib/board.js': ['http://localhost:4321'],
  'lib/setup.js': ['http://127.0.0.1:9119', 'http://${m[1]}:${m[2]}'],
  'lib/demo.js': ['http://${host}'],
  'lib/preview.js': ['http://127.0.0.1:${proxy.address().port}'],
  'server.js': ['http://board', 'http://localhost:${port}', 'http://${tailscaleDns || addr}:${port}', 'http://${addr}:${port}',
    'http://${addr}:${config.port}', 'http://localhost:${config.port}', 'http://${lan}:${config.port}', 'http://${ts}:${config.port}', 'http://${tailscaleDns}:${config.port}'],
};

// One entry per reviewed network operation, including those with no literal host. Adding another
// call to an existing sender still needs review. Previews, push and ntfy use user-selected endpoints.
const calls = {
  'lib/usage.js': ['fetch(USAGE_URL,'],
  // After a private install only. Loopback + the owner's pinned Tailscale HTTPS origin, no redirects or cookies.
  'lib/promotion-runner.js': ['fetch(url,'],
  'lib/slack_token.js': ["fetchFn('https://slack.com/api/auth.test',"],
  'lib/lanes/slack.js': ['fetch(...args)', 'fetchFn(url,'],
  'lib/lanes/hermes.js': ['fetch(`${config.hermes.baseUrl}/`,', 'fetch(`${config.hermes.baseUrl}${pathname}`,'],
  'lib/notify.js': ['fetchImpl(`${new URL(url).origin}/${topic}`,'],
  'lib/webpush.js': ['fetchImpl(sub.endpoint,'],
  'lib/preview.js': ["'node:dns/promises'", "'node:http'", "'node:net'", 'dns.lookup(host,', 'http.request({ host: ip,', 'net.connect(Number(m[2]), ip,'],
  'server.js': ["'node:http'", "'node:net'", "net.connect({ host: '127.0.0.1',"],
};

function unreviewed(file, source) {
  const found = [];
  for (const [origin] of source.matchAll(/\b(?:https?|wss?):\/\/(?:\$\{[^}`?]*\}|[^\s"'`/?#$])+/gi)) {
    if (!origins[file]?.includes(origin.replace(/\.$/, ''))) found.push(`${file} → ${origin}`);
  }
  const allowed = [...(calls[file] || [])];
  const imports = /(?<=(?:from|import|require)\s*\(?\s*)['"](?:node:)?(?:https?|http2|net|tls|dns(?:\/promises)?|dgram|undici|axios|node-fetch|ws)['"]/g;
  const clients = /\b(?:fetch(?:Fn|Impl)?|WebSocket|EventSource)\s*\(|\b(?:curl|wget)\b/g;
  const operations = /\b(?:https?|http2|net|tls|dns|requests|socket|urllib\.request)\.(?:request|get|post|lookup|resolve|connect|createConnection|urlopen)\s*\(/g;
  for (const match of [...source.matchAll(imports), ...source.matchAll(clients), ...source.matchAll(operations)]) {
    const i = allowed.findIndex((prefix) => source.startsWith(prefix, match.index));
    if (i === -1) found.push(`${file}:${source.slice(0, match.index).split('\n').length} ${match[0]}`);
    else allowed.splice(i, 1);
  }
  return found;
}

test('the guard catches a new host or network call even in a file already allowed to send', () => {
  assert.deepEqual(unreviewed('lib/usage.js', "const url = 'https://api.anthropic.com/api/oauth/usage';"), []);
  for (const line of [
    "const url = 'https://api.anthropic.com.example/usage';",
    "fetch('https://api.anthropic.com@example.com/path');",
    "const ws = new WebSocket('wss://new.example');",
    'await fetch(dynamicTarget);',
    'https.request(options);',
    "import { request } from 'node:https';",
    "execFile('curl', [destination]);",
    'requests.post(destination)',
  ]) assert.ok(unreviewed('lib/usage.js', line).length, line);
  assert.ok(unreviewed('lib/other.js', "const url = 'https://slack.com/api/';").length);
  assert.ok(unreviewed('lib/usage.js', 'fetch(USAGE_URL, options); fetch(USAGE_URL, options);').length);
});

function pushChanges(source) {
  const suffixes = ['googleapis.com', 'push.apple.com', 'mozilla.com', 'mozaws.net', 'windows.com'];
  const allowed = suffixes.map((host) => `/(^|\\.)${host.replaceAll('.', '\\.')}$/`);
  const list = /\bconst\s+PUSH_HOSTS\s*=\s*\[([\s\S]*?)\]\s*;/.exec(source);
  if (!list) return ['Review the new Web Push host check.'];
  return list[1].split(',').map((rule) => rule.trim()).filter((rule) => rule && !allowed.includes(rule));
}

test('Web Push also checks its host patterns, which are not literal URLs', () => {
  const source = fs.readFileSync(path.join(root, 'lib/webpush.js'), 'utf8');
  assert.deepEqual(pushChanges(source), []);
  const expanded = source.replace(/\bconst\s+PUSH_HOSTS\s*=\s*\[/, 'const PUSH_HOSTS = [/new\\.example$/, ');
  assert.ok(pushChanges(expanded).length, 'an additional push service must be reviewed');
});

test('outbound hosts and dynamic network calls in lib/ and server.js must be reviewed', () => {
  const files = ['server.js'];
  function collect(dir) {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) collect(file);
      else if (/\.(?:[cm]?[jt]s|py|sh)$/.test(file)) files.push(file);
    }
  }
  collect('lib');
  const found = files.flatMap((file) => unreviewed(file, fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(found, [], 'Review the destination and disclosure before allowing new outbound traffic.');
});
