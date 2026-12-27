import { describe, expect, it } from 'vitest';
import { deviceLabel } from '../src/lib/device-label';

describe('continuity device label', () => {
  it('tells browsers and form factors apart instead of echoing navigator.platform', () => {
    expect(deviceLabel('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36', undefined, 0)).toBe('Chrome on Linux desktop');
    expect(deviceLabel('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36', undefined, 5)).toBe('Chrome on Android phone');
    expect(deviceLabel('Mozilla/5.0 (Linux; Android 13; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36', undefined, 5)).toBe('Chrome on Android tablet');
    expect(deviceLabel('Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0', undefined, 0)).toBe('Firefox on Linux desktop');
    expect(deviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1', undefined, 5)).toBe('Safari on iPhone');
    expect(deviceLabel('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15', undefined, 5)).toBe('Safari on iPad');
    expect(deviceLabel('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0', { brands: [{ brand: 'Not/A)Brand' }, { brand: 'Chromium' }, { brand: 'Microsoft Edge' }] }, 0)).toBe('Edge on Windows desktop');
    expect(deviceLabel('', undefined, 0)).toBe('Browser');
  });
});
