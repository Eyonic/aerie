type UaData = { brands?: { brand: string }[]; platform?: string; mobile?: boolean };

/**
 * Human label for this browser, e.g. "Chrome on Android phone". navigator.platform
 * is the same "Linux x86_64" for every desktop Linux AND Android browser, which
 * made the Continuity device menu a list of identical entries.
 */
export function deviceLabel(ua: string = navigator.userAgent, data: UaData | undefined = (navigator as any).userAgentData, touchPoints: number = navigator.maxTouchPoints || 0): string {
  const brand = data?.brands?.map(b => b.brand).find(b => /^(Google Chrome|Microsoft Edge|Opera|Brave|Vivaldi|Samsung Internet)$/i.test(b));
  const browser = brand ? brand.replace(/^(Google|Microsoft) /i, '')
    : /Edg(e|A|iOS)?\//.test(ua) ? 'Edge' : /OPR\/|Opera/.test(ua) ? 'Opera' : /SamsungBrowser\//.test(ua) ? 'Samsung Internet'
    : /Firefox\/|FxiOS\//.test(ua) ? 'Firefox' : /Chrome\/|CriOS\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  // iPadOS Safari claims to be a Mac; only the touch screen gives it away.
  const iPad = /iPad/.test(ua) || (/Macintosh/.test(ua) && touchPoints > 1);
  const os = /Android/i.test(ua) ? 'Android' : /iPhone|iPod/.test(ua) ? 'iPhone' : iPad ? 'iPad'
    : /CrOS/.test(ua) ? 'ChromeOS' : /Windows/i.test(ua) ? 'Windows' : /Mac OS X|Macintosh/.test(ua) ? 'Mac' : /Linux/i.test(ua) ? 'Linux' : (data?.platform || '');
  const form = os === 'iPhone' || os === 'iPad' ? '' // the OS name already says it
    : os === 'Android' ? (/Mobile/i.test(ua) || data?.mobile ? 'phone' : 'tablet') : os ? 'desktop' : '';
  return [browser, os && 'on', os, form].filter(Boolean).join(' ');
}
