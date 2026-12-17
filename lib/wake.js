// One optional, count-only credential. Never store the bearer value, even in the audit log.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { writeFileAtomicSync } from './atomic.js';

const digest = (token) => crypto.createHash('sha256').update(token).digest();

export function createWakeStore(file, enabled = false) {
  let hash = null;
  if (enabled === true) {
    try {
      const saved = fs.readFileSync(file, 'utf8').trim();
      if (/^[a-f0-9]{64}$/.test(saved)) hash = Buffer.from(saved, 'hex');
    } catch { /* Missing or unreadable: no credential works. A local user can replace it. */ }
  }

  return {
    get active() { return hash !== null; },
    accepts(headers) {
      if (!hash || headers?.length !== 1) return false;
      const match = /^Bearer +(ahw_[A-Za-z0-9_-]{43})$/i.exec(headers[0]);
      return !!match && crypto.timingSafeEqual(hash, digest(match[1]));
    },
    replace() {
      const token = `ahw_${crypto.randomBytes(32).toString('base64url')}`;
      const next = digest(token);
      writeFileAtomicSync(file, `${next.toString('hex')}\n`);
      hash = next;
      return token;
    },
    revoke() {
      if (fs.existsSync(file)) writeFileAtomicSync(file, '');
      hash = null;
    },
  };
}
