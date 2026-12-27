// The app's navigation model, shared by the desktop sidebar, the phone bottom bar
// and its "More" sheet. Access is decided by lib/access (role + feature flags) and
// the server's capabilities; this file only decides WHERE things show.
import React from 'react';
import { NavIcon } from './navIcons';
import { ADMIN_ONLY, canOpen } from './access';
import type { AppCapabilities, UserFeatures } from './model';

export interface NavItem {
  to: string;
  label: string;
  icon: React.ReactElement;
  /** Members can open the page, but it is admin clutter in their nav (Monitoring). */
  adminNav?: boolean;
}
/** Without a section the items always show; with one they form a submenu that starts closed. */
export interface NavGroup { section?: string; icon?: React.ReactElement; items: NavItem[] }

export const NAV: NavGroup[] = [
  { items: [{ to: '/', label: 'Home', icon: <NavIcon.Dashboard size={23} /> }] },
  { section: 'Watch', icon: <NavIcon.Watch size={23} />, items: [
    { to: '/movies', label: 'Movies', icon: <NavIcon.Movie size={21} /> },
    { to: '/tv', label: 'TV Shows', icon: <NavIcon.TV size={21} /> },
    { to: '/videos', label: 'Videos', icon: <NavIcon.Video size={21} /> },
  ] },
  { section: 'Listen', icon: <NavIcon.Listen size={23} />, items: [
    { to: '/music', label: 'Music', icon: <NavIcon.Music size={21} /> },
    { to: '/audiobooks', label: 'Audiobooks', icon: <NavIcon.Book size={21} /> },
    { to: '/podcasts', label: 'Podcasts', icon: <NavIcon.Podcast size={21} /> },
  ] },
  { items: [
    { to: '/photos', label: 'Photos', icon: <NavIcon.Photos size={23} /> },
    { to: '/files', label: 'Files', icon: <NavIcon.Files size={23} /> },
    { to: '/steps', label: 'Steps', icon: <NavIcon.Steps size={23} /> },
  ] },
  { section: 'Library', icon: <NavIcon.Library size={23} />, items: [
    { to: '/requests', label: 'Requests', icon: <NavIcon.PlusRequest size={21} /> },
    { to: '/downloads', label: 'Downloads', icon: <NavIcon.Download size={21} /> },
    { to: '/collections', label: 'Collections', icon: <NavIcon.Star size={21} /> },
    { to: '/history', label: 'History', icon: <NavIcon.Clock size={21} /> },
  ] },
  // PhotoCraft (the old "Photo Editor" entry) lives inside Creative Studio; one
  // entry per tool, named like the page it opens.
  { section: 'Create', icon: <NavIcon.Create size={23} />, items: [
    { to: '/assistant', label: 'AI Assistant', icon: <NavIcon.Robot size={21} /> },
    { to: '/documents', label: 'Documents', icon: <NavIcon.Doc size={21} /> },
    { to: '/spreadsheets', label: 'Spreadsheets', icon: <NavIcon.Sheet size={21} /> },
    { to: '/studio', label: 'Creative Studio', icon: <NavIcon.Brush size={21} /> },
    { to: '/ai-images', label: 'AI Images', icon: <NavIcon.Image size={21} /> },
    { to: '/image-editor', label: 'AI Retouch', icon: <NavIcon.Crop size={21} /> },
    { to: '/music-studio', label: 'AI Music Studio', icon: <NavIcon.MusicSpark size={21} /> },
  ] },
  { section: 'System', icon: <NavIcon.System size={23} />, items: [
    { to: '/settings', label: 'Settings', icon: <NavIcon.Settings size={21} /> },
    { to: '/jobs', label: 'Action Centre', icon: <NavIcon.Bell size={21} /> },
    { to: '/devices', label: 'Devices & Continuity', icon: <NavIcon.Device size={21} /> },
    { to: '/speakers', label: 'Speakers', icon: <NavIcon.Volume size={21} /> },
    { to: '/sync', label: 'Folder Sync', icon: <NavIcon.Refresh size={21} /> },
    { to: '/time-machine', label: 'Time Machine', icon: <NavIcon.TimeMachine size={21} /> },
    { to: '/get-apps', label: 'Get the Apps', icon: <NavIcon.GetApps size={21} /> },
  ] },
  { section: 'Admin', icon: <NavIcon.Admin size={23} />, items: [
    { to: '/admin', label: 'Users & server', icon: <NavIcon.Users size={21} /> },
    { to: '/monitoring', label: 'Monitoring', icon: <NavIcon.Monitor size={21} />, adminNav: true },
    { to: '/automations', label: 'System Tasks', icon: <NavIcon.Bolt size={21} /> },
    { to: '/backups', label: 'Backups', icon: <NavIcon.Backup size={21} /> },
    { to: '/library-tools', label: 'Library Tools', icon: <NavIcon.Tools size={21} /> },
    { to: '/integrations', label: 'Integrations', icon: <NavIcon.Link size={21} /> },
  ] },
];

const CAPABILITY_PATHS: Partial<Record<string, (capabilities: AppCapabilities) => boolean>> = {
  '/videos': value => value.mediaLibrary,
  '/movies': value => value.mediaLibrary,
  '/tv': value => value.mediaLibrary,
  '/music': value => value.mediaLibrary,
  '/audiobooks': value => value.audiobookLibrary,
  '/podcasts': value => value.audiobookLibrary,
  '/requests': value => value.mediaRequests || value.musicRequests,
  '/collections': value => value.mediaLibrary,
  '/assistant': value => value.assistant,
  '/ai-images': value => value.imageGeneration,
  '/music-studio': value => value.musicGeneration,
  '/speakers': value => value.speakers === true,
};
export const hasCapability = (capabilities: AppCapabilities | null, path: string) => {
  const check = CAPABILITY_PATHS[path];
  return !check || capabilities === null || check(capabilities);
};

export interface NavViewer { isAdmin: boolean; features?: UserFeatures; capabilities: AppCapabilities | null }

export const navItemVisible = (item: NavItem, viewer: NavViewer) =>
  (!ADMIN_ONLY.has(item.to) || viewer.isAdmin) && (!item.adminNav || viewer.isAdmin)
  && canOpen(viewer.features, item.to) && hasCapability(viewer.capabilities, item.to);

/** The nav this viewer gets. Empty groups are dropped, and a submenu that would
 * hold a single page becomes that page. */
export function visibleNav(viewer: NavViewer, groups: NavGroup[] = NAV): NavGroup[] {
  return groups
    .map(group => ({ ...group, items: group.items.filter(item => navItemVisible(item, viewer)) }))
    .filter(group => group.items.length > 0)
    .map(group => group.section && group.items.length === 1 ? { items: group.items } : group);
}

export const isOnPage = (pathname: string, to: string) => pathname === to || (to !== '/' && pathname.startsWith(to + '/'));
/** The submenu that holds the current page, if any. */
export const sectionOf = (groups: NavGroup[], pathname: string): string | null =>
  groups.find(group => group.section && group.items.some(item => isOnPage(pathname, item.to)))?.section || null;

/** Where the phone "Media" tab lands: the first media page this viewer may open. */
const MEDIA_LANDINGS = ['/movies', '/tv', '/music', '/videos', '/audiobooks', '/podcasts'];
export function mediaLanding(viewer: NavViewer): string | null {
  return MEDIA_LANDINGS.find(to => canOpen(viewer.features, to) && hasCapability(viewer.capabilities, to)) || null;
}
export const MEDIA_TAB_PATHS = /^\/(movies|tv|music|videos|audiobooks|podcasts)(\/|$)/;
