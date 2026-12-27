import { describe, expect, it } from 'vitest';
import { mediaLanding, NAV, sectionOf, visibleNav } from '../src/lib/nav';
import { hasTranslation } from '../src/lib/i18n';
import type { AppCapabilities } from '../src/lib/model';

const caps = (over: Partial<AppCapabilities> = {}) => ({ mediaLibrary: true, audiobookLibrary: true, mediaRequests: true, musicRequests: true,
  assistant: true, imageGeneration: true, musicGeneration: true, ...over }) as AppCapabilities;
const paths = (groups: ReturnType<typeof visibleNav>) => groups.flatMap(group => group.items).map(item => item.to);
/** What somebody sees when Aerie opens: loose pages plus closed submenus. */
const rows = (groups: ReturnType<typeof visibleNav>) => groups.flatMap(group => group.section ? [group.section] : group.items.map(item => item.label));

describe('navigation model', () => {
  it('has a Dutch label for every nav label and section', () => {
    const labels = NAV.flatMap(group => [...(group.section ? [group.section] : []), ...group.items.map(item => item.label)]);
    for (const extra of ['Home', 'More', 'Media']) labels.push(extra);
    expect(labels.filter(label => !hasTranslation(label))).toEqual([]);
  });

  it('opens with a short menu: four pages and a few closed submenus', () => {
    const member = visibleNav({ isAdmin: false, features: {}, capabilities: caps() });
    expect(rows(member)).toEqual(['Home', 'Watch', 'Listen', 'Photos', 'Files', 'Steps', 'Library', 'Create', 'System']);
    const admin = visibleNav({ isAdmin: true, features: {}, capabilities: caps() });
    expect(rows(admin)).toEqual([...rows(member), 'Admin']);
    for (const to of ['/monitoring', '/admin', '/backups', '/jobs', '/sync', '/podcasts', '/integrations']) expect(paths(admin)).toContain(to);
  });

  it('knows which submenu holds the current page', () => {
    const groups = visibleNav({ isAdmin: false, features: {}, capabilities: caps() });
    expect(sectionOf(groups, '/')).toBeNull();
    expect(sectionOf(groups, '/photos')).toBeNull();
    expect(sectionOf(groups, '/audiobooks')).toBe('Listen');
    expect(sectionOf(groups, '/studio/photocraft')).toBe('Create');
  });

  it('shows a page instead of a submenu with one entry', () => {
    const groups = visibleNav({ isAdmin: false, features: {}, capabilities: caps({ mediaLibrary: false, audiobookLibrary: true }) });
    expect(rows(groups)).not.toContain('Watch');
    expect(rows(visibleNav({ isAdmin: false, features: { audiobooks: false }, capabilities: caps() }))).toContain('Music');
  });

  it('keeps admin pages out of the member nav', () => {
    const all = paths(visibleNav({ isAdmin: false, features: {}, capabilities: caps() }));
    for (const to of ['/monitoring', '/admin', '/backups', '/automations', '/library-tools', '/integrations']) expect(all).not.toContain(to);
    expect(all).toContain('/settings');
    // one entry per image tool
    expect(all.filter(to => ['/studio', '/ai-images', '/image-editor', '/studio/photocraft'].includes(to))).toEqual(['/studio', '/ai-images', '/image-editor']);
  });

  it('shows Podcasts only with the audiobook library and respects feature flags', () => {
    expect(paths(visibleNav({ isAdmin: false, features: {}, capabilities: caps({ audiobookLibrary: false }) }))).not.toContain('/podcasts');
    expect(paths(visibleNav({ isAdmin: false, features: { audiobooks: false }, capabilities: caps() }))).not.toContain('/podcasts');
    expect(paths(visibleNav({ isAdmin: false, features: {}, capabilities: caps() }))).toContain('/podcasts');
  });

  it('lands the Media tab on the first media page the member may open', () => {
    expect(mediaLanding({ isAdmin: false, features: {}, capabilities: caps() })).toBe('/movies');
    expect(mediaLanding({ isAdmin: false, features: { movies: false, tv: false }, capabilities: caps() })).toBe('/music');
    expect(mediaLanding({ isAdmin: false, features: {}, capabilities: caps({ mediaLibrary: false }) })).toBe('/audiobooks');
    expect(mediaLanding({ isAdmin: false, features: {}, capabilities: caps({ mediaLibrary: false, audiobookLibrary: false }) })).toBeNull();
  });
});
