// The arguments an agent is started with can hold keys. This finds the parts that may be secrets and hides them by value
// wherever the agent's output repeats them. It is a second layer: the board never puts the arguments in shared text.
import { redact } from './safe_text.js';

const CREDENTIAL_WORD = /(?:token|key|secret|passw|auth|credential)/i;
const CREDENTIAL_OPTION = /^-{1,2}[\w-]*(?:token|key|secret|passw|auth|credential)[\w-]*/i;
const EXACT_KEYWORD = /^(?:token|key|secret|passw(?:or)?d|credential|authorization|auth|bearer|basic)$/i;
// --long-name, -x, and a single-dash long option only when it names a credential (-token). Anything else, like -pVALUE, is searched.
const isOptionName = (a) => /^--[a-z]+(-[a-z]+)*$/.test(a) || /^-[a-z]$/.test(a) || /^-(?:[a-z]+-)*(?:token|key|secret|password|passwd|auth)$/.test(a);
const unescaped = (s) => { try { return decodeURIComponent(s); } catch { return s; } }; // a bad escape never hides the raw form

/**
 * The parts of one argument that may be a secret: { v, cred } where `cred` says the argument itself marks the part as a
 * credential (it follows a credential option, sits after a credential name, or is an address's login or a Bearer word).
 * A part that is not tagged must be 8 or more characters (shorter ones are words, like "acp"); a tagged one, 4 or more.
 */
function partsOf(a, afterCredentialOption) {
  const out = [{ v: a, cred: afterCredentialOption }];
  // After each = or :, the rest; a credential when anything before the separator names one, dashes or not.
  for (const m of a.matchAll(/[=:]/g)) out.push({ v: a.slice(m.index + 1), cred: afterCredentialOption || CREDENTIAL_WORD.test(a.slice(0, m.index)) });
  if (/^-[a-z]./.test(a)) out.push({ v: a.slice(2), cred: true }); // -pVALUE: the value attached to a short option
  // An address's login: for every @ in the rest of the argument after "scheme://" (a password may hold spaces, / ? # and @), what precedes it, and that split
  // at its first colon; as typed, decoded, and per comma-separated segment. Over-hiding is the safe direction.
  for (const m of a.matchAll(/[a-z][a-z0-9+.-]*:\/\//gi)) { // every scheme://, whatever comes before or after it
    const rest = a.slice(m.index + m[0].length);
    for (let at = rest.indexOf('@'); at >= 0; at = rest.indexOf('@', at + 1)) {
      const info = rest.slice(0, at);
      // The whole login, and each segment inside it (split at commas, semicolons and spaces, with any scheme:// taken off),
      // each as a whole, a user name and a password.
      // Candidates are only ever added to, never replaced: as typed, split at commas, split finer, with a scheme:// taken off, and
      // every tail that starts after a separator (a password may hold spaces or semicolons).
      const raw = [info, ...info.split(','), ...info.split(/[,;\s]+/), ...[...info.matchAll(/[,;\s]+/g)].map((sep) => info.slice(sep.index + sep[0].length))];
      const segments = [...new Set([...raw, ...raw.map((seg) => seg.replace(/^[a-z][a-z0-9+.-]*:\/\//i, ''))])];
      const pieces = segments.flatMap((seg) => { const c = seg.indexOf(':'); return [seg, ...(c < 0 ? [] : [seg.slice(0, c), seg.slice(c + 1)])]; });
      for (const p of pieces.filter(Boolean)) out.push({ v: p, cred: true }, { v: unescaped(p), cred: true });
    }
    try { // and as URL parsing reads it
      const u = new URL(a.slice(m.index).trim());
      for (const p of [u.username, u.password].filter(Boolean)) out.push({ v: p, cred: true }, { v: unescaped(p), cred: true });
    } catch { /* not an address */ }
  }
  const bearer = /\b(?:bearer|basic)\s+(\S+)/i.exec(a);
  if (bearer) out.push({ v: bearer[1], cred: true });
  return out;
}

/** One RegExp per secret, longest first, as typed and as JSON would escape it; spaces and line breaks inside match any run. */
export function secretMatchers(args) {
  return args
    .flatMap((a, i) => {
      const prev = args[i - 1] ?? '';
      // An option that names a credential makes the next argument its value, unless it carries its own (name=value). When it
      // is unclear (-pVALUE against -token) the next argument is hidden too: over-hiding is the safe direction.
      const afterCredentialOption = CREDENTIAL_OPTION.test(prev) && !/[=:]/.test(prev);
      if (isOptionName(a) && !afterCredentialOption) return [];
      return partsOf(a, afterCredentialOption)
        .map(({ v, cred }) => ({ v: v.trim(), cred }))
        // Only a part nothing marks as a credential is left out when it is one of the words the general rules look for.
        .filter(({ v, cred }) => v.length >= (cred ? 4 : 8) && (cred || !EXACT_KEYWORD.test(v)))
        .map(({ v }) => v);
    })
    .sort((a, b) => b.length - a.length)
    .flatMap((v) => [v, JSON.stringify(v).slice(1, -1)])
    .map((v) => new RegExp(v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'), 'g'));
}

/**
 * Text of an agent's, safe to show: the general rules and the configured secrets by value, all run over the same text and
 * hidden together (see redact), so neither can take away what the other works from.
 */
export const scrubWith = (matchers, t) => redact(t, matchers);
