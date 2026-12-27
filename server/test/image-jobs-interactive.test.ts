import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('UI-started image generations are tracked, and a restart fails them instead of re-running them', async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'aerie-image-jobs-'));
  process.env.DATA_DIR = path.join(root, 'data');
  process.env.FILES_ROOT = path.join(root, 'files');
  process.env.ADMIN_PASSWORD = 'image-jobs-admin-password';
  process.env.JWT_SECRET = 'image-jobs-test-secret';
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  const { db } = await import('../src/lib/db.js');
  const userId = Number((db.prepare("SELECT id FROM users WHERE role='admin' ORDER BY id LIMIT 1").get() as any).id);
  const job = (id: string) => db.prepare('SELECT * FROM jobs WHERE id=?').get(id) as any;

  // Left over from the previous process: one request-bound render and one
  // assistant-queued render whose pixels were already saved before the crash.
  db.prepare('INSERT INTO jobs (id,user_id,type,status,prompt,payload) VALUES (?,?,?,?,?,?)')
    .run('j_interactive_old', userId, 'image', 'running', 'a lighthouse', JSON.stringify({ interactive: true }));
  db.prepare('INSERT INTO jobs (id,user_id,type,status,prompt,payload) VALUES (?,?,?,?,?,?)')
    .run('j_assistant_old', userId, 'image', 'running', 'a harbour', JSON.stringify({ width: 832, height: 1216, steps: 24, cfgScale: 7 }));
  db.prepare('INSERT INTO generated_images (id,user_id,prompt,filename,width,height,workflow) VALUES (?,?,?,?,?,?,?)')
    .run('g_saved', userId, 'a harbour', 'saved.png', 832, 1216, 'assistant:j_assistant_old');

  const jobs = await import('../src/services/image-jobs.js');
  jobs.recoverImageJobs();
  await new Promise(resolve => setTimeout(resolve, 50));

  const interrupted = job('j_interactive_old');
  assert.equal(interrupted.status, 'error');
  assert.match(interrupted.error, /restart/i);
  assert.equal(interrupted.acknowledged_at, null, 'an interrupted render still needs the user\'s attention');
  assert.ok(db.prepare("SELECT 1 FROM notifications WHERE user_id=? AND level='error' AND link='/ai-images'").get(userId));
  // The assistant job keeps its resume behaviour.
  assert.equal(job('j_assistant_old').status, 'done');
  assert.deepEqual(JSON.parse(job('j_assistant_old').result_urls), ['/api/images/file/saved.png']);

  const ok = jobs.trackInteractiveImageJob(userId, 'a gull');
  assert.equal(job(ok.id).status, 'running');
  assert.equal(JSON.parse(job(ok.id).payload).interactive, true);
  ok.done(['/api/images/file/gull.png']);
  assert.equal(job(ok.id).status, 'done');
  assert.deepEqual(JSON.parse(job(ok.id).result_urls), ['/api/images/file/gull.png']);
  ok.fail(new Error('too late')); // a finished row is never rewritten
  assert.equal(job(ok.id).status, 'done');

  const failed = jobs.trackInteractiveImageJob(userId, 'a storm');
  failed.fail(new Error('image_engine_offline'));
  assert.equal(job(failed.id).status, 'error');
  assert.equal(job(failed.id).error, 'image_engine_offline');
  assert.ok(job(failed.id).acknowledged_at, 'the studio already showed this error');

  // Waiting, drawing and the ending can all be followed from another request.
  const followed = jobs.trackInteractiveImageJob(userId, 'a temple', { key: 'img-12345678', count: 2 });
  const seen = () => jobs.recentImageJobs(userId).find(j => j.key === 'img-12345678')!;
  assert.deepEqual([seen().status, seen().count, seen().error], ['waiting', 2, null]);
  followed.started();
  assert.equal(seen().status, 'drawing');
  followed.fail(new Error('comfyui timeout'), false);
  assert.equal(seen().status, 'error');
  assert.match(seen().error!, /took too long/);
  assert.equal(job(followed.id).acknowledged_at, null, 'nobody was there to see this error');
  assert.ok(db.prepare("SELECT 1 FROM notifications WHERE user_id=? AND body LIKE '%took too long%'").get(userId));
  assert.equal(jobs.recentImageJobs(userId + 1).length, 0, 'only your own pictures');
  const ended = (ago: string) => db.prepare("UPDATE jobs SET finished_at=datetime('now',?) WHERE id=?").run(ago, followed.id);
  ended('-3 hours');
  assert.equal(seen().status, 'error', 'a phone that slept for hours still learns how it ended');
  ended('-2 days');
  assert.equal(seen(), undefined);
});
