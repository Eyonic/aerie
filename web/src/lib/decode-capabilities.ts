// Stream v2 copies HEVC/AV1/VP9 video as-is. canPlayType() only says a decoder exists: Chrome always
// has a software AV1 decoder (dav1d), which cannot keep up with 10-bit 1080p on most phones and older
// PCs (an AV1 anime episode played at ~1/3 speed on such a device). So a heavy codec is only offered to
// the server when Media Capabilities reports a hardware ("powerEfficient") decoder for a typical library
// file; otherwise the server transcodes to H.264, which every device decodes in hardware.
type DecodingInfo = { supported: boolean; smooth: boolean; powerEfficient: boolean };
export type DecodingInfoFn = (config: any) => Promise<DecodingInfo>;

const PROBES: Record<string, { mp4: string; webm?: string; needHardware: boolean }> = {
  hevc: { mp4: 'video/mp4; codecs="hvc1.2.4.L120.B0"', needHardware: true },
  av1: { mp4: 'video/mp4; codecs="av01.0.08M.10"', webm: 'video/webm; codecs="av01.0.08M.10"', needHardware: true },
  // Software VP9 is fast enough at 1080p; only require that the browser calls it smooth.
  vp9: { mp4: 'video/mp4; codecs="vp09.00.40.08"', webm: 'video/webm; codecs="vp09.00.40.08"', needHardware: false },
};
const PROBE_TIMEOUT_MS = 1500;

async function probe(decodingInfo: DecodingInfoFn, type: 'media-source' | 'file', contentType: string): Promise<DecodingInfo | null> {
  const config = { type, video: { contentType, width: 1920, height: 1080, bitrate: 8_000_000, framerate: 24 } };
  try {
    return await Promise.race([
      decodingInfo(config),
      new Promise<null>(resolve => setTimeout(() => resolve(null), PROBE_TIMEOUT_MS)),
    ]);
  } catch { return null; }
}

/** Keeps h264 and every codec the browser decodes well; drops heavy codecs it would decode in software. */
export async function efficientVideoCodecs(codecs: string[], nativeHls: boolean, decodingInfo: DecodingInfoFn | null): Promise<string[]> {
  if (!decodingInfo) return codecs; // no Media Capabilities: keep the canPlayType answer
  const type = nativeHls ? 'file' : 'media-source';
  const kept: string[] = [];
  for (const codec of codecs) {
    const spec = PROBES[codec];
    if (!spec) { kept.push(codec); continue; }
    let info = await probe(decodingInfo, type, spec.mp4);
    if ((!info || !info.supported) && spec.webm) info = await probe(decodingInfo, type, spec.webm);
    if (info?.supported && (spec.needHardware ? info.powerEfficient : info.smooth)) kept.push(codec);
  }
  return kept.length ? kept : ['h264'];
}

// Even a "hardware" answer can be wrong: the desktop app on Linux with an AMD card says yes to AV1 and
// then shows no picture at all. The player notices (lib/video-session) and notes the codec here. The note
// goes when the browser or app is updated, or after a month, because a new driver may have fixed it.
const TROUBLE_KEY = 'aerie_decoder_trouble';
const TROUBLE_MS = 30 * 24 * 3600_000;
type Trouble = { agent: string; codecs: Record<string, number> };
const agent = () => (typeof navigator === 'undefined' ? '' : navigator.userAgent || '');
let remembered: Trouble = { agent: '', codecs: {} }; // also works when storage is blocked

function troubleCodecs(now = Date.now()): Record<string, number> {
  const notes = [remembered];
  try { const raw = JSON.parse(localStorage.getItem(TROUBLE_KEY) || 'null'); if (raw && typeof raw.codecs === 'object' && raw.codecs) notes.unshift(raw); } catch { /* only the one in memory */ }
  return Object.fromEntries(notes.filter(note => note.agent === agent()).flatMap(note => Object.entries(note.codecs)).filter(([, at]) => Number.isFinite(at) && now - at < TROUBLE_MS && at <= now + 60_000));
}

/** This device froze on the codec: do not offer it to the server any more. */
export function noteDecoderTrouble(codec: string, now = Date.now()): void {
  remembered = { agent: agent(), codecs: { ...troubleCodecs(now), [codec]: now } };
  try { localStorage.setItem(TROUBLE_KEY, JSON.stringify(remembered)); } catch { /* private mode: remembered until the page closes */ }
}

export function withoutTroubleCodecs(codecs: string[], now = Date.now()): string[] {
  const bad = troubleCodecs(now);
  const kept = codecs.filter(codec => codec === 'h264' || !(codec in bad));
  return kept.length ? kept : ['h264'];
}

let cached: Promise<string[]> | null = null;
let cachedKey = '';
export function browserEfficientVideoCodecs(codecs: string[], nativeHls: boolean): Promise<string[]> {
  const key = `${nativeHls}|${codecs.join(',')}`;
  if (cached && cachedKey === key) return cached.then(list => withoutTroubleCodecs(list));
  const mc = typeof navigator === 'undefined' ? null : (navigator as any).mediaCapabilities;
  const fn: DecodingInfoFn | null = mc?.decodingInfo ? (config: any) => mc.decodingInfo(config) : null;
  cachedKey = key;
  cached = efficientVideoCodecs(codecs, nativeHls, fn);
  return cached.then(list => withoutTroubleCodecs(list));
}
