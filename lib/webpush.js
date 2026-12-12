// Web Push without a library: VAPID signing (RFC 8292) and message encryption (RFC 8291, aes128gcm), with Node's crypto.
// What is sent is a few words ("2 waiting on you"), never a chat title or anything from a chat. The push services
// (Google, Apple, Mozilla, Microsoft) can see THAT a notification was sent to a device, not what it says.
import crypto from 'node:crypto';

const b64u = (b) => Buffer.from(b).toString('base64url');
const fromB64u = (t) => Buffer.from(String(t), 'base64url');

/** Push services a browser hands out; an endpoint anywhere else is refused (the endpoint comes from the page). */
const PUSH_HOSTS = [/(^|\.)googleapis\.com$/, /(^|\.)push\.apple\.com$/, /(^|\.)mozilla\.com$/, /(^|\.)mozaws\.net$/, /(^|\.)windows\.com$/];

export function validEndpoint(endpoint) {
  try {
    const u = new URL(String(endpoint));
    return u.protocol === 'https:' && !u.username && !u.password && (!u.port || u.port === '443') && PUSH_HOSTS.some((re) => re.test(u.hostname)) && String(endpoint).length < 600;
  } catch { return false; }
}

/** A new VAPID key pair: the private key (JWK, kept private) and the public key as browsers want it (65 bytes, base64url). */
export function createVapid() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pub = publicKey.export({ format: 'jwk' });
  return { privateJwk: privateKey.export({ format: 'jwk' }), publicKey: b64u(Buffer.concat([Buffer.from([4]), fromB64u(pub.x), fromB64u(pub.y)])) };
}

/** The Authorization header that proves the push comes from the owner of the subscription's application key. */
export function vapidAuthorization(endpoint, vapid, subject, now = Date.now()) {
  const claims = { aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject };
  const input = `${b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))}.${b64u(JSON.stringify(claims))}`;
  const key = crypto.createPrivateKey({ key: vapid.privateJwk, format: 'jwk' });
  const sig = crypto.sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${input}.${b64u(sig)}, k=${vapid.publicKey}`;
}

function newEphemeral() {
  const e = crypto.createECDH('prime256v1');
  e.generateKeys();
  return e;
}

/** Encrypt `payload` for a subscription ({ p256dh, auth } as base64url); returns the request body. */
export function encryptPayload({ p256dh, auth }, payload, { ephemeral = newEphemeral(), salt = crypto.randomBytes(16) } = {}) {
  const ua = fromB64u(p256dh);
  const authSecret = fromB64u(auth);
  if (ua.length !== 65 || ua[0] !== 4 || authSecret.length !== 16) throw new Error('the subscription keys are not valid');
  const as = ephemeral.getPublicKey();
  const secret = ephemeral.computeSecret(ua);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', secret, authSecret, Buffer.concat([Buffer.from('WebPush: info\0'), ua, as]), 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header[20] = as.length;
  return Buffer.concat([header, as, body]);
}

/**
 * Send one push. Resolves { status }: 201 delivered to the service, 404/410 the subscription is gone (drop it).
 * `fetchImpl` is for tests.
 */
export async function sendPush(sub, text, { vapid, subject, fetchImpl = fetch, timeoutMs = 10000 }) {
  if (!validEndpoint(sub.endpoint)) return { status: 0, error: 'not a known push service' };
  const res = await fetchImpl(sub.endpoint, {
    method: 'POST',
    headers: { Authorization: vapidAuthorization(sub.endpoint, vapid, subject), TTL: '3600', Urgency: 'high', 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream' },
    body: encryptPayload(sub, text),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return { status: res.status };
}
