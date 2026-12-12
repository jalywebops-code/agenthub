// WebAuthn (passkeys) checked with Node's own crypto, no dependencies. Scope on purpose: a platform authenticator
// (Face ID, Touch ID, Windows Hello, Android) with ES256 keys and no attestation; that is what every phone and laptop
// offers. The page asks for exactly that, and anything else is refused here.
import crypto from 'node:crypto';

const b64u = (buf) => Buffer.from(buf).toString('base64url');
export const fromB64u = (text) => Buffer.from(String(text), 'base64url');
export const newChallenge = () => b64u(crypto.randomBytes(32));

/** A small CBOR reader: unsigned and negative integers, byte and text strings, arrays and maps (no floats, tags or streams). */
export function cborDecode(buf, offset = 0, depth = 0) {
  if (depth > 8) throw new Error('CBOR is nested too deeply');
  if (offset >= buf.length) throw new Error('CBOR ended early');
  const first = buf[offset++];
  const major = first >> 5;
  let info = first & 31;
  let n;
  if (info < 24) n = info;
  else if (info === 24) { n = buf[offset]; offset += 1; }
  else if (info === 25) { n = buf.readUInt16BE(offset); offset += 2; }
  else if (info === 26) { n = buf.readUInt32BE(offset); offset += 4; }
  else throw new Error('CBOR number is too big');
  if (major === 0) return { value: n, offset };
  if (major === 1) return { value: -1 - n, offset };
  if (major === 2 || major === 3) {
    if (offset + n > buf.length) throw new Error('CBOR ended early');
    const slice = buf.subarray(offset, offset + n);
    return { value: major === 2 ? Buffer.from(slice) : slice.toString('utf8'), offset: offset + n };
  }
  if (major === 4) {
    const list = [];
    for (let i = 0; i < n; i++) { const r = cborDecode(buf, offset, depth + 1); list.push(r.value); offset = r.offset; }
    return { value: list, offset };
  }
  if (major === 5) {
    const map = new Map();
    for (let i = 0; i < n; i++) {
      const k = cborDecode(buf, offset, depth + 1);
      const v = cborDecode(buf, k.offset, depth + 1);
      map.set(k.value, v.value);
      offset = v.offset;
    }
    return { value: map, offset };
  }
  throw new Error('CBOR type is not supported');
}

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

function checkClientData(clientDataJSON, { type, challenge, origin }) {
  let data;
  try { data = JSON.parse(Buffer.from(clientDataJSON).toString('utf8')); } catch { return 'The browser data is not readable.'; }
  if (data.type !== type) return 'This is not the right kind of request.';
  if (data.challenge !== challenge) return 'The challenge does not match.';
  if (data.origin !== origin) return 'It came from a different address.';
  if (data.crossOrigin === true) return 'It came from inside another page.';
  return '';
}

function checkAuthData(authData, rpId, { needKey }) {
  if (authData.length < 37) return 'The authenticator data is too short.';
  if (!authData.subarray(0, 32).equals(crypto.createHash('sha256').update(rpId).digest())) return 'It was made for a different site.';
  const flags = authData[32];
  if (!(flags & FLAG_UP)) return 'You were not present.';
  if (!(flags & FLAG_UV)) return 'It was not unlocked with Face ID, Touch ID or a screen lock.';
  if (needKey && !(flags & FLAG_AT)) return 'No key came with it.';
  return '';
}

/**
 * Check a new passkey. `challenge` is the one we issued, `origin` the page's own origin, `rpId` its host name.
 * Returns { id, jwk, signCount } to store, or { error }.
 */
export function verifyRegistration({ clientDataJSON, attestationObject, challenge, origin, rpId }) {
  try {
    const bad = checkClientData(clientDataJSON, { type: 'webauthn.create', challenge, origin });
    if (bad) return { error: bad };
    const att = cborDecode(Buffer.from(attestationObject)).value;
    const authData = att.get('authData');
    if (!Buffer.isBuffer(authData)) return { error: 'The passkey is incomplete.' };
    const badAuth = checkAuthData(authData, rpId, { needKey: true });
    if (badAuth) return { error: badAuth };
    const signCount = authData.readUInt32BE(33);
    const idLen = authData.readUInt16BE(53);
    if (idLen < 16 || idLen > 1023 || 55 + idLen > authData.length) return { error: 'The passkey id is not valid.' };
    const id = b64u(authData.subarray(55, 55 + idLen));
    const cose = cborDecode(authData, 55 + idLen).value;
    // ES256 on P-256 only.
    if (cose.get(1) !== 2 || cose.get(3) !== -7 || cose.get(-1) !== 1) return { error: 'Only ES256 passkeys are supported.' };
    const x = cose.get(-2);
    const y = cose.get(-3);
    if (!Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) return { error: 'The passkey key is not valid.' };
    const jwk = { kty: 'EC', crv: 'P-256', x: b64u(x), y: b64u(y) };
    crypto.createPublicKey({ key: jwk, format: 'jwk' }); // throws if the point is not on the curve
    return { id, jwk, signCount };
  } catch (e) {
    return { error: `The passkey could not be read (${e.message}).` };
  }
}

/** Check a sign-in. `stored`: { jwk, signCount }. Returns { signCount } to store, or { error }. */
export function verifyAssertion({ clientDataJSON, authenticatorData, signature, challenge, origin, rpId, stored }) {
  try {
    const bad = checkClientData(clientDataJSON, { type: 'webauthn.get', challenge, origin });
    if (bad) return { error: bad };
    const authData = Buffer.from(authenticatorData);
    const badAuth = checkAuthData(authData, rpId, { needKey: false });
    if (badAuth) return { error: badAuth };
    const signed = Buffer.concat([authData, crypto.createHash('sha256').update(Buffer.from(clientDataJSON)).digest()]);
    const key = crypto.createPublicKey({ key: stored.jwk, format: 'jwk' });
    if (!crypto.verify('sha256', signed, { key, dsaEncoding: 'der' }, Buffer.from(signature))) return { error: 'The signature is wrong.' };
    const signCount = authData.readUInt32BE(33);
    // Many passkeys always say 0. Otherwise the count must go up, or the passkey may have been copied.
    if ((signCount || stored.signCount) && signCount <= stored.signCount) return { error: 'This passkey looks copied (its counter went backwards).' };
    return { signCount };
  } catch (e) {
    return { error: `The sign-in could not be read (${e.message}).` };
  }
}
