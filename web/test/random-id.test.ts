import { afterEach, expect, it, vi } from 'vitest';
import { randomId } from '../src/lib/random-id';

afterEach(() => vi.unstubAllGlobals());

it('uses crypto.randomUUID when the context is secure', () => {
  vi.stubGlobal('crypto', { randomUUID: () => '11111111-1111-4111-8111-111111111111' });
  expect(randomId()).toBe('11111111-1111-4111-8111-111111111111');
});

it('still returns a v4 uuid on a plain-http origin where randomUUID is missing', () => {
  vi.stubGlobal('crypto', { getRandomValues: (a: Uint8Array) => { for (let i = 0; i < a.length; i++) a[i] = (i * 37 + 11) & 255; return a; } });
  expect(randomId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

it('survives a randomUUID that throws and a missing crypto object', () => {
  vi.stubGlobal('crypto', { randomUUID: () => { throw new Error('insecure'); } });
  expect(randomId().length).toBeGreaterThan(10);
  vi.stubGlobal('crypto', undefined);
  expect(randomId()).not.toBe(randomId());
});
