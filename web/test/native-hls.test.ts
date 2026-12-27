import { describe, expect, it } from 'vitest';
import { preferNativeHls } from '../src/lib/native-hls';

const ANDROID_WEBVIEW = 'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.135 Mobile Safari/537.36';
const ANDROID_CHROME = 'Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
const IPAD_DESKTOP = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15';
const MAC_CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

describe('HLS engine choice', () => {
  it('uses hls.js on Android even though its WebView claims native HLS', () => {
    expect(preferNativeHls({ userAgent: ANDROID_WEBVIEW, maxTouchPoints: 5, hasMediaSource: true }, true)).toBe(false);
    expect(preferNativeHls({ userAgent: ANDROID_CHROME, maxTouchPoints: 5, hasMediaSource: true }, true)).toBe(false);
  });

  it('keeps native HLS on iPhone, iPad (desktop mode) and Mac Safari', () => {
    expect(preferNativeHls({ userAgent: IPHONE, maxTouchPoints: 5, hasMediaSource: true }, true)).toBe(true);
    expect(preferNativeHls({ userAgent: IPAD_DESKTOP, maxTouchPoints: 5, hasMediaSource: true }, true)).toBe(true);
    expect(preferNativeHls({ userAgent: IPAD_DESKTOP, maxTouchPoints: 0, hasMediaSource: true }, true)).toBe(true);
  });

  it('falls back to native HLS only where hls.js cannot run', () => {
    expect(preferNativeHls({ userAgent: ANDROID_WEBVIEW, maxTouchPoints: 5, hasMediaSource: false }, true)).toBe(true);
    expect(preferNativeHls({ userAgent: MAC_CHROME, maxTouchPoints: 0, hasMediaSource: true }, true)).toBe(false);
    expect(preferNativeHls({ userAgent: IPHONE, maxTouchPoints: 5, hasMediaSource: true }, false)).toBe(false);
  });
});
