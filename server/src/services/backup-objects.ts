import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as tar from 'tar-stream';
import type { BackupManifest } from './backup.js';

export const activeSnapshotReads = new Map<string, number>();
export const SNAPSHOT_SUFFIX = '.aerie-snapshot.json';
type ObjectManifest = BackupManifest & { storage: {
  format: 'sha256-objects-v1'; addedBytes: number;
  sources: Record<string, { fingerprint: string; sha256: string }>;
  objects: Record<string, string>;
} };
const fingerprint = (s: fs.Stats) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
async function regular(file: string) {
  const s = await fsp.lstat(file);
  if (!s.isFile() || s.isSymbolicLink()) throw new Error('backup_object_not_regular_file');
  return s;
}
async function hashFile(file: string, signal?: AbortSignal) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file, { signal })) hash.update(chunk);
  return hash.digest('hex');
}
export function objectPath(artifact: string, hash: string) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('backup_object_hash_invalid');
  return path.join(path.dirname(artifact), 'objects', hash);
}
async function checkObjectDirectory(artifact: string) {
  const stat = await fsp.lstat(path.join(path.dirname(artifact), 'objects'));
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('backup_objects_directory_invalid');
}
export async function readObjectManifest(artifact: string, checksum?: string): Promise<ObjectManifest> {
  const stat = await regular(artifact);
  if (stat.size > 128 * 1024 * 1024) throw new Error('backup_manifest_too_large');
  const bytes = await fsp.readFile(artifact);
  const expected = checksum || (await fsp.readFile(artifact + '.sha256', 'utf8')).trim().split(/\s/)[0];
  if (crypto.createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error('backup_archive_checksum_mismatch');
  const manifest = JSON.parse(bytes.toString()) as ObjectManifest;
  if (manifest.format !== 'aerie-recovery-bundle' || manifest.version !== 1 || manifest.storage?.format !== 'sha256-objects-v1'
    || !Array.isArray(manifest.entries) || !Array.isArray(manifest.components) || manifest.entries.length > 5_000_000) throw new Error('backup_manifest_unsupported');
  const seen = new Set<string>();
  let total = 0;
  for (const entry of manifest.entries) {
    if (typeof entry.path !== 'string' || !/^payload\/(database|files|app-data|downloads)(\/|$)/.test(entry.path)
      || entry.path.includes('\0') || path.posix.normalize(entry.path) !== entry.path || seen.has(entry.path)
      || !['file', 'directory', 'symlink'].includes(entry.type) || !Number.isSafeInteger(entry.size) || entry.size < 0) throw new Error('backup_manifest_invalid');
    seen.add(entry.path); total += entry.size;
    if (entry.type === 'file') objectPath(artifact, entry.sha256 || '');
  }
  if (!seen.has('payload/database/cloudbox.db') || total !== manifest.integrity.contentBytes
    || seen.size !== manifest.integrity.entryCount) throw new Error('backup_manifest_invalid');
  await checkObjectDirectory(artifact);
  return manifest;
}
export async function verifyObjectSnapshot(artifact: string, checksum?: string, signal?: AbortSignal, fast = false) {
  const manifest = await readObjectManifest(artifact, checksum);
  const checked = new Set<string>();
  for (const entry of manifest.entries) {
    signal?.throwIfAborted();
    if (entry.type !== 'file' || checked.has(entry.sha256!)) continue;
    const file = objectPath(artifact, entry.sha256!);
    const stat = await regular(file).catch(error => { throw error?.code === 'ENOENT' ? new Error('backup_object_missing') : error; });
    if (stat.size !== entry.size) throw new Error('backup_object_size_mismatch');
    // Fast verification is used only immediately after the writer has verified
    // new objects and checked previously verified objects' filesystem identity.
    if (!fast || manifest.storage.objects[entry.sha256!] !== fingerprint(stat)) {
      if (await hashFile(file, signal) !== entry.sha256) throw new Error('backup_object_checksum_mismatch');
    }
    checked.add(entry.sha256!);
  }
  return { manifest, sha256: await hashFile(artifact, signal), sizeBytes: (await regular(artifact)).size };
}
export class BackupObjectWriter {
  private previous: ObjectManifest | null = null;
  private sources: ObjectManifest['storage']['sources'] = {};
  private objects: Record<string, string> = {};
  addedBytes = 0;
  constructor(private artifact: string) {}
  async initialize() {
    const dir = path.dirname(this.artifact);
    await fsp.mkdir(path.join(dir, 'objects'), { recursive: true, mode: 0o700 });
    await checkObjectDirectory(this.artifact);
    const names = (await fsp.readdir(dir)).filter(n => n.endsWith(SNAPSHOT_SUFFIX) && !n.startsWith('.')).sort().reverse();
    for (const name of names) {
      try { this.previous = await readObjectManifest(path.join(dir, name)); break; } catch { /* use a complete predecessor */ }
    }
  }
  async file(source: string, name: string, stat: fs.Stats, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const old = this.previous?.storage.sources[name];
    if (old?.fingerprint === fingerprint(stat)) {
      const object = objectPath(this.artifact, old.sha256);
      const objectStat = await regular(object).catch(error => { if (error?.code === 'ENOENT') return null; throw error; });
      const intact = objectStat && (fingerprint(objectStat) === this.previous!.storage.objects[old.sha256]
        || await hashFile(object, signal) === old.sha256);
      if (objectStat && intact) {
        if (fingerprint(await regular(source)) !== fingerprint(stat)) throw new Error('source_changed_during_backup');
        this.sources[name] = old; this.objects[old.sha256] = fingerprint(objectStat); return old.sha256;
      }
      // The stored copy is gone or damaged but the original is still here: store it again below.
    }
    const temporary = path.join(path.dirname(this.artifact), 'objects', `.partial-${crypto.randomUUID()}`);
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    try {
      const free = await fsp.statfs(path.dirname(temporary));
      if (free.bavail * free.bsize < stat.size + 64 * 1024 * 1024) throw new Error('Not enough free space for the next backup object. Existing backups are preserved.');
      await pipeline(fs.createReadStream(source), new Transform({ transform(chunk, _, callback) { bytes += chunk.length; hash.update(chunk); callback(null, chunk); } }),
        fs.createWriteStream(temporary, { flags: 'wx', mode: 0o600 }), { signal });
      if (bytes !== stat.size || fingerprint(await regular(source)) !== fingerprint(stat)) throw new Error('source_changed_during_backup');
      const digest = hash.digest('hex');
      const destination = objectPath(this.artifact, digest);
      const existing = await fsp.lstat(destination).catch(() => null);
      if (existing) await regular(destination);
      const reusable = !!existing && await hashFile(destination, signal) === digest;
      if (!reusable) {
        if (existing) console.warn(`[backup] stored object ${digest} was damaged; replacing it from the original file`);
        if (await hashFile(temporary, signal) !== digest) throw new Error('backup_object_checksum_mismatch');
        const handle = await fsp.open(temporary, 'r'); try { await handle.sync(); } finally { await handle.close(); }
        await fsp.rename(temporary, destination); this.addedBytes += bytes;
      }
      this.sources[name] = { fingerprint: fingerprint(stat), sha256: digest };
      this.objects[digest] = fingerprint(await regular(destination)); return digest;
    } finally { await fsp.rm(temporary, { force: true }); }
  }
  async finish(manifest: BackupManifest, output: string) {
    const result: ObjectManifest = { ...manifest, storage: { format: 'sha256-objects-v1', addedBytes: this.addedBytes, sources: this.sources, objects: this.objects } };
    const bytes = JSON.stringify(result) + '\n';
    if (Buffer.byteLength(bytes) > 128 * 1024 * 1024) throw new Error('backup_manifest_too_large');
    await fsp.writeFile(output, bytes, { flag: 'wx', mode: 0o600 });
    const handle = await fsp.open(output, 'r'); try { await handle.sync(); } finally { await handle.close(); }
    return { manifest: result, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  }
}

/** Produces a standard tar stream; existing restore checks every extracted file. */
export function objectSnapshotTar(artifact: string, manifest: BackupManifest): tar.Pack {
  const pack = tar.pack();
  // When the download is cancelled the pack destroys its open entry, which then
  // emits 'error'. An entry without a listener would take the whole process
  // down, so every sink gets one; the failure still reaches us via the callback
  // or pipeline rejection.
  const guard = <T extends NodeJS.EventEmitter>(sink: T) => sink.on('error', () => {}) as T;
  // A body-less file entry waits for end() and never calls back, so empty files
  // must use the buffer form. Only directories/symlinks complete on their own.
  const put = (header: tar.Headers, body?: Buffer | string) => new Promise<void>((resolve, reject) => {
    const done = (error?: Error | null) => error ? reject(error) : resolve();
    guard(body === undefined ? pack.entry(header, done) : pack.entry(header, body as Buffer, done));
  });
  void (async () => {
    for (const entry of manifest.entries) {
      const header: tar.Headers = { name: entry.path, type: entry.type, size: entry.type === 'file' ? entry.size : 0, mode: entry.mode, mtime: new Date(entry.mtime), linkname: entry.linkTarget };
      if (entry.type === 'file' && entry.size) {
        const hash = crypto.createHash('sha256');
        await pipeline(fs.createReadStream(objectPath(artifact, entry.sha256!)), new Transform({
          transform(chunk, _, callback) { hash.update(chunk); callback(null, chunk); },
          // A download that ends normally must be a good one: damage breaks it off instead.
          flush(callback) { callback(hash.digest('hex') === entry.sha256 ? null : new Error('backup_object_checksum_mismatch')); },
        }), guard(pack.entry(header)));
      }
      else await put(header, entry.type === 'file' ? Buffer.alloc(0) : undefined);
    }
    await put({ name: 'manifest.json' }, JSON.stringify(manifest));
    pack.finalize();
  })().catch(error => pack.destroy(error));
  return pack;
}

const storedChecks = new Map<string, { key: string; result: Promise<boolean> }>();
/** Whether every file a snapshot refers to is still in the shared store. Streams the manifest, so a big one never blocks the server. */
export async function snapshotFilesPresent(artifact: string): Promise<boolean> {
  const objects = path.join(path.dirname(artifact), 'objects');
  const [manifest, store] = await Promise.all([regular(artifact), fsp.lstat(objects).catch(() => null)]);
  if (!store?.isDirectory()) return false;
  const key = `${fingerprint(manifest)}|${fingerprint(store)}`;
  const cached = storedChecks.get(artifact);
  if (cached?.key === key) return cached.result;
  const result = (async () => {
    const names = new Set(await fsp.readdir(objects));
    let rest = '';
    for await (const chunk of fs.createReadStream(artifact, { encoding: 'latin1' })) {
      const text = rest + chunk;
      for (const match of text.matchAll(/"sha256":"([a-f0-9]{64})"/g)) if (!names.has(match[1])) return false;
      rest = text.slice(-80);
    }
    return true;
  })();
  if (storedChecks.size > 100) storedChecks.clear();
  storedChecks.set(artifact, { key, result });
  result.catch(() => storedChecks.delete(artifact));
  return result;
}

export async function collectBackupObjects(dir: string) {
  // Copies cut off by a crash or power loss are never referenced by a snapshot.
  for (const name of await fsp.readdir(path.join(dir, 'objects')).catch(() => [] as string[])) {
    if (!/^\.partial-[a-f0-9-]{36}$/.test(name)) continue;
    const file = path.join(dir, 'objects', name);
    const stat = await fsp.lstat(file).catch(() => null);
    if (stat?.isFile() && Date.now() - stat.mtimeMs > 24 * 3600_000) await fsp.rm(file, { force: true }).catch(() => undefined);
  }
  if (activeSnapshotReads.size) return;
  const keep = new Set<string>();
  const names = await fsp.readdir(dir);
  // Refuse collection if any manifest is damaged: uncertain reachability must
  // never cause deletion of somebody's only remaining copy.
  for (const name of names.filter(n => n.endsWith(SNAPSHOT_SUFFIX) && !n.startsWith('.'))) {
    let manifest: ObjectManifest;
    try { manifest = await readObjectManifest(path.join(dir, name)); } catch { return; }
    for (const entry of manifest.entries) if (entry.sha256) keep.add(entry.sha256);
  }
  const objects = path.join(dir, 'objects');
  await checkObjectDirectory(path.join(dir, 'unused'));
  for (const name of await fsp.readdir(objects)) {
    if (!/^[a-f0-9]{64}$/.test(name) || keep.has(name)) continue;
    const file = path.join(objects, name); const stat = await regular(file);
    // Grace period also protects objects left by a recently interrupted writer.
    if (Date.now() - stat.mtimeMs > 24 * 3600_000) await fsp.unlink(file);
  }
}
