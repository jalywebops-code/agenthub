import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { buildIcons } from '../lib/icons.js';
import { defaultSetup } from '../lib/setup.js';
import { boot } from './helpers/server.js';

test('the board uses a local PNG when the app is absent, then prefers a configured icon even if older', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agenthub-icons-'));
  const dir = path.join(home, 'cache');
  const local = path.join(home, '.local/share/agenthub/icons');
  await fs.mkdir(local, { recursive: true });
  const icons = { claude: path.join(home, 'custom.png'), codex: path.join(home, 'missing.png') };
  await fs.copyFile('public/brand/favicon-32.png', path.join(local, 'claude.png'));
  const build = () => buildIcons({ icons, dir, home });
  const first = await build();
  assert.deepEqual([...first.keys()], ['claude']);
  const before = await fs.readFile(first.get('claude'));
  await fs.copyFile('public/brand/wordmark.png', icons.claude);
  await fs.utimes(icons.claude, 1, 1);
  const second = await build();
  assert.notDeepEqual(await fs.readFile(second.get('claude')), before);
  const noSource = await buildIcons({ icons: { claude: icons.codex }, dir, home: dir });
  assert.equal(noSource.has('claude'), false, 'a stale cached icon is never served');
});

test('the first request for a local icon works while a fresh board is starting', async (t) => {
  const off = { enabled: false };
  const server = await boot({
    setup: {
      agents: { hermes: off, openclaw: off, codex: off, claude: [{ ...defaultSetup().agents.claude[0], ...off }] },
      icons: { opencode: path.resolve('public/brand/favicon-32.png'), deepseek: path.resolve('public/brand/icon-192.png') },
      usage: { rings: false },
    },
  });
  t.after(server.stop);
  for (const key of ['deepseek', 'opencode']) {
    const response = await fetch(`${server.base}/icons/${key}.png`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.equal(Buffer.from(await response.arrayBuffer()).readUInt32BE(), 0x89504e47);
  }
  assert.equal((await fetch(server.base + '/icons/unknown.png')).status, 404);
});
