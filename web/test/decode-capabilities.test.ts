import { afterEach, describe, expect, it, vi } from 'vitest';
import { efficientVideoCodecs, noteDecoderTrouble, withoutTroubleCodecs, type DecodingInfoFn } from '../src/lib/decode-capabilities';

const device = (hardware: string[], software: string[] = []): DecodingInfoFn => async (config: any) => {
  const type: string = config.video.contentType;
  const codec = type.includes('hvc1') ? 'hevc' : type.includes('av01') ? 'av1' : type.includes('vp09') ? 'vp9' : 'other';
  const hw = hardware.includes(codec), sw = software.includes(codec);
  return { supported: hw || sw, smooth: hw || sw, powerEfficient: hw };
};

describe('stream v2 heavy codec gate', () => {
  it('drops AV1 when only a software decoder exists, so the server transcodes to H.264', async () => {
    expect(await efficientVideoCodecs(['h264', 'vp9', 'av1'], false, device([], ['vp9', 'av1']))).toEqual(['h264', 'vp9']);
  });

  it('keeps AV1 and HEVC with hardware decoding', async () => {
    expect(await efficientVideoCodecs(['h264', 'hevc', 'vp9', 'av1'], false, device(['hevc', 'av1', 'vp9']))).toEqual(['h264', 'hevc', 'vp9', 'av1']);
  });

  it('keeps the canPlayType answer when Media Capabilities is missing', async () => {
    expect(await efficientVideoCodecs(['h264', 'av1'], false, null)).toEqual(['h264', 'av1']);
  });

  it('drops a heavy codec when the probe fails, and never returns an empty list', async () => {
    const broken: DecodingInfoFn = async () => { throw new Error('unsupported config'); };
    expect(await efficientVideoCodecs(['h264', 'av1'], false, broken)).toEqual(['h264']);
    expect(await efficientVideoCodecs(['av1'], false, broken)).toEqual(['h264']);
  });

  it('asks about file playback for native HLS (Safari) and MSE for hls.js', async () => {
    const seen: string[] = [];
    const spy: DecodingInfoFn = async (config: any) => { seen.push(config.type); return { supported: true, smooth: true, powerEfficient: true }; };
    await efficientVideoCodecs(['hevc'], true, spy);
    await efficientVideoCodecs(['hevc'], false, spy);
    expect(seen).toEqual(['file', 'media-source']);
  });
});

describe('codecs that froze on this device', () => {
  afterEach(() => vi.unstubAllGlobals());
  const start = (userAgent: string, store = new Map<string, string>()) => {
    vi.stubGlobal('navigator', { userAgent });
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } });
    return store;
  };

  it('are left out until the app is updated or a month has passed', () => {
    const store = start('Aerie 1');
    noteDecoderTrouble('av1', 1000);
    expect(withoutTroubleCodecs(['h264', 'hevc', 'av1'], 2000)).toEqual(['h264', 'hevc']);
    expect(withoutTroubleCodecs(['h264', 'av1'], 1000 + 31 * 24 * 3600_000)).toEqual(['h264', 'av1']);
    start('Aerie 2', store);
    expect(withoutTroubleCodecs(['h264', 'av1'], 2000)).toEqual(['h264', 'av1']);
  });

  it('never drops H.264, and works when storage is blocked', () => {
    vi.stubGlobal('navigator', { userAgent: 'Blocked' });
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('no'); }, setItem: () => { throw new Error('no'); } });
    noteDecoderTrouble('h264', 1000); noteDecoderTrouble('av1', 1000);
    expect(withoutTroubleCodecs(['h264', 'av1'], 2000)).toEqual(['h264']);
    expect(withoutTroubleCodecs(['av1'], 2000)).toEqual(['h264']);
  });
});
