import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  encryptPayload, generateVapidKeys, loadOrCreateVapidKeys, validSubscription, vapidAuthorization,
} from '../src/services/webpush.js';

const hmac = (key: Buffer, data: Buffer) => crypto.createHmac('sha256', key).update(data).digest();

// Receiver side of RFC 8291 (what the browser does), written independently.
function decrypt(body: Buffer, uaPrivate: crypto.ECDH, authSecret: Buffer) {
  const salt = body.subarray(0, 16);
  const rs = body.readUInt32BE(16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const ciphertext = body.subarray(21 + idlen);
  assert.equal(rs, 4096);
  const uaPublic = uaPrivate.getPublicKey();
  const ecdh = uaPrivate.computeSecret(asPublic);
  const prkKey = hmac(authSecret, ecdh);
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: aes128gcm\0'), Buffer.from([1])])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: nonce\0'), Buffer.from([1])])).subarray(0, 12);
  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const plain = Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - 16)), decipher.final()]);
  assert.equal(plain[plain.length - 1], 2, 'last-record delimiter');
  return plain.subarray(0, plain.length - 1).toString('utf8');
}

test('aes128gcm payload decrypts on the receiving browser side', () => {
  const browser = crypto.createECDH('prime256v1');
  browser.generateKeys();
  const auth = crypto.randomBytes(16);
  const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: browser.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } };
  const message = JSON.stringify({ title: '3 nieuwe titels staan klaar', link: '/requests' });
  const body = encryptPayload(subscription, Buffer.from(message));
  assert.equal(decrypt(body, browser, auth), message);
  // Fresh salt + ephemeral key per message.
  assert.notDeepEqual(encryptPayload(subscription, Buffer.from(message)).subarray(0, 16), body.subarray(0, 16));
});

test('VAPID authorization is a valid ES256 JWT for the push service origin', () => {
  const keys = generateVapidKeys('mailto:admin@example.com');
  const header = vapidAuthorization('https://fcm.googleapis.com/fcm/send/xyz', keys, Date.parse('2026-10-19T12:00:00Z'));
  const match = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header);
  assert.ok(match);
  const [, h, c, s, k] = match!;
  assert.equal(k, keys.publicKey);
  const claims = JSON.parse(Buffer.from(c, 'base64url').toString());
  assert.equal(claims.aud, 'https://fcm.googleapis.com');
  assert.equal(claims.sub, 'mailto:admin@example.com');
  assert.equal(claims.exp, Date.parse('2026-10-19T12:00:00Z') / 1000 + 12 * 3600);
  const pub = Buffer.from(keys.publicKey, 'base64url');
  const verifyKey = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') }, format: 'jwk' });
  assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${c}`), { key: verifyKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')));
});

test('VAPID keys persist in the data dir with private permissions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aerie-vapid-'));
  const first = loadOrCreateVapidKeys(dir);
  const second = loadOrCreateVapidKeys(dir);
  assert.deepEqual(first, second);
  assert.equal(fs.statSync(path.join(dir, '.vapid.json')).mode & 0o777, 0o600);
});

test('subscriptions must point at a real push service over https', () => {
  const browser = crypto.createECDH('prime256v1');
  browser.generateKeys();
  const keys = { p256dh: browser.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') };
  assert.ok(validSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys }));
  assert.ok(validSubscription({ endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/abc', keys }));
  assert.ok(validSubscription({ endpoint: 'https://wns2-db5p.notify.windows.com/w/?token=abc', keys }));
  assert.equal(validSubscription({ endpoint: 'http://fcm.googleapis.com/x', keys }), null);
  assert.equal(validSubscription({ endpoint: 'https://192.168.0.10:8200/api/admin', keys }), null);
  assert.equal(validSubscription({ endpoint: 'https://fcm.googleapis.com.evil.example/x', keys }), null);
  assert.equal(validSubscription({ endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: 'short', auth: keys.auth } }), null);
});
