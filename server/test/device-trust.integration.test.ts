import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

const sandbox = await fsp.mkdtemp(path.join(os.tmpdir(), 'aerie-device-trust-'));
process.env.DATA_DIR = path.join(sandbox, 'data');
process.env.FILES_ROOT = path.join(sandbox, 'files');
process.env.JWT_SECRET = 'device-trust-integration-secret';

const sqlite = new DatabaseSync(path.join(sandbox, 'device-trust.db'));
sqlite.exec(`
  PRAGMA foreign_keys=ON;
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    username TEXT NOT NULL,
    display_name TEXT NOT NULL,
    email TEXT,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL,
    avatar_color TEXT NOT NULL,
    avatar_version INTEGER NOT NULL DEFAULT 0,
    storage_quota_bytes INTEGER,
    ai_mode TEXT NOT NULL,
    disabled_at TEXT,
    features TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE auth_sessions (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    device_name TEXT NOT NULL,
    device_type TEXT NOT NULL,
    ip TEXT,
    user_agent TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL,
    revoked_at TEXT
  );
  CREATE TABLE audit (action TEXT, target TEXT);
  INSERT INTO users (id,username,display_name,password_hash,role,avatar_color,ai_mode)
    VALUES (1,'admin','Admin','unused','admin','#6366f1','local_only');
`);

const testDb = {
  exec: (sql: string) => sqlite.exec(sql),
  prepare: (sql: string) => sqlite.prepare(sql),
  transaction: (operation: (...args: any[]) => any) => (...args: any[]) => {
    sqlite.exec('BEGIN IMMEDIATE');
    try { const result = operation(...args); sqlite.exec('COMMIT'); return result; }
    catch (error) { sqlite.exec('ROLLBACK'); throw error; }
  },
};
const { AERIE_MIGRATIONS } = await import('../src/lib/migrations.js');
AERIE_MIGRATIONS[6].up(testDb);
mock.module(new URL('../src/lib/db.js', import.meta.url).href, {
  namedExports: { db: testDb, audit: () => undefined },
});
const trust = await import('../src/services/device-trust.js');

test.after(async () => {
  sqlite.close();
  mock.reset();
  await fsp.rm(sandbox, { recursive: true, force: true });
});

test('pairs, proves possession, rotates a session, and revokes a trusted device', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const encoded = publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');

  const pairing = trust.createPairing(1, undefined, {
    name: 'Test desktop', type: 'desktop', capabilities: ['sync', 'secure-storage'],
  });
  assert.match(pairing.code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);

  const claim = trust.claimPairing({
    code: pairing.code,
    name: 'Test desktop',
    type: 'desktop',
    capabilities: ['sync', 'secure-storage'],
    publicKey: encoded,
    algorithm: 'Ed25519',
  });
  const firstSignature = crypto.sign(null, Buffer.from(claim.signingPayload), privateKey).toString('base64url');
  const completed = trust.completePairing({ ...claim, signature: firstSignature }, '127.0.0.1', 'test');
  assert.equal(completed.device.id, claim.deviceId);
  assert.equal(completed.device.fingerprint.length, 43);
  assert.equal(typeof completed.token, 'string');
  assert.deepEqual(trust.listDevices(1).map(device => device.id), [claim.deviceId]);

  const challenge = trust.createAuthenticationChallenge(claim.deviceId);
  const signature = crypto.sign(null, Buffer.from(challenge.signingPayload), privateKey).toString('base64url');
  const authenticated = trust.authenticateDevice({ ...challenge, signature }, '127.0.0.1', 'test');
  assert.equal(authenticated.device.id, claim.deviceId);
  assert.notEqual(authenticated.token, completed.token);

  trust.revokeDevice(1, claim.deviceId, 'admin', '127.0.0.1');
  assert.deepEqual(trust.listDevices(1), []);
  assert.throws(() => trust.createAuthenticationChallenge(claim.deviceId), /device_not_found/);
});

test('rejects replayed proofs and a second key claiming the same code', () => {
  const first = crypto.generateKeyPairSync('ed25519');
  const second = crypto.generateKeyPairSync('ed25519');
  const publicKey = first.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
  const pairing = trust.createPairing(1, undefined, { name: 'Phone', type: 'android', capabilities: ['sync'] });
  const claim = trust.claimPairing({ code: pairing.code, publicKey, algorithm: 'Ed25519' });

  assert.throws(() => trust.claimPairing({
    code: pairing.code,
    publicKey: second.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
    algorithm: 'Ed25519',
  }), /pairing_already_claimed/);

  const signature = crypto.sign(null, Buffer.from(claim.signingPayload), first.privateKey).toString('base64url');
  trust.completePairing({ ...claim, signature });
  assert.throws(() => trust.completePairing({ ...claim, signature }), /invalid_or_expired_challenge/);
});

test('a password change or "sign out others" also revokes paired devices, except the caller\'s own', () => {
  sqlite.exec("UPDATE trusted_devices SET revoked_at=datetime('now') WHERE revoked_at IS NULL");
  const pair = (name: string) => {
    const keys = crypto.generateKeyPairSync('ed25519');
    const publicKey = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
    const pairing = trust.createPairing(1, undefined, { name, type: 'desktop', capabilities: ['sync'] });
    const claim = trust.claimPairing({ code: pairing.code, publicKey, algorithm: 'Ed25519' });
    const signature = crypto.sign(null, Buffer.from(claim.signingPayload), keys.privateKey).toString('base64url');
    trust.completePairing({ ...claim, signature });
    const challenge = trust.createAuthenticationChallenge(claim.deviceId);
    const proof = crypto.sign(null, Buffer.from(challenge.signingPayload), keys.privateKey).toString('base64url');
    trust.authenticateDevice({ ...challenge, signature: proof });
    const sessionId = (sqlite.prepare(`SELECT session_id FROM device_session_links WHERE device_id=?
      ORDER BY rowid DESC LIMIT 1`).get(claim.deviceId) as any).session_id as string;
    return { deviceId: claim.deviceId as string, sessionId };
  };
  const laptop = pair('Laptop');
  const phone = pair('Phone');
  const open = trust.createPairing(1, undefined, { name: 'Half paired', type: 'desktop', capabilities: [] });

  // Called from the laptop's own device session: only the phone goes.
  assert.equal(trust.revokeTrustedDevicesForUser(1, laptop.sessionId), 1);
  assert.deepEqual(trust.listDevices(1).map(device => device.id), [laptop.deviceId]);
  assert.throws(() => trust.createAuthenticationChallenge(phone.deviceId), /device_not_found/);
  assert.ok((sqlite.prepare('SELECT revoked_at FROM auth_sessions WHERE id=?').get(phone.sessionId) as any).revoked_at);
  assert.equal((sqlite.prepare('SELECT revoked_at FROM auth_sessions WHERE id=?').get(laptop.sessionId) as any).revoked_at, null);
  assert.equal(trust.getPairing(1, open.id).status, 'cancelled');

  // Called from a browser session (admin reset / web password change): everything goes.
  assert.equal(trust.revokeTrustedDevicesForUser(1, 'some-browser-session'), 1);
  assert.deepEqual(trust.listDevices(1), []);
  assert.ok((sqlite.prepare('SELECT revoked_at FROM auth_sessions WHERE id=?').get(laptop.sessionId) as any).revoked_at);
});

test('a newer handoff replaces the one still waiting on that device', async () => {
  const { default: router } = await import('../src/routes/device-fabric.js');
  const { default: express } = await import('express');
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => { req.user = { id: 1, username: 'admin' }; req.sessionId = String(req.headers['x-session']); next(); });
  app.use(router);
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const call = async (session: string, method: string, route: string, body?: unknown) => {
      const response = await fetch(`http://127.0.0.1:${(server.address() as any).port}${route}`, {
        method, headers: { 'x-session': session, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
      });
      return { status: response.status, body: await response.json() as any };
    };
    const { deviceId } = (await call('phone', 'POST', '/presence', { name: 'Phone' })).body;
    const send = (kind: string, payload: unknown) => call('pc', 'POST', '/messages', { targetDeviceId: deviceId, kind, payload });
    assert.equal((await send('mesh-control', { hello: 1 })).status, 201);
    assert.equal((await send('handoff', { path: '/music' })).status, 201);
    assert.equal((await send('handoff', { path: '/photos' })).status, 201);
    const waiting = (await call('phone', 'GET', '/inbox')).body.messages;
    assert.deepEqual(waiting.map((m: any) => m.kind + (m.payload.path || '')).sort(), ['handoff/photos', 'mesh-control']);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});
