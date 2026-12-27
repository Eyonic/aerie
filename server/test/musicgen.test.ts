import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

const calls: Array<{ url: string; body: any }> = [];
let queryResults: any[] = [];

const row = (progressText: string, inner: any[] = []) => ({ data: [{ status: 0, progress_text: progressText, result: JSON.stringify(inner) }] });

mock.module(new URL('../src/services/outbound-http.js', import.meta.url).href, {
  namedExports: {
    outboundJson: async (value: string | URL, options: any = {}) => {
      const url = String(value);
      calls.push({ url, body: options.body ? JSON.parse(options.body) : undefined });
      const body = url.endsWith('/release_task') ? { data: { task_id: 'fresh-task', status: 'queued' } } : queryResults.shift() ?? row('queued');
      return { url, status: 200, statusText: '', headers: new Headers(), body };
    },
    outboundVoid: async () => ({ status: 204 }),
    validateOutboundUrl: (value: string | URL) => new URL(String(value)),
  },
});
mock.module(new URL('../src/config.js', import.meta.url).href, {
  namedExports: { config: { acestep: { url: 'http://music.lan:8019/' }, dataDir: '/tmp/aerie-musicgen-test' } },
});
mock.module(new URL('../src/services/gpu.js', import.meta.url).href, {
  namedExports: { run: async (_kind: string, fn: () => Promise<unknown>) => fn() },
});

const musicgen = await import('../src/services/musicgen.js');

test('engine progress text maps onto a job fraction', () => {
  assert.equal(musicgen.progressFromText('planning score (123 tokens)', 60), 0.1);
  assert.equal(musicgen.progressFromText('generating song (0s of audio)', 60), 0.15);
  assert.equal(musicgen.progressFromText('generating song (30s of audio)', 60), 0.525);
  assert.equal(musicgen.progressFromText('generating song (90s of audio)', 60), 0.9);
  assert.equal(musicgen.progressFromText('saving', 60), 0.95);
  assert.equal(musicgen.progressFromText('queued', 60), null);
  assert.equal(musicgen.progressFromText(undefined, 60), null);
});

test('a task id the restarted engine forgot is resubmitted once, without the ignored tuning fields', async () => {
  calls.length = 0;
  queryResults = [
    row('unknown task (service restarted)', [{ file: '', stage: 'failed' }]),
    row('generating song (20s of audio)'),
    { data: [{ status: 1, progress_text: 'done', result: JSON.stringify([{ file: '/v1/audio?path=fresh-task/audio.mp3', stage: 'completed', duration: 41.5 }]) }] },
  ];
  const taskIds: string[] = [];
  const progress: number[] = [];
  const result = await musicgen.generate({ prompt: 'lofi', durationSec: 40 }, {
    taskId: 'stale-task',
    onTaskId: id => { taskIds.push(id); },
    onProgress: fraction => { progress.push(fraction); },
  });

  assert.deepEqual(result, { audioPath: '/v1/audio?path=fresh-task/audio.mp3', durationSec: 41.5 });
  assert.deepEqual(taskIds, ['fresh-task']);
  assert.deepEqual(progress, [0.525]);
  const released = calls.filter(call => call.url.endsWith('/release_task'));
  assert.equal(released.length, 1);
  assert.deepEqual(released[0].body, { prompt: 'lofi', lyrics: '[inst]', audio_duration: 40, batch_size: 1 });
  assert.deepEqual(calls.filter(call => call.url.endsWith('/query_result')).map(call => call.body.task_id_list),
    ['["stale-task"]', '["fresh-task"]', '["fresh-task"]']);
});

test('a genuine engine failure is reported with neutral wording and is not resubmitted', async () => {
  calls.length = 0;
  queryResults = [row('CUDA out of memory', [{ file: '', stage: 'failed' }])];
  await assert.rejects(musicgen.generate({ prompt: 'lofi' }, { taskId: 'known-task' }), /^Error: Music engine: CUDA out of memory$/);
  assert.equal(calls.filter(call => call.url.endsWith('/release_task')).length, 0);
});
