// Standard Web Push for browsers on HTTPS origins, with no third-party package:
// VAPID (RFC 8292) identifies this server to the browser's push service and the
// payload is end-to-end encrypted for the subscribing browser (RFC 8291,
// aes128gcm content coding, RFC 8188). The push service only sees ciphertext.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface VapidKeys { publicKey: string; privateKey: string; subject: string }
export interface WebPushSubscription { endpoint: string; keys: { p256dh: string; auth: string } }

const b64u = (buffer: Buffer | Uint8Array) => Buffer.from(buffer).toString('base64url');
const unb64u = (value: string) => Buffer.from(value, 'base64url');

export function generateVapidKeys(subject = 'mailto:aerie@localhost'): VapidKeys {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return { publicKey: b64u(ecdh.getPublicKey()), privateKey: b64u(ecdh.getPrivateKey()), subject };
}

/** Keys persist in DATA_DIR so existing browser subscriptions stay valid across restarts. */
export function loadOrCreateVapidKeys(dataDir: string): VapidKeys {
  const file = path.join(dataDir, '.vapid.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (unb64u(parsed.publicKey).length === 65 && unb64u(parsed.privateKey).length === 32) {
      return { publicKey: parsed.publicKey, privateKey: parsed.privateKey, subject: String(parsed.subject || 'mailto:aerie@localhost') };
    }
  } catch { /* create below */ }
  const keys = generateVapidKeys();
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(keys), { mode: 0o600 });
  return keys;
}

function privateKeyObject(keys: VapidKeys) {
  const pub = unb64u(keys.publicKey);
  return crypto.createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', d: keys.privateKey, x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) },
    format: 'jwk',
  });
}

export function vapidAuthorization(endpoint: string, keys: VapidKeys, now = Date.now()): string {
  const audience = new URL(endpoint).origin;
  const header = b64u(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(Buffer.from(JSON.stringify({ aud: audience, exp: Math.floor(now / 1000) + 12 * 3600, sub: keys.subject })));
  const signature = crypto.sign('sha256', Buffer.from(`${header}.${claims}`), { key: privateKeyObject(keys), dsaEncoding: 'ieee-p1363' });
  return `vapid t=${header}.${claims}.${b64u(signature)}, k=${keys.publicKey}`;
}

const hmac = (key: Buffer, data: Buffer) => crypto.createHmac('sha256', key).update(data).digest();

/** RFC 8291 §3.4 + RFC 8188: one record, no padding. `salt`/`ephemeral` are injectable for tests. */
export function encryptPayload(
  subscription: WebPushSubscription, payload: Buffer,
  salt = crypto.randomBytes(16), ephemeral: crypto.ECDH = (() => { const e = crypto.createECDH('prime256v1'); e.generateKeys(); return e; })(),
): Buffer {
  const uaPublic = unb64u(subscription.keys.p256dh);
  const authSecret = unb64u(subscription.keys.auth);
  if (uaPublic.length !== 65 || authSecret.length < 16) throw new Error('invalid_subscription_keys');
  const asPublic = ephemeral.getPublicKey();
  const ecdhSecret = ephemeral.computeSecret(uaPublic);
  const prkKey = hmac(authSecret, ecdhSecret);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.from([1])]);
  const ikm = hmac(prkKey, keyInfo);
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, body]);
}

// Real browser push services only. A subscription is user-supplied, so an
// arbitrary endpoint would let anyone make the server POST to internal hosts.
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/,
  /(^|\.)notify\.windows\.com$/, /(^|\.)push\.apple\.com$/, /^web\.push\.apple\.com$/];

export function validSubscription(raw: any): WebPushSubscription | null {
  if (!raw || typeof raw !== 'object') return null;
  const endpoint = String(raw.endpoint || '');
  const p256dh = String(raw.keys?.p256dh || ''), auth = String(raw.keys?.auth || '');
  if (endpoint.length > 1024 || !/^[A-Za-z0-9_-]{80,100}$/.test(p256dh) || !/^[A-Za-z0-9_-]{16,32}$/.test(auth)) return null;
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' || url.username || url.password || !PUSH_HOSTS.some(rx => rx.test(url.hostname))) return null;
  } catch { return null; }
  if (unb64u(p256dh).length !== 65) return null;
  return { endpoint, keys: { p256dh, auth } };
}

export type SendResult = 'ok' | 'gone' | 'failed';

export async function sendWebPush(subscription: WebPushSubscription, payload: unknown, keys: VapidKeys, ttlSeconds = 24 * 3600): Promise<SendResult> {
  try {
    const body = encryptPayload(subscription, Buffer.from(JSON.stringify(payload)));
    const response = await fetch(subscription.endpoint, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
      headers: {
        Authorization: vapidAuthorization(subscription.endpoint, keys),
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(ttlSeconds),
        Urgency: 'normal',
      },
      body: new Uint8Array(body),
    });
    // 404/410: the browser unsubscribed — the subscription will never work again.
    if (response.status === 404 || response.status === 410) return 'gone';
    return response.ok ? 'ok' : 'failed';
  } catch { return 'failed'; }
}
