import { describe, expect, it } from 'vitest';
import { upscaleDimensions } from '../src/lib/upscaler';

describe('GPU upscale output geometry', () => {
  it('maps 1080p to the selected 2K or 4K target', () => {
    expect(upscaleDimensions(1920, 1080, '2k')).toEqual({ width: 2560, height: 1440 });
    expect(upscaleDimensions(1920, 1080, '4k')).toEqual({ width: 3840, height: 2160 });
  });

  it('preserves cinematic aspect ratios', () => {
    expect(upscaleDimensions(1920, 800, '2k')).toEqual({ width: 2560, height: 1067 });
    expect(upscaleDimensions(1920, 800, '4k')).toEqual({ width: 3840, height: 1600 });
  });

  it('never downscales a source that already exceeds the target', () => {
    expect(upscaleDimensions(3840, 2160, '2k')).toEqual({ width: 3840, height: 2160 });
  });

  it('rejects invalid source geometry', () => {
    expect(upscaleDimensions(0, 1080, '4k')).toEqual({ width: 0, height: 0 });
  });
});
