import { NAV, isOnPage } from './nav';

/** What a device is doing, in words. Older clients send the bare tab title "Aerie", which says nothing. */
export function activityLabel(activity: { title?: unknown; path?: unknown } | null | undefined): string {
  const title = typeof activity?.title === 'string' ? activity.title.trim() : '';
  if (title && title !== 'Aerie') return title;
  const path = typeof activity?.path === 'string' ? activity.path.split(/[?#]/, 1)[0] : '';
  return NAV.flatMap(group => group.items).find(item => isOnPage(path, item.to))?.label || 'Aerie is open';
}
