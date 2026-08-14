import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCastCompatibilityArgs, buildIw3Args, castCompatibilityDimensions,
  progressFromIw3, STEREO_PROFILE,
} from '../src/lib/stereo-profile.js';

test('3D profile uses the temporally stable, occlusion-aware Dubois quality path', () => {
  const args = buildIw3Args('/media/source.mkv', '/data/stereo/out.mp4', '/data/stereo/scenes.json', {
    kind: 'full', itemId: 'movie-1', startSec: 0,
  });
  const valueAfter = (flag: string) => args[args.indexOf(flag) + 1];
  assert.equal(STEREO_PROFILE.depthModel, 'VDA_S');
  assert.equal(valueAfter('--depth-model'), 'VDA_S');
  assert.equal(valueAfter('--method'), 'row_flow_v3');
  assert.equal(valueAfter('--anaglyph'), 'dubois');
  assert.equal(valueAfter('--pix-fmt'), 'yuv444p');
  assert.equal(valueAfter('--divergence'), '2');
  assert.equal(valueAfter('--convergence'), '0.5');
  for (const flag of ['--scene-detect', '--ema-normalize', '--depth-aa', '--preserve-screen-border']) {
    assert.ok(args.includes(flag), `${flag} must stay enabled`);
  }
  assert.equal(args.includes('--start-time'), false);
});

test('3D previews are exactly bounded without changing the full-film profile', () => {
  const args = buildIw3Args('in.mp4', 'out.mp4', 'scenes.json', {
    kind: 'preview', itemId: 'movie-1', startSec: 3661.9,
  });
  assert.equal(args[args.indexOf('--start-time') + 1], '01:01:01');
  assert.equal(args[args.indexOf('--end-time') + 1], '01:01:31');
  assert.equal(args[args.indexOf('--crf') + 1], '16');
});

test('TV compatibility encode preserves geometry and uses broadly supported H.264 chroma', () => {
  assert.deepEqual(castCompatibilityDimensions(3840, 2160), { width: 1920, height: 1080 });
  assert.deepEqual(castCompatibilityDimensions(3840, 1608), { width: 1920, height: 804 });
  assert.deepEqual(castCompatibilityDimensions(1280, 720), { width: 1280, height: 720 });
  const args = buildCastCompatibilityArgs('/master.mp4', '/cast.mp4', 3840, 2160);
  assert.ok(args.includes('yuv420p'));
  assert.ok(args.includes('high'));
  assert.ok(args.includes('scale=1920:1080:flags=lanczos+accurate_rnd+full_chroma_int'));
  assert.throws(() => buildCastCompatibilityArgs('/master.mp4', '/cast.mp4', 0, 0), /dimensions_unknown/);
});

test('iw3 scene analysis and conversion percentages map to honest overall progress', () => {
  const analysis = progressFromIw3(40, false, ' movie: 95%|#########5');
  assert.equal(analysis.conversionStarted, false);
  assert.ok((analysis.progress || 0) < 0.08);
  const reset = progressFromIw3(analysis.raw, analysis.conversionStarted, ' movie: 3%|3');
  assert.equal(reset.conversionStarted, true);
  assert.ok((reset.progress || 0) >= 0.08);
  const render = progressFromIw3(reset.raw, reset.conversionStarted, ' movie: 80%|########');
  assert.ok((render.progress || 0) > 0.8 && (render.progress || 0) < 0.99);
});
