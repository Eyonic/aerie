import { describe, expect, it } from 'vitest';
import { officeErrorMessage } from '../src/lib/office-errors';

describe('office error messages', () => {
  it('tells what to do with a file that has a password or an old format', () => {
    expect(officeErrorMessage(new Error('office_file_password_protected'), 'x')).toContain('has a password');
    expect(officeErrorMessage(new Error('office_file_old_format'), 'x')).toContain('save it as .docx or .xlsx');
    expect(officeErrorMessage(new Error('office_file_too_large'), 'x')).toContain('24 MB');
  });
  it('never shows an unknown machine code', () => {
    expect(officeErrorMessage(new Error('server_error'), 'Try again.')).toBe('Try again.');
  });
});
