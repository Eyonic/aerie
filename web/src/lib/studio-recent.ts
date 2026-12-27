// "Recent files" on the Creative Studio launcher: what this member opened or
// saved in a Craft app, newest first. Per account, in this browser only (it is a
// convenience list; the files themselves live in Files).
import { accountScopedStorageKey } from './account-storage';

export interface StudioRecent { path: string; name: string; appId: string; at: number; saved?: boolean }

const MAX = 12;

function storageKey(accountId: number): string | null {
  try {
    return accountScopedStorageKey('aerie-studio-recent', accountId, typeof location !== 'undefined' ? location.origin : 'http://localhost');
  } catch { return null; }
}

export function readStudioRecents(accountId: number | undefined, storage: Storage | null = safeLocalStorage()): StudioRecent[] {
  const key = accountId ? storageKey(accountId) : null;
  if (!key || !storage) return [];
  try {
    const list = JSON.parse(storage.getItem(key) || '[]');
    return Array.isArray(list) ? list.filter(isRecent).slice(0, MAX) : [];
  } catch { return []; }
}

/** Moves (or adds) the path to the front. */
export function addStudioRecent(list: StudioRecent[], entry: StudioRecent): StudioRecent[] {
  return [entry, ...list.filter(item => item.path !== entry.path)].slice(0, MAX);
}

export function rememberStudioFile(accountId: number | undefined, entry: Omit<StudioRecent, 'at'> & { at?: number }, storage: Storage | null = safeLocalStorage()): void {
  const key = accountId ? storageKey(accountId) : null;
  if (!key || !storage) return;
  const next = addStudioRecent(readStudioRecents(accountId, storage), { ...entry, at: entry.at ?? Date.now() });
  try { storage.setItem(key, JSON.stringify(next)); } catch { /* quota / private mode */ }
}

export function forgetStudioFile(accountId: number | undefined, path: string, storage: Storage | null = safeLocalStorage()): StudioRecent[] {
  const key = accountId ? storageKey(accountId) : null;
  if (!key || !storage) return [];
  const next = readStudioRecents(accountId, storage).filter(item => item.path !== path);
  try { storage.setItem(key, JSON.stringify(next)); } catch { /* ignore */ }
  return next;
}

function isRecent(value: any): value is StudioRecent {
  return !!value && typeof value.path === 'string' && value.path.startsWith('/') && typeof value.name === 'string'
    && typeof value.appId === 'string' && /^[a-z0-9-]{1,40}$/.test(value.appId) && Number.isFinite(value.at);
}

function safeLocalStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}
