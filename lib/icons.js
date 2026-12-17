// Agent icons come from installed apps or local PNGs. Keep them out of git so no logo is redistributed.
// App icons carry an empty margin (about 10% on macOS), so each one is trimmed to its artwork: every logo then fills
// the same square on the board.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { writeFileAtomic } from './atomic.js';
import { run } from './util.js';
import { decodePng, artBox } from './png.js';
import { IS_MAC } from './platform.js';

// Bumped when the way icons are made changes, so existing ones are made again once.
const ICON_VERSION = 'trimmed-1';

/** Convert one app icon to a 96px PNG trimmed to its artwork. */
async function makeIcon(source, out) {
  // Without macOS's sips, a PNG is used as it is; any other kind leaves the plain stand-in.
  if (!IS_MAC) {
    if (!/\.png$/i.test(source)) throw new Error('needs sips');
    await fs.copyFile(source, out);
    return;
  }
  const work = `${out}.work.png`;
  try {
    await run('/usr/bin/sips', ['-s', 'format', 'png', '-Z', '256', source, '--out', work], { timeoutMs: 15000 });
    const img = decodePng(await fs.readFile(work));
    const box = artBox(img);
    if (box.size < img.width) {
      await run('/usr/bin/sips', ['-c', String(box.size), String(box.size), '--cropOffset', String(box.y), String(box.x), work, '--out', work], { timeoutMs: 15000 });
    }
    await run('/usr/bin/sips', ['-Z', '96', work, '--out', out], { timeoutMs: 15000 });
  } finally {
    await fs.rm(work, { force: true });
  }
}

/** Only serve icons with a usable source this run, even if older files are still cached. */
export async function buildIcons({ icons, dir, home = os.homedir() }) {
  await fs.mkdir(dir, { recursive: true });
  const manifest = path.join(dir, 'sources.json');
  const last = await fs.readFile(manifest, 'utf8').then(JSON.parse).catch(() => ({}));
  const stamps = Object.create(null);
  const ready = new Map();
  for (const [agent, configured] of Object.entries(icons)) {
    if (!/^\w+$/.test(agent)) continue;
    const out = path.join(dir, `${agent}.png`);
    const sources = new Set([configured, path.join(home, '.local/share/agenthub/icons', `${agent}.png`)]);
    if (agent === 'hermes') sources.add(path.join(home, '.hermes/hermes-agent/apps/desktop/assets/icon.png'));
    for (const source of sources) {
      try {
        const src = await fs.stat(source);
        if (!src.isFile()) continue;
        const stamp = JSON.stringify([ICON_VERSION, source, src.mtimeMs, src.size]);
        if (last?.[agent] !== stamp || !(await fs.stat(out).catch(() => null))?.size) await makeIcon(source, out);
        stamps[agent] = stamp;
        ready.set(agent, out);
        break;
      } catch { /* Try the next local source. The page uses an initial if none work. */ }
    }
  }
  await writeFileAtomic(manifest, JSON.stringify(stamps));
  return ready;
}
