import type { User, UserFeatures } from './model';

// One source of truth for "may this account open that page": the sidebar, the
// route guard, the dashboard and the search palette must never disagree.
export const ADMIN_ONLY = new Set(['/admin', '/integrations', '/library-tools', '/automations', '/backups']);
const PATH_FEATURE: Partial<Record<string, Exclude<keyof UserFeatures, 'autoRequest'>>> = {
  '/files': 'files', '/photos': 'photos', '/videos': 'videos', '/movies': 'movies', '/tv': 'tv', '/music': 'music', '/speakers': 'music',
  '/audiobooks': 'audiobooks', '/podcasts': 'audiobooks', '/requests': 'requests', '/sync': 'sync',
  '/time-machine': 'files',
  '/documents': 'create', '/spreadsheets': 'create', '/image-editor': 'create', '/studio': 'create', '/studio/photocraft': 'create',
  '/ai-images': 'ai', '/music-studio': 'ai', '/assistant': 'ai',
};
export const canOpen = (features: UserFeatures | undefined, path: string) => {
  if (path === '/collections') return (['videos', 'movies', 'tv', 'music'] as const).some(key => features?.[key] !== false);
  const key = PATH_FEATURE[path];
  return !key || features?.[key] !== false;
};
/** Feature flags plus role, for a full path such as "/assistant?q=hi". */
export function userCanOpen(user: Pick<User, 'role' | 'features'> | null | undefined, to: string): boolean {
  const root = `/${to.split(/[/?#]/)[1] || ''}`;
  return !(ADMIN_ONLY.has(root) && user?.role !== 'admin') && canOpen(user?.features, root);
}
