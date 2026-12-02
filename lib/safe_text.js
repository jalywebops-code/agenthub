// Text an agent supplied, made safe to place inside what the board itself says. Used where a person decides from it.

/** One line, with control, invisible and direction-changing characters turned into spaces. */
export const oneLine = (t) => String(t ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim();

const REDACT_MAX = 2000;
// A credential-like name anywhere (inside a longer one too: MY_API_KEY), with what may follow it up to a separator.
const NAME = /(?:token|key|secret|passw(?:or)?d)[\w-]*["'\\]{0,3}/i.source;
/** A value that looks like a credential rather than a word: long enough, with a digit, a symbol or mixed case. */
const credentialLike = (v) => v.length >= 6 && (/[\d_.~+/=-]/.test(v) || (/[A-Z]/.test(v) && /[a-z]/.test(v)));

/**
 * Where the value that starts at `i` ends. Plain quotes close at the next unescaped quote. A quote escaped inside JSON text
 * (\"…\") closes only at a quote preceded by exactly the opener's backslashes; one preceded by more (a deeper escape, or an
 * escaped backslash before the closer: they can't be told apart) hides everything to the end of the text, as does a quote
 * never closed. Anything else is a bare word.
 */
function valueEnd(s, i) {
  let n = 0;
  while (s[i + n] === '\\') n++;
  const q = s[i + n];
  if (q === '"' || q === "'") {
    for (let j = i + n + 1; j < s.length; j++) {
      if (n === 0 && s[j] === '\\') { j++; continue; } // inside a plain quote, a backslash escapes the next character
      if (s[j] !== q) continue;
      let r = 0;
      while (s[j - 1 - r] === '\\') r++;
      if (r === n) return j + 1;
      if (r > n) return s.length;
    }
    return s.length;
  }
  let j = i;
  while (j < s.length && !/[\s"',}]/.test(s[j])) j++;
  return j;
}

/** The ranges to hide for every `name=` or `name:` where the name holds a credential word: the name and its value. */
function keyedSpans(s) {
  const keyed = new RegExp(`${NAME}\\s{0,3}[=:]\\s{0,3}`, 'gi');
  const spans = [];
  for (let m = keyed.exec(s); m; m = keyed.exec(s)) {
    const end = valueEnd(s, m.index + m[0].length);
    spans.push([m.index, end]);
    keyed.lastIndex = Math.max(end, m.index + m[0].length); // the next name is looked for after this value
  }
  return spans;
}

/** The ranges every pattern in `re` (global) matches in `s`, or only its first capture group when `group` is set. */
function spansOf(s, re, group = false) {
  const spans = [];
  for (const m of s.matchAll(re)) {
    if (!group) spans.push([m.index, m.index + m[0].length]);
    else if (m[1]) spans.push([m.index + m[0].indexOf(m[1]), m.index + m[0].indexOf(m[1]) + m[1].length]);
  }
  return spans;
}

/**
 * Text from a program's own output: one line, at most 2000 characters (cut at a word, so a secret is not split), with
 * anything that looks like a secret hidden. `matchers` are RegExps (global) for values known to be secret. Every rule,
 * and every matcher, is run over the same text and the ranges they find are hidden together, so no rule can take away
 * what another works from. The input is capped first, so every pattern is cheap on any input.
 */
export const redact = (t, matchers = []) => {
  let s = oneLine(t);
  if (s.length > REDACT_MAX) s = `${s.slice(0, REDACT_MAX).replace(/\S*$/, '')} …`;
  const spans = [
    ...spansOf(s, /\beyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]{5,}/g), // a JWT
    ...spansOf(s, /\b(?:xox[a-z]-|sk-|ghp_|gho_|ghs_|github_pat_|AKIA|AIza)[\w-]{8,}/g), // well-known key shapes
    ...spansOf(s, /\/\/([^/\s@]{0,2000})@/g, true), // a password inside an address (the user name may be empty)
    ...spansOf(s, /\bauthorization\b["'\\]{0,3}\s{0,3}[=:]\s{0,3}(?:[A-Za-z]{1,20}\s{1,3})?[^\s"',}]+/gi),
    ...spansOf(s, /(?<=\b(?:bearer|basic)\s{1,3})[\w.~+/=-]{6,}/gi),
    ...keyedSpans(s), // KEY=value, "password": "value" ...
    // ... and "token abc123": the word after a name, hidden only when it looks like a credential (so prose stays)
    ...[...s.matchAll(new RegExp(`(?<=${NAME}\\s{1,3})[^\\s"',}]+`, 'gi'))].filter((m) => credentialLike(m[0])).map((m) => [m.index, m.index + m[0].length]),
    ...matchers.flatMap((re) => spansOf(s, re)),
  ].filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  let out = '';
  let at = 0;
  for (const [a, b] of spans) {
    if (b <= at) continue;
    out += `${s.slice(at, Math.max(a, at))}[hidden]`;
    at = b;
  }
  return out + s.slice(at);
};

/** A fragment inside the board's own sentence: one line, in quotes, so it reads as quoted. */
export const quoted = (t) => JSON.stringify(oneLine(t));

/** Multi-line agent text for a detail block: invisible characters are made visible, never dropped. */
export const visible = (t) => String(t ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (ch) => (ch === '\n' || ch === '\t' ? ch : `\\u{${ch.codePointAt(0).toString(16)}}`));
