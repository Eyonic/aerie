// Playing on a TV that has no Google Cast (Samsung): the TV is a UPnP/DLNA
// "MediaRenderer". Aerie hands it an address and it fetches the film itself, just
// like a Chromecast. Same methods as the Cast client, so callers do not care.
import { request as httpRequest } from 'node:http';

/** Samsung TVs (Tizen) answer here with a fixed description address. */
export const DLNA_PORT = 9197;
const AV_TRANSPORT = 'urn:schemas-upnp-org:service:AVTransport:1';

export interface DlnaMedia {
  url: string; contentType: string; title: string; subtitle?: string; imageUrl?: string;
  startTime?: number; durationSec?: number; canSeek?: boolean; controllerGeneration: string;
}
export interface TvStatus {
  active: boolean; playerState?: string; idleReason?: string; currentTime?: number; duration?: number;
  title?: string; controllerGeneration?: string;
}

export const escapeXml = (value: string) => value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!)
  // eslint-disable-next-line no-control-regex
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
const unescapeXml = (value: string) => value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const tag = (xml: string, name: string): string => unescapeXml(new RegExp(`<(?:[\\w-]+:)?${name}(?:\\s[^>]*)?>([^<]*)<`).exec(xml)?.[1] || '').trim();

export function parseClock(value: string): number {
  const m = /^(\d+):(\d{1,2}):(\d{1,2})(?:\.\d+)?$/.exec(value);
  return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : 0;
}
export function formatClock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map(n => String(n).padStart(2, '0')).join(':');
}

/** Tells the TV whether it may jump with byte ranges (a ready file) or not (a live conversion). */
export const dlnaFeatures = (canSeek: boolean) =>
  `DLNA.ORG_OP=${canSeek ? '01' : '00'};DLNA.ORG_CI=${canSeek ? '0' : '1'};DLNA.ORG_FLAGS=01700000000000000000000000000000`;

export function didl(media: DlnaMedia): string {
  const kind = media.contentType.startsWith('audio/') ? 'object.item.audioItem.musicTrack' : 'object.item.videoItem.movie';
  const title = media.subtitle && kind.includes('video') ? `${media.title} · ${media.subtitle}` : media.title;
  const duration = media.durationSec && media.canSeek ? ` duration="${formatClock(media.durationSec)}.000"` : '';
  return '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">'
    + `<item id="aerie" parentID="0" restricted="1"><dc:title>${escapeXml(title)}</dc:title>`
    + (media.imageUrl ? `<upnp:albumArtURI>${escapeXml(media.imageUrl)}</upnp:albumArtURI>` : '')
    + `<upnp:class>${kind}</upnp:class>`
    + `<res protocolInfo="http-get:*:${escapeXml(media.contentType)}:${dlnaFeatures(media.canSeek !== false)}"${duration}>${escapeXml(media.url)}</res>`
    + '</item></DIDL-Lite>';
}

/** Small bounded HTTP call. fetch() lower-cases nothing we need, but SOAPACTION must
 * reach picky TVs exactly like this, on a connection that is not reused. */
function call(ip: string, port: number, path: string, body?: { action: string; xml: string }, timeoutMs = 8000): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: ip, port, path, method: body ? 'POST' : 'GET', agent: false,
      headers: body ? { 'Content-Type': 'text/xml; charset="utf-8"', SOAPACTION: `"${AV_TRANSPORT}#${body.action}"`, 'Content-Length': Buffer.byteLength(body.xml), Connection: 'close' } : { Connection: 'close' },
    }, response => {
      let size = 0; const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => { size += chunk.length; if (size > 256 * 1024) request.destroy(new Error('tv_answer_too_large')); else chunks.push(chunk); });
      response.on('end', () => resolve({ status: response.statusCode || 0, text: Buffer.concat(chunks).toString('utf8') }));
      response.on('error', reject);
    });
    const timer = setTimeout(() => request.destroy(new Error('tv_not_responding')), timeoutMs);
    request.on('error', reject);
    request.on('close', () => clearTimeout(timer));
    request.end(body?.xml);
  });
}

export interface DlnaDevice { ip: string; name: string; controlPath: string }
/** Who is at this address? Only a real media renderer with its controls on the same device counts. */
export async function describe(ip: string, port = DLNA_PORT): Promise<DlnaDevice | null> {
  try {
    const { status, text } = await call(ip, port, '/dmr', undefined, 3000);
    if (status !== 200 || !/device:MediaRenderer:\d/.test(text)) return null;
    const service = text.split(/<service>/).find(part => part.includes('service:AVTransport:'));
    const controlPath = service ? tag(service, 'controlURL') : '';
    if (!/^\/[\w./-]{1,200}$/.test(controlPath)) return null;
    return { ip, name: (tag(text, 'friendlyName') || `TV (${ip})`).slice(0, 80), controlPath };
  } catch { return null; }
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** Close enough to the end to call it finished: the last look can be some seconds old. */
const END_MARGIN_SEC = 20;
/** The whole start, including a question on the TV screen, may take this long. */
const START_LIMIT_MS = 45_000;
/** A TV that is silent for this long was switched off. */
const GONE_MS = 10 * 60_000;
const tvError = (message: string) => Object.assign(new Error(message), { status: 502 });

interface Session extends DlnaMedia {
  lastPosition: number; lastDuration: number; lastSeen: number;
  /** How it ended, kept until the phone or PC that cast it has asked. */
  ended?: TvStatus;
}

export class DlnaClient {
  lastUsed = Date.now();
  private playing: Session | null = null;

  constructor(public ip: string, private readonly controlPath: string, private readonly port = DLNA_PORT, private readonly pause = wait) {}
  close() { /* no connection to keep */ }
  /** Only this object knows what Aerie started on the TV, so it must stay as long as that plays. */
  get inUse(): boolean { return !!this.playing; }

  private async action(action: string, fields = '', timeoutMs = 8000): Promise<string> {
    this.lastUsed = Date.now();
    const xml = '<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">'
      + `<s:Body><u:${action} xmlns:u="${AV_TRANSPORT}"><InstanceID>0</InstanceID>${fields}</u:${action}></s:Body></s:Envelope>`;
    const { status, text } = await call(this.ip, this.port, this.controlPath, { action, xml }, timeoutMs);
    if (status !== 200) {
      const code = tag(text, 'errorCode'), reason = tag(text, 'errorDescription');
      throw Object.assign(new Error(`tv_refused_${action}${/^\d+$/.test(code) ? `_${code}` : ''}`), { status: 502, reason: reason.slice(0, 120), upnpCode: Number(code) || 0, refused: true });
    }
    return text;
  }
  private async state(timeoutMs?: number): Promise<string> { return tag(await this.action('GetTransportInfo', '', timeoutMs), 'CurrentTransportState'); }
  private seek(seconds: number): Promise<string> {
    return this.action('Seek', `<Unit>REL_TIME</Unit><Target>${formatClock(seconds)}</Target>`);
  }

  /** On failure the session stays known, so that control('quit') can still stop a film
   * that the TV starts after all. The caller does that. */
  async play(media: DlnaMedia): Promise<void> {
    const until = Date.now() + START_LIMIT_MS;
    await this.action('Stop').catch(() => { /* nothing was playing */ });
    this.playing = { ...media, lastPosition: media.startTime || 0, lastDuration: media.durationSec || 0, lastSeen: Date.now() };
    // The first time, the TV may ask on screen whether this is allowed.
    await this.action('SetAVTransportURI', `<CurrentURI>${escapeXml(media.url)}</CurrentURI><CurrentURIMetaData>${escapeXml(didl(media))}</CurrentURIMetaData>`, 25_000);
    for (let attempt = 0; ; attempt++) {
      try { await this.action('Play', '<Speed>1</Speed>'); break; }
      catch (error: any) {
        if (!error?.refused) break; // no answer in time: it may still have understood, so look
        // "Transition not available" (701) while the TV is still opening its player.
        if (error.upnpCode !== 701 || attempt >= 5) throw error;
        await this.pause(700);
      }
    }
    await this.waitForPicture(until, media.canSeek === false ? 38 : 16);
    if ((media.startTime || 0) > 5 && media.canSeek !== false) await this.jumpToStart(media.startTime!, until);
  }

  private async waitForPicture(until: number, stoppedRounds: number): Promise<void> {
    let state = '', silent = 0;
    for (let round = 0; round < 60 && Date.now() < until; round++) {
      try { state = await this.state(4000); silent = 0; }
      catch { if (++silent >= 3) throw tvError('tv_not_responding'); }
      if (state === 'PLAYING') return;
      // Some seconds of "stopped" are normal while the TV fetches the first bytes, and
      // longer when the server still has to start converting.
      if (round >= stoppedRounds && (state === 'STOPPED' || state === 'NO_MEDIA_PRESENT')) throw tvError('tv_cannot_play_this');
      await this.pause(600);
    }
    if (state !== 'TRANSITIONING' && state !== 'PAUSED_PLAYBACK') throw tvError('tv_cannot_play_this');
  }

  /** Returns only when the TV really is at that place. Otherwise the first seconds of the
   * film would be stored as the place where somebody stopped watching. */
  private async jumpToStart(target: number, until: number): Promise<void> {
    for (let attempt = 0; attempt < 6 && Date.now() < until; attempt++) {
      try { await this.seek(target); } catch { await this.pause(900); continue; }
      for (let look = 0; look < 8 && Date.now() < until; look++) {
        const position = await this.action('GetPositionInfo', '', 4000).then(text => parseClock(tag(text, 'RelTime')), () => 0);
        if (Math.abs(position - target) <= 30) return;
        await this.pause(600);
      }
    }
    throw tvError('tv_cannot_jump');
  }

  async control(action: 'play' | 'pause' | 'stop' | 'seek' | 'quit', value?: number, expectedGeneration?: string): Promise<boolean> {
    const mine = this.playing;
    if (!mine || (expectedGeneration && mine.controllerGeneration !== expectedGeneration)) return false;
    if (action === 'quit' || action === 'stop') {
      // Somebody may have started another app or film on the TV since: leave that alone.
      if (mine.ended || !this.isMine(mine, await this.action('GetPositionInfo'))) { this.playing = null; return false; }
      await this.action('Stop').catch(error => { if (!error?.refused) throw error; }); // refused: it had stopped already
      this.playing = null;
      return true;
    }
    if (!(await this.look(mine)).active) return false;
    // It just ended, or was stopped with the remote. Do not start it again; the next
    // status tells the phone how it ended.
    if (mine.ended) return true;
    if (action === 'play') await this.action('Play', '<Speed>1</Speed>');
    else if (action === 'pause') await this.action('Pause');
    else { const to = Math.max(0, value || 0); await this.seek(to); mine.lastPosition = to; }
    return true;
  }

  async status(): Promise<TvStatus> {
    const mine = this.playing;
    if (!mine) return { active: false };
    const current = await this.look(mine);
    if (mine.ended && this.playing === mine) this.playing = null;
    return current;
  }

  /** Keeps following the film while the phone that started it sleeps. */
  async watch(): Promise<void> {
    const mine = this.playing;
    if (!mine || mine.ended || Date.now() - mine.lastSeen < 6000) return;
    try { await this.look(mine, 3000); }
    catch { if (Date.now() - mine.lastSeen > GONE_MS) mine.ended = this.ending(mine); }
  }

  private isMine(mine: Session, position: string): boolean {
    const uri = tag(position, 'TrackURI');
    return !/^https?:/.test(uri) || uri === mine.url;
  }
  private ending(mine: Session): TvStatus {
    const finished = mine.lastDuration > 0 && mine.lastPosition >= mine.lastDuration - END_MARGIN_SEC;
    return { active: true, title: mine.title, controllerGeneration: mine.controllerGeneration, playerState: 'IDLE',
      idleReason: finished ? 'FINISHED' : 'CANCELLED', currentTime: mine.lastPosition, duration: mine.lastDuration };
  }
  private async look(mine: Session, timeoutMs?: number): Promise<TvStatus> {
    if (mine.ended) return mine.ended;
    const [state, position] = await Promise.all([this.state(timeoutMs), this.action('GetPositionInfo', '', timeoutMs)]);
    if (this.playing !== mine) return { active: false };
    mine.lastSeen = Date.now();
    if (!this.isMine(mine, position)) { this.playing = null; return { active: false }; }
    if (state === 'STOPPED' || state === 'NO_MEDIA_PRESENT') return mine.ended = this.ending(mine);
    // While it is loading the TV says 0, which is not where the film is.
    mine.lastPosition = parseClock(tag(position, 'RelTime')) || mine.lastPosition;
    // A live conversion grows while it plays; the TV's idea of its length is then too short.
    if (!(mine.canSeek === false && mine.durationSec)) mine.lastDuration = parseClock(tag(position, 'TrackDuration')) || mine.lastDuration;
    return { active: true, title: mine.title, controllerGeneration: mine.controllerGeneration, currentTime: mine.lastPosition, duration: mine.lastDuration,
      playerState: state === 'PLAYING' ? 'PLAYING' : state === 'PAUSED_PLAYBACK' ? 'PAUSED' : 'BUFFERING' };
  }
}
