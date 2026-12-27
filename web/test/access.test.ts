import { describe, expect, it } from 'vitest';
import { canOpen, userCanOpen } from '../src/lib/access';

describe('page access rules shared by sidebar, dashboard and search palette', () => {
  it('hides feature pages that are switched off for the account', () => {
    const features = { photos: false, ai: false, create: false, audiobooks: false };
    expect(canOpen(features, '/photos')).toBe(false);
    expect(canOpen(features, '/files')).toBe(true);
    for (const to of ['/assistant', '/ai-images', '/music-studio', '/documents', '/spreadsheets', '/podcasts']) {
      expect(userCanOpen({ role: 'user', features }, to)).toBe(false);
    }
    expect(userCanOpen({ role: 'user', features }, '/settings')).toBe(true);
    expect(userCanOpen({ role: 'user', features: undefined }, '/photos')).toBe(true);
  });

  it('keeps admin destinations away from members, including deep links', () => {
    expect(userCanOpen({ role: 'user', features: {} }, '/backups')).toBe(false);
    expect(userCanOpen({ role: 'user', features: {} }, '/admin/users?tab=1')).toBe(false);
    expect(userCanOpen({ role: 'admin', features: {} }, '/backups')).toBe(true);
    expect(userCanOpen(null, '/automations')).toBe(false);
    expect(userCanOpen({ role: 'user', features: { ai: false } }, '/assistant?q=hello')).toBe(false);
  });

  it('opens collections while any media library remains', () => {
    expect(canOpen({ videos: false, movies: false, tv: false, music: false }, '/collections')).toBe(false);
    expect(canOpen({ videos: false, movies: false, tv: false }, '/collections')).toBe(true);
  });
});
