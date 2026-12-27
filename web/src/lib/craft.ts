import { api } from './api';
import type { CraftApp } from './model';

// The installed Craft apps rarely change: fetch once per page load and share.
let pending: Promise<CraftApp[]> | null = null;
export function loadCraftApps(): Promise<CraftApp[]> {
  if (!pending) pending = api.craft.apps().catch(error => { pending = null; throw error; });
  return pending;
}
/** The same list where the apps are only an extra: empty when it cannot be loaded. */
export const craftApps = (): Promise<CraftApp[]> => loadCraftApps().catch(() => []);

export const extOf = (name: string) => (name.includes('.') ? name.split('.').pop()!.toLowerCase() : '');

/** Craft apps that can open this file name, best match (native format) first. */
export function appsFor(apps: CraftApp[], name: string): CraftApp[] {
  const ext = extOf(name);
  if (!ext) return [];
  return apps.filter(a => a.opens.includes(ext)).sort((a, b) => Number(b.native === ext) - Number(a.native === ext));
}

export const studioUrl = (appId: string, path?: string) => `/studio/${appId}${path ? `?path=${encodeURIComponent(path)}` : ''}`;

export type SavePlan = { kind: 'replace' | 'beside' | 'ask'; dir: string; name: string; /** The opened file it lands next to. */ beside?: string };
type OpenFile = { path: string; name: string };
const folderOf = (path: string) => path.replace(/\/[^/]*$/, '') || '/';
const stemOf = (name: string) => name.toLowerCase().replace(/\.[^.]*$/, '');

/** Where a file the editor saves should go. Only the opened file of that same name is
 * replaced: several files can be open, or placed into one another. `answers` holds
 * what the member chose earlier for a document the editor knows under another name. */
export function planSave(name: string, opened: OpenFile[], answers: Map<string, { dir: string; name: string }>, current: OpenFile | null, defaultDir: string): SavePlan {
  const key = name.toLowerCase();
  const answer = answers.get(key);
  if (answer) return { kind: 'ask', ...answer };
  const [same, ...others] = opened.filter(f => f.name.toLowerCase() === key);
  // Two opened files with one name in different folders: only the member knows which.
  if (same) return { kind: others.length ? 'ask' : 'replace', dir: folderOf(same.path), name: same.name };
  const beside = opened.find(f => stemOf(f.name) === stemOf(name)) || current;
  // `current` with this name but not in `opened`: a file of this computer took its place.
  return beside && beside.name.toLowerCase() !== key ? { kind: 'beside', dir: folderOf(beside.path), name, beside: beside.name } : { kind: 'ask', dir: defaultDir, name };
}
