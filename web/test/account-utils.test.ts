import { afterEach, describe, expect, it, vi } from 'vitest';
import { accountErrorMessage, formatRelative, parseUtcTs } from '../src/lib/utils';

describe('server timestamps', () => {
  afterEach(() => vi.useRealTimers());

  it('reads zone-less SQLite datetimes as UTC and leaves other shapes alone', () => {
    expect(parseUtcTs('2026-07-04 09:03:18')).toBe('2026-07-04T09:03:18Z');
    expect(parseUtcTs('2026-07-04T09:03:18.000Z')).toBe('2026-07-04T09:03:18.000Z');
    expect(parseUtcTs('2026-07-04T09:03:18+02:00')).toBe('2026-07-04T09:03:18+02:00');
    expect(parseUtcTs('2026-07-04')).toBe('2026-07-04');
    expect(parseUtcTs(null)).toBe('');
  });

  it('formats "last seen" relative to UTC regardless of the viewer time zone', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-04T09:05:18Z'));
    expect(formatRelative('2026-07-04 09:03:18')).toBe('2m ago');
    expect(formatRelative('2026-07-04T09:03:18Z')).toBe('2m ago');
  });
});

describe('account error messages', () => {
  it('never shows a raw error code', () => {
    expect(accountErrorMessage('password_too_short')).toMatch(/12 characters/);
    expect(accountErrorMessage('wrong_password')).toMatch(/incorrect/);
    expect(accountErrorMessage('some_unknown_code', 'Could not save.')).toBe('Could not save.');
    expect(accountErrorMessage(undefined, 'Could not save.')).toBe('Could not save.');
    expect(accountErrorMessage('Server error (reference 12ab34cd)')).toBe('Server error (reference 12ab34cd)');
  });
});
