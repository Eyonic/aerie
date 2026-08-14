export type StereoKind = 'preview' | 'full';
export type StereoPayload = { kind: StereoKind; itemId: string; startSec: number };

export const STEREO_PROFILE = Object.freeze({
  name: 'aerie-dubois-vda-v1',
  depthModel: 'VDA_S',
  method: 'row_flow_v3',
  anaglyph: 'dubois',
  divergence: 2,
  convergence: 0.5,
  pixelFormat: 'yuv444p',
  castPixelFormat: 'yuv420p',
  castMaxWidth: 1920,
  castMaxHeight: 1080,
});

const PREVIEW_SECONDS = 30;

function secondsTimestamp(seconds: number): string {
  const value = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(value / 3600);
  const m = Math.floor((value % 3600) / 60);
  const s = value % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function buildIw3Args(source: string, destination: string, sceneCache: string, payload: StereoPayload): string[] {
  const args = [
    '-u', '-m', 'iw3', '--input', source, '--output', destination, '--yes',
    '--gpu', '0', '--depth-model', STEREO_PROFILE.depthModel, '--resolution', '518', '--limit-resolution',
    '--method', STEREO_PROFILE.method, '--synthetic-view', 'both', '--preserve-screen-border',
    '--divergence', String(STEREO_PROFILE.divergence), '--convergence', String(STEREO_PROFILE.convergence),
    '--edge-dilation', '2', '1', '--depth-aa',
    '--ema-normalize', '--ema-decay', '0.90', '--ema-buffer', '30',
    '--scene-detect', '--scene-cache-file', sceneCache,
    '--anaglyph', STEREO_PROFILE.anaglyph, '--pix-fmt', STEREO_PROFILE.pixelFormat,
    '--video-codec', 'libx264', '--preset', 'slow', '--crf', '16',
    '--max-fps', '60', '--batch-size', '4', '--stereo-width', '1920',
  ];
  if (payload.kind === 'preview') {
    args.push('--start-time', secondsTimestamp(payload.startSec));
    args.push('--end-time', secondsTimestamp(payload.startSec + PREVIEW_SECONDS));
  }
  return args;
}

export function castCompatibilityDimensions(sourceWidth: number, sourceHeight: number): { width: number; height: number } {
  if (!Number.isFinite(sourceWidth) || !Number.isFinite(sourceHeight) || sourceWidth <= 0 || sourceHeight <= 0) {
    return { width: 0, height: 0 };
  }
  const scale = Math.min(1, STEREO_PROFILE.castMaxWidth / sourceWidth, STEREO_PROFILE.castMaxHeight / sourceHeight);
  const even = (value: number, maximum: number) => Math.max(2, Math.min(maximum, Math.round(value / 2) * 2));
  return {
    width: even(sourceWidth * scale, STEREO_PROFILE.castMaxWidth),
    height: even(sourceHeight * scale, STEREO_PROFILE.castMaxHeight),
  };
}

export function buildCastCompatibilityArgs(source: string, destination: string, sourceWidth: number, sourceHeight: number): string[] {
  const output = castCompatibilityDimensions(sourceWidth, sourceHeight);
  if (!output.width || !output.height) throw new Error('stereo_output_dimensions_unknown');
  return [
    '-nostdin', '-v', 'error', '-i', source,
    '-map', '0:v:0', '-map', '0:a:0?',
    '-vf', `scale=${output.width}:${output.height}:flags=lanczos+accurate_rnd+full_chroma_int`,
    '-c:v', 'libx264', '-preset', 'slow', '-crf', '15', '-profile:v', 'high',
    '-pix_fmt', STEREO_PROFILE.castPixelFormat,
    '-c:a', 'copy', '-movflags', '+faststart', '-y', destination,
  ];
}

export function progressFromIw3(previousRaw: number, conversionStarted: boolean, chunk: string) {
  const matches = [...chunk.matchAll(/(?:^|\s)(\d{1,3})%/g)];
  if (!matches.length) return { raw: previousRaw, conversionStarted, progress: null as number | null };
  const raw = Math.max(0, Math.min(100, Number(matches.at(-1)![1])));
  const began = conversionStarted || (previousRaw >= 90 && raw <= 25);
  return { raw, conversionStarted: began, progress: began ? 0.08 + raw * 0.0091 : raw * 0.0008 };
}
