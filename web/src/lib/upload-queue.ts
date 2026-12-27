import { create } from 'zustand';
import { api } from './api';
import { randomId } from './random-id';

export interface UploadItem {
  id: string; name: string; relativePath: string; targetPath: string; size: number;
  lastModified: number; pct: number; status: 'queued' | 'uploading' | 'done' | 'error' | 'cancelled';
  file?: File; controller: AbortController; error?: string;
}
export const useUploadQueue = create<{ items: UploadItem[] }>(() => ({ items: [] }));
let account: number | undefined;
let generation = 0;
const active = new Set<string>();
const storageKey = () => `aerie_upload_queue:${account}`;
let batching = false;
function persist() {
  if (!account || batching) return;
  try {
    localStorage.setItem(storageKey(), JSON.stringify(useUploadQueue.getState().items
      .filter(item => item.status !== 'done').map(({ file, controller, ...item }) => item)));
  } catch { /* live queue remains usable when storage is full */ }
}
/** Cancel or retry many at once: the whole queue is saved once, not again for every file. */
export function uploadBatch(run: () => void) {
  batching = true;
  try { run(); } finally { batching = false; persist(); }
}
function update(id: string, patch: Partial<UploadItem>) {
  useUploadQueue.setState(state => ({ items: state.items.map(item => item.id === id ? { ...item, ...patch } : item) }));
}
export function setUploadAccount(id?: number) {
  if (account === id) return;
  persist(); generation++;
  for (const item of useUploadQueue.getState().items) item.controller.abort();
  active.clear(); account = id;
  let items: UploadItem[] = [];
  try {
    if (id) items = JSON.parse(localStorage.getItem(storageKey()) || '[]').slice(0, 10000)
      .filter((item: any) => typeof item.name === 'string' && typeof item.targetPath === 'string')
      .map((item: any) => ({ ...item, file: undefined, controller: new AbortController(), status: 'error',
        error: 'Select the original file to resume. Your browser needs access again.' }));
  } catch { /* invalid local metadata is disposable */ }
  useUploadQueue.setState({ items });
}
export function enqueueUploads(targetPath: string, files: File[], relativePaths?: string[]) {
  if (!account) throw new Error('Sign in before uploading.');
  const items: UploadItem[] = files.map((file, index) => ({
    id: randomId(), name: relativePaths?.[index] || file.webkitRelativePath || file.name,
    relativePath: relativePaths?.[index] || file.webkitRelativePath || file.name,
    targetPath, size: file.size, lastModified: file.lastModified, file,
    pct: 0, status: 'queued', controller: new AbortController(),
  }));
  useUploadQueue.setState(state => ({ items: [...state.items, ...items] }));
  persist(); pump();
}
function pump() {
  const epoch = generation;
  while (active.size < 2) {
    const item = useUploadQueue.getState().items.find(row => row.status === 'queued' && !active.has(row.id));
    if (!item) break;
    active.add(item.id); update(item.id, { status: 'uploading', error: undefined });
    void (async () => {
      try {
        if (!item.file) throw new Error('Select the original file to resume.');
        await api.files.upload(item.targetPath, [item.file], [item.relativePath],
          pct => { if (epoch === generation) update(item.id, { pct }); }, item.controller.signal);
        if (epoch !== generation) return;
        update(item.id, { status: 'done', pct: 100, file: undefined });
        window.dispatchEvent(new Event('aerie:upload-complete'));
      } catch (error: any) {
        if (epoch !== generation) return;
        update(item.id, { status: item.controller.signal.aborted ? 'cancelled' : 'error',
          error: item.controller.signal.aborted ? 'Cancelled. Retry to upload again.' : error?.message || 'Connection lost. Retry to resume.' });
      } finally {
        if (epoch === generation) { active.delete(item.id); persist(); pump(); }
      }
    })();
  }
}
export function retryUpload(id: string, file?: File) {
  const item = useUploadQueue.getState().items.find(row => row.id === id);
  if (!item || active.has(id) || !['error', 'cancelled'].includes(item.status)) return;
  if (file && (file.size !== item.size || file.lastModified !== item.lastModified || file.name !== item.name.split('/').at(-1))) {
    update(id, { error: 'This file differs from the original. Select the original file, or start a new upload.' }); return;
  }
  update(id, { file: file || item.file, status: 'queued', controller: new AbortController(), error: undefined });
  persist(); pump();
}
export function cancelUpload(id: string) {
  const item = useUploadQueue.getState().items.find(row => row.id === id);
  if (!item || !['queued', 'uploading'].includes(item.status)) return;
  item.controller.abort(); update(id, { status: 'cancelled', error: 'Cancelled. Retry to upload again.' }); persist();
}
export function clearUploads() {
  useUploadQueue.setState(state => ({ items: state.items.filter(item => active.has(item.id) || item.status === 'queued') })); persist();
}
export function uploadProgress(items: Pick<UploadItem, 'size' | 'pct' | 'status'>[]) {
  const bytes = items.reduce((sum, item) => sum + item.size, 0);
  return bytes ? Math.round(items.reduce((sum, item) => sum + item.size * (item.status === 'done' ? 100 : item.pct), 0) / bytes) : 0;
}
