import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import bcrypt from 'bcryptjs';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function totpAt(secretBase32: string, step: number): string {
  let bits = '';
  for (const char of secretBase32) bits += B32.indexOf(char).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g)!.map(byte => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = crypto.createHmac('sha1', key).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0xf;
  return ((hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).toString().padStart(6, '0');
}

test('admin ceilings, household invites, quota and second-factor rules hold end to end', async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'aerie-account-hardening-'));
  process.env.DATA_DIR = path.join(root, 'data');
  process.env.FILES_ROOT = path.join(root, 'files');
  process.env.ADMIN_PASSWORD = 'account-hardening-admin-password';
  process.env.JWT_SECRET = 'account-hardening-test-secret';

  const [{ db }, adminRouter, settingsRouter, auth, invites] = await Promise.all([
    import('../src/lib/db.js'),
    import('../src/routes/admin.js'),
    import('../src/routes/settings.js'),
    import('../src/lib/auth.js'),
    import('../src/services/user-invites.js'),
  ]);
  const memberPassword = 'member-password-long';
  const insert = (username: string, role: string) => Number(db.prepare(`INSERT INTO users
    (username,storage_id,display_name,password_hash,role,avatar_color,ai_mode)
    VALUES (?,?,?,?,?,?,?)`).run(username, crypto.randomUUID(), username, bcrypt.hashSync(memberPassword, 4),
      role, '#123456', 'external_allowed').lastInsertRowid);
  const administrator = db.prepare("SELECT * FROM users WHERE role='admin' ORDER BY id LIMIT 1").get() as any;
  const secondAdminId = insert('second-admin', 'admin');
  const memberId = insert('member', 'user');
  const userRow = (id: number) => db.prepare('SELECT * FROM users WHERE id=?').get(id) as any;

  // x-test-user picks who the request runs as (the real auth middleware is not under test here).
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    req.user = auth.rowToUser(userRow(Number(req.get('x-test-user') || administrator.id)));
    req.sessionId = 'test-session';
    next();
  });
  app.use('/admin', adminRouter.default);
  app.use('/settings', settingsRouter.default);
  const server = http.createServer(app);
  t.after(async () => {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
    await fsp.rm(root, { recursive: true, force: true });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
  } catch (error: any) {
    if (error?.code === 'EPERM') { t.skip('environment blocks loopback listeners'); return; }
    throw error;
  }
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const origin = `http://127.0.0.1:${address.port}`;
  const call = async (as: number, method: string, url: string, body?: unknown) => {
    const response = await fetch(`${origin}${url}`, {
      method, headers: { 'content-type': 'application/json', 'x-test-user': String(as) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json().catch(() => null) as any };
  };

  // ---- a refused settings save changes nothing, not even the valid part of it ----
  const settingsBefore = (await call(administrator.id, 'GET', '/admin/settings')).body;
  const refused = await call(administrator.id, 'POST', '/admin/settings', {
    publicSharingEnabled: !settingsBefore.publicSharingEnabled, maxUploadMb: 1234, allowedFileTypes: 'jp*g',
  });
  assert.deepEqual([refused.status, refused.body.error], [400, 'allowed_file_types_invalid']);
  assert.deepEqual((await call(administrator.id, 'GET', '/admin/settings')).body, settingsBefore);

  // ---- storage quota: 0 is never "unlimited", untouched quota stays put ----
  db.prepare('UPDATE users SET storage_quota_bytes=? WHERE id=?').run(400_000_000, memberId);
  assert.equal((await call(administrator.id, 'PATCH', `/admin/users/${memberId}`, { storageQuotaBytes: 0 })).status, 400);
  assert.equal((await call(administrator.id, 'PATCH', `/admin/users/${memberId}`, { displayName: 'Member' })).status, 200);
  assert.equal(userRow(memberId).storage_quota_bytes, 400_000_000);
  assert.equal((await call(administrator.id, 'PATCH', `/admin/users/${memberId}`, { storageQuotaBytes: null })).status, 200);
  assert.equal(userRow(memberId).storage_quota_bytes, null);

  // ---- AI mode ceiling ----
  assert.equal(userRow(memberId).ai_mode_max, null, 'pre-upgrade accounts start without a ceiling');
  assert.equal((await call(memberId, 'PATCH', '/settings/profile', { aiMode: 'ask_before_send' })).status, 200);
  const capped = await call(administrator.id, 'PATCH', `/admin/users/${memberId}`, { aiMode: 'local_only' });
  assert.equal(capped.body.aiMode, 'local_only');
  assert.equal(capped.body.aiModeMax, 'local_only');
  const denied = await call(memberId, 'PATCH', '/settings/profile', { aiMode: 'external_allowed' });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error, 'ai_mode_not_permitted');
  assert.equal(userRow(memberId).ai_mode, 'local_only');
  assert.equal((await call(memberId, 'PATCH', '/settings/profile', { aiMode: 'disabled' })).status, 200);
  // Raising the ceiling keeps the member's own stricter choice.
  const raised = await call(administrator.id, 'PATCH', `/admin/users/${memberId}`, { aiMode: 'external_allowed' });
  assert.equal(raised.body.aiModeMax, 'external_allowed');
  assert.equal(raised.body.aiMode, 'disabled');
  assert.equal((await call(memberId, 'PATCH', '/settings/profile', { aiMode: 'external_allowed' })).status, 200);
  // Lowering it pulls a too-permissive mode down with it.
  assert.equal((await call(administrator.id, 'PATCH', `/admin/users/${memberId}`, { aiMode: 'disabled' })).body.aiMode, 'disabled');

  // ---- invites belong to the household, and die with their issuer's admin rights ----
  const created = await call(secondAdminId, 'POST', '/admin/invites', { displayName: 'Guest', aiMode: 'local_only' });
  assert.equal(created.status, 201);
  const listed = await call(administrator.id, 'GET', '/admin/invites');
  assert.ok(listed.body.items.some((item: any) => item.id === created.body.invite.id && item.createdByUsername === 'second-admin'));
  assert.equal(invites.inspectInvite(created.body.token).displayName, 'Guest');
  assert.equal((await call(administrator.id, 'PATCH', `/admin/users/${secondAdminId}`, { role: 'user' })).status, 200);
  assert.throws(() => invites.inspectInvite(created.body.token), /invite_not_found/);
  await assert.rejects(invites.acceptInvite(created.body.token, { username: 'sneaky', password: 'a-long-enough-password' }), /invite_not_found/);
  assert.equal((await call(administrator.id, 'PATCH', `/admin/users/${secondAdminId}`, { role: 'admin' })).status, 200);
  const joined = await invites.acceptInvite(created.body.token, { username: 'guest', password: 'a-long-enough-password' });
  assert.equal(userRow(joined.id).ai_mode_max, 'local_only', 'an invited account inherits the invite mode as its ceiling');
  const second = await call(secondAdminId, 'POST', '/admin/invites', { displayName: 'Other' });
  assert.equal((await call(administrator.id, 'DELETE', `/admin/invites/${second.body.invite.id}`)).status, 200,
    'any administrator can revoke any invitation');

  // ---- malformed bodies are 400s, not 500s ----
  assert.equal((await call(memberId, 'POST', '/settings/password', { current: {}, next: 'another-long-password' })).status, 400);
  assert.equal((await call(memberId, 'POST', '/settings/2fa/disable', { password: {} })).status, 400);

  // ---- second factor: replay, replace/disable need the factor, admin reset ----
  const setup = await call(memberId, 'POST', '/settings/2fa/setup', { password: memberPassword });
  assert.equal(setup.status, 200);
  const step = Math.floor(Date.now() / 30_000);
  const enabled = await call(memberId, 'POST', '/settings/2fa/enable', { code: totpAt(setup.body.secret, step) });
  assert.equal(enabled.status, 200);
  const recoveryCodes = enabled.body.recoveryCodes as string[];
  assert.equal(recoveryCodes.length, 10);
  for (const code of recoveryCodes) assert.match(code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);

  assert.equal(await auth.login('member', memberPassword, '127.0.0.1', totpAt(setup.body.secret, step)), null,
    'the enrolment code cannot be replayed as a login code');
  const next = totpAt(setup.body.secret, step + 1);
  const signedIn = await auth.login('member', memberPassword, '127.0.0.1', next);
  assert.ok(signedIn && 'token' in signedIn);
  assert.equal(await auth.login('member', memberPassword, '127.0.0.1', next), null, 'an accepted code works once');

  assert.equal((await call(memberId, 'POST', '/settings/2fa/disable', { password: memberPassword })).status, 400);
  assert.equal((await call(memberId, 'POST', '/settings/2fa/setup', { password: memberPassword })).status, 400,
    'an active factor cannot be replaced with the password alone');
  assert.equal((await call(memberId, 'POST', '/settings/2fa/disable', { password: memberPassword, code: next })).status, 403);
  assert.equal(userRow(memberId).totp_enabled, 1);

  // Every issued recovery code is usable at login — lower-cased and without dashes too.
  const viaRecovery = await auth.login('member', memberPassword, '127.0.0.1', recoveryCodes[0].toLowerCase().replace(/-/g, ''));
  assert.ok(viaRecovery && 'token' in viaRecovery);
  assert.equal(await auth.login('member', memberPassword, '127.0.0.1', recoveryCodes[0]), null, 'recovery codes are one-time');
  assert.equal((await call(memberId, 'POST', '/settings/2fa/disable', { password: memberPassword, code: recoveryCodes[1] })).status, 200);
  assert.equal(userRow(memberId).totp_enabled, 0);

  // A recovery code issued before 1.9.3 that contains "_" still signs in.
  const legacyCode = 'AB_D-EF12-GH_4';
  const again = await call(memberId, 'POST', '/settings/2fa/setup', { password: memberPassword });
  const laterStep = Math.floor(Date.now() / 30_000) + 1;
  db.prepare('UPDATE users SET totp_last_step=0 WHERE id=?').run(memberId);
  assert.equal((await call(memberId, 'POST', '/settings/2fa/enable', { code: totpAt(again.body.secret, laterStep) })).status, 200);
  db.prepare('UPDATE users SET totp_recovery_codes=? WHERE id=?').run(JSON.stringify([
    crypto.createHash('sha256').update(legacyCode.replace(/-/g, '')).digest('hex'),
  ]), memberId);
  const legacy = await auth.login('member', memberPassword, '127.0.0.1', legacyCode);
  assert.ok(legacy && 'token' in legacy);

  assert.equal((await call(administrator.id, 'POST', `/admin/users/${administrator.id}/reset-2fa`)).status, 400);
  const reset = await call(administrator.id, 'POST', `/admin/users/${memberId}/reset-2fa`);
  assert.equal(reset.status, 200);
  assert.equal(reset.body.twoFactorEnabled, false);
  assert.equal((await call(administrator.id, 'POST', `/admin/users/${memberId}/reset-2fa`)).status, 409);
  const passwordOnly = await auth.login('member', memberPassword, '127.0.0.1');
  assert.ok(passwordOnly && 'token' in passwordOnly);
});
