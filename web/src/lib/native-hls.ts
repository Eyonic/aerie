// Which HLS engine plays video. Android Chrome and the Android app's WebView also answer
// canPlayType('application/vnd.apple.mpegurl'), but their built-in HLS engine is limited: it stalled
// repeatedly on stream v2's fMP4 remux (1.23.9, LAN, a 9 Mbit/s H.264 episode) that hls.js plays without
// a single stall. Use the built-in engine only on Apple devices, whose native HLS is the reference
// implementation, or where Media Source Extensions (needed by hls.js) are missing.
export interface HlsEnvironment {
  userAgent: string;
  maxTouchPoints: number;
  hasMediaSource: boolean;
}

export function isAppleWebKit(userAgent: string, maxTouchPoints: number): boolean {
  if (/iPad|iPhone|iPod/.test(userAgent)) return true;
  if (/Macintosh/.test(userAgent) && maxTouchPoints > 1) return true; // iPadOS asks for the desktop site
  return /Safari\//.test(userAgent) && /Macintosh/.test(userAgent) && !/Chrome|Chromium|CriOS|FxiOS|Edg\/|Android/.test(userAgent);
}

export function preferNativeHls(env: HlsEnvironment, canPlayNativeHls: boolean): boolean {
  if (!canPlayNativeHls) return false;
  return isAppleWebKit(env.userAgent, env.maxTouchPoints) || !env.hasMediaSource;
}

export function currentHlsEnvironment(): HlsEnvironment {
  const nav = typeof navigator === 'undefined' ? null : navigator;
  const w = typeof window === 'undefined' ? null : (window as any);
  return {
    userAgent: nav?.userAgent || '',
    maxTouchPoints: nav?.maxTouchPoints || 0,
    hasMediaSource: !!(w && (w.MediaSource || w.ManagedMediaSource)),
  };
}
