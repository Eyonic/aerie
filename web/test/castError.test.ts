import { describe, expect, it } from 'vitest';
import { castErrorText } from '../src/lib/castError';

describe('castErrorText', () => {
  it('never shows a code to the viewer', () => {
    for (const code of ['device_has_no_screen', 'cast_session_forbidden', 'unknown_device', 'tv_not_responding', 'tv_did_not_start', 'tv_cannot_jump', 'tv_cannot_play_this', 'tv_refused_Play_716', 'cast_home_only', 'cast_no_public_address', 'server_error', '']) {
      const text = castErrorText(new Error(code), 'Living room');
      expect(text).toContain('Living room');
      expect(text).not.toMatch(/_/);
    }
    expect(castErrorText(undefined, 'Living room')).toContain('Try again');
  });

  it('knows an error that carries a reference of the server', () => {
    expect(castErrorText(new Error('tv_not_responding (reference 1a2b3c4d)'), 'TV')).toBe(castErrorText(new Error('tv_not_responding'), 'TV'));
  });
});
