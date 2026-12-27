import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import {
  generateRecoveryCode, generateSecret, recoveryCodeCandidates, recoveryCodeHash, verify, verifyStep,
} from '../src/services/totp.js';
import { aiModeWithin, validateQuota } from '../src/lib/validation.js';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function codeAt(secretBase32: string, step: number): string {
  let bits = '';
  for (const char of secretBase32) bits += B32.indexOf(char).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g)!.map(byte => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = crypto.createHmac('sha1', key).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0xf;
  return ((hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).toString().padStart(6, '0');
}

test('every generated recovery code survives the login normalisation', () => {
  for (let index = 0; index < 500; index++) {
    const code = generateRecoveryCode();
    assert.match(code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    const stored = recoveryCodeHash(code);
    assert.ok(recoveryCodeCandidates(code).includes(stored));
    assert.ok(recoveryCodeCandidates(code.toLowerCase().replace(/-/g, ' ')).includes(stored));
  }
});

test('recovery codes issued before 1.9.3 keep working, including ones containing "_"', () => {
  const legacyStored = (code: string) => crypto.createHash('sha256').update(code.replace(/-/g, '')).digest('hex');
  for (const code of ['AB_D-EF12-GH_4', 'ABCD-EF12-GH34', 'A-CD-EF12-GH34']) {
    assert.ok(recoveryCodeCandidates(code).includes(legacyStored(code)), code);
    assert.ok(recoveryCodeCandidates(code.toLowerCase()).includes(legacyStored(code)), code);
  }
  assert.equal(recoveryCodeCandidates('WRONG-CODE-0000').includes(legacyStored('ABCD-EF12-GH34')), false);
});

test('an accepted TOTP step cannot be replayed', () => {
  const secret = generateSecret();
  const now = Date.now();
  const step = Math.floor(now / 30_000);
  const code = codeAt(secret, step);
  assert.equal(verify(secret, code), true);
  assert.equal(verifyStep(secret, code, 0, now), step);
  assert.equal(verifyStep(secret, code, step, now), null, 'same step again');
  assert.equal(verifyStep(secret, codeAt(secret, step - 1), step, now), null, 'older step after a newer one');
  assert.equal(verifyStep(secret, codeAt(secret, step + 1), step, now), step + 1);
  assert.equal(verifyStep(secret, codeAt(secret, step + 5), 0, now), null, 'outside the drift window');
  assert.equal(verifyStep(secret, {} as any, 0, now), null);
});

test('AI mode ceiling orders modes from disabled to external_allowed', () => {
  assert.equal(aiModeWithin('external_allowed', 'disabled'), false);
  assert.equal(aiModeWithin('local_only', 'disabled'), false);
  assert.equal(aiModeWithin('disabled', 'disabled'), true);
  assert.equal(aiModeWithin('ask_before_send', 'local_only'), false);
  assert.equal(aiModeWithin('local_only', 'ask_before_send'), true);
  assert.equal(aiModeWithin('external_allowed', 'external_allowed'), true);
  assert.equal(aiModeWithin('external_allowed', null), true, 'no ceiling recorded (pre-upgrade account)');
});

test('a zero quota is rejected instead of silently meaning unlimited', () => {
  assert.equal(validateQuota(null), null);
  assert.equal(validateQuota(''), null);
  assert.equal(validateQuota(400_000_000), 400_000_000);
  assert.throws(() => validateQuota(0), /storage_quota_invalid/);
  assert.throws(() => validateQuota(-1), /storage_quota_invalid/);
  assert.throws(() => validateQuota(1.5), /storage_quota_invalid/);
});
