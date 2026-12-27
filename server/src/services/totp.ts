// RFC 6238 TOTP (authenticator-app 2FA) implemented with node:crypto — no deps.
import crypto from 'node:crypto';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function generateSecret(): string {
  const bytes = crypto.randomBytes(20);
  let bits = '', out = '';
  for (const b of bytes) bits += b.toString(2).padStart(8, '0');
  for (let i = 0; i + 5 <= bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5), 2)];
  return out;
}

function base32Decode(s: string): Buffer {
  const clean = s.replace(/=+$/, '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = '';
  for (const c of clean) { const v = B32.indexOf(c); if (v < 0) continue; bits += v.toString(2).padStart(5, '0'); }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}

function hotp(secret: Buffer, counter: number): string {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', secret).update(buf).digest();
  const off = hmac[hmac.length - 1] & 0xf;
  const code = ((hmac[off] & 0x7f) << 24) | ((hmac[off + 1] & 0xff) << 16) | ((hmac[off + 2] & 0xff) << 8) | (hmac[off + 3] & 0xff);
  return (code % 1_000_000).toString().padStart(6, '0');
}

// Returns the matched 30-second step so callers can persist it and refuse the
// same (or an older) code a second time; `afterStep` is the last accepted step.
export function verifyStep(secretBase32: string, token: string, afterStep = 0, now = Date.now()): number | null {
  if (typeof token !== 'string' || !/^\d{6}$/.test(token.trim())) return null;
  const secret = base32Decode(secretBase32);
  const current = Math.floor(now / 30_000);
  for (let w = -1; w <= 1; w++) { // ±30s clock drift tolerance
    const step = current + w;
    if (step > afterStep && hotp(secret, step) === token.trim()) return step;
  }
  return null;
}

export function verify(secretBase32: string, token: string): boolean {
  return verifyStep(secretBase32, token) !== null;
}

// Recovery codes: unambiguous A–Z/2–9 only. Codes issued before 1.9.3 came from
// upper-cased base64url and may contain "_" (their stored hash kept it), so
// verification also tries the legacy normalisation.
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateRecoveryCode(): string {
  let value = '';
  for (let i = 0; i < 12; i++) value += RECOVERY_ALPHABET[crypto.randomInt(RECOVERY_ALPHABET.length)];
  return `${value.slice(0, 4)}-${value.slice(4, 8)}-${value.slice(8, 12)}`;
}

function recoveryDigest(normalized: string): string {
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

export function recoveryCodeHash(code: string): string {
  return recoveryDigest(String(code).toUpperCase().replace(/[^A-Z0-9]/g, ''));
}

export function recoveryCodeCandidates(code: unknown): string[] {
  const upper = String(code ?? '').toUpperCase();
  return [...new Set([recoveryCodeHash(upper), recoveryDigest(upper.replace(/[^A-Z0-9_]/g, ''))])];
}

export function otpauthUri(secret: string, account: string, issuer = 'Aerie'): string {
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}
