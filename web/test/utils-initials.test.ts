import { expect, it } from 'vitest';
import { initials } from '../src/lib/utils';

it('uses the first Unicode letter or digit and skips emoji-only words', () => {
  expect(initials('Ann Smith')).toBe('AS');
  expect(initials('👟Ann 🏃Smith')).toBe('AS');
  expect(initials('👟 🏃 Ann Smith')).toBe('AS');
  expect(initials('éva 2fast')).toBe('É2');
  expect(initials('𐐨name Smith')).toBe('𐐀S');
  expect(initials('👟 🏃')).toBe('');
});
