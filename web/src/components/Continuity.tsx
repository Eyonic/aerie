import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { api } from '../lib/api';
import { usePlayer, toast, type Track } from '../lib/store';
import { hasNativeDeviceIdentity, nativeIdentity } from '../lib/native-device';
import { Icon } from '../lib/icons';
import { activityLabel } from '../lib/activity-label';
import { deviceLabel } from '../lib/device-label';
import { normalizeInternalRoute } from '../lib/internal-route';
import { Menu } from './ui';

const TRACK_KINDS = new Set<Track['kind']>(['music', 'audiobook', 'podcast']);

function boundedText(value: unknown, max: number, required = false) {
  if (typeof value !== 'string') return required ? null : undefined;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
  return text || (required ? null : undefined);
}

// Continuity messages are durable server data, not live React state. Rebuild a
// small Track object instead of feeding an arbitrary peer payload into the
// player. Media remains behind Aerie's authenticated, same-origin API.
function safeMediaUrl(value: unknown, optional = false) {
  if (typeof value !== 'string' || value.length > 4096) return optional ? undefined : null;
  try {
    const url = new URL(value, location.origin);
    if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) return optional ? undefined : null;
    url.searchParams.delete('token');
    return url.pathname + url.search + url.hash;
  } catch { return optional ? undefined : null; }
}

function safeTrack(value: unknown): Track | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, any>;
  const id = boundedText(raw.id, 512, true);
  const title = boundedText(raw.title, 512, true);
  const streamUrl = safeMediaUrl(raw.streamUrl);
  const kind = typeof raw.kind === 'string' && TRACK_KINDS.has(raw.kind as Track['kind'])
    ? raw.kind as Track['kind'] : null;
  if (!id || !title || !streamUrl || !kind) return null;
  const duration = Number(raw.durationSec);
  const startAt = Number(raw.startAt);
  // Without these a part of a book would be saved as if it were the whole book.
  const timelineOffset = Number(raw.timelineOffsetSec);
  const totalDuration = Number(raw.totalDurationSec);
  const workTitle = boundedText(raw.workTitle, 512);
  const track: Track = {
    id,
    title,
    streamUrl,
    kind,
    ...(boundedText(raw.subtitle, 512) ? { subtitle: boundedText(raw.subtitle, 512) } : {}),
    ...(safeMediaUrl(raw.artUrl, true) ? { artUrl: safeMediaUrl(raw.artUrl, true) } : {}),
    ...(Number.isFinite(duration) && duration >= 0 && duration <= 365 * 24 * 3600 ? { durationSec: duration } : {}),
    ...(Number.isFinite(startAt) && startAt >= 0 && startAt <= 365 * 24 * 3600 ? { startAt } : {}),
    ...(Number.isFinite(timelineOffset) && timelineOffset >= 0 && timelineOffset <= 365 * 24 * 3600 ? { timelineOffsetSec: timelineOffset } : {}),
    ...(Number.isFinite(totalDuration) && totalDuration > 0 && totalDuration <= 365 * 24 * 3600 ? { totalDurationSec: totalDuration } : {}),
    ...(workTitle ? { workTitle } : {}),
  };
  if (raw.cast && typeof raw.cast === 'object'
      && ['jellyfin', 'audiobookshelf'].includes(String(raw.cast.source))) {
    const itemId = boundedText(raw.cast.itemId, 512, true);
    const fileId = boundedText(raw.cast.fileId, 512);
    if (itemId) track.cast = {
      source: raw.cast.source,
      itemId,
      ...(fileId ? { fileId } : {}),
    };
  }
  return track;
}

function withoutToken(value: any): any {
  if (Array.isArray(value)) return value.map(withoutToken);
  if (value && typeof value === 'object') {
    const out: any = {};
    for (const [key, item] of Object.entries(value)) out[key] = withoutToken(item);
    return out;
  }
  if (typeof value !== 'string' || !value.includes('token=')) return value;
  try {
    const url = new URL(value, location.origin);
    url.searchParams.delete('token');
    return url.origin === location.origin ? url.pathname + url.search + url.hash : url.toString();
  } catch { return value.replace(/([?&])token=[^&#]+&?/g, '$1').replace(/[?&]$/, ''); }
}

const playingTitle = (player: ReturnType<typeof usePlayer.getState>) =>
  player.playing && player.current ? player.current.workTitle || player.current.title : '';

export function currentActivity(pathname: string, search: string) {
  const player = usePlayer.getState();
  let audio: any = null;
  if (player.current) {
    const from = Math.max(0, player.index - 10);
    const queue = player.queue.slice(from, from + 100).map(withoutToken);
    audio = { queue, index: player.index - from, position: player.currentTime || 0, playing: player.playing };
  }
  const video = (window as any).__cbVideo;
  return {
    path: pathname + search,
    title: audio ? player.current!.workTitle || player.current!.title : activityLabel({ path: pathname }),
    kind: video?.itemId ? 'media' : audio ? 'media' : 'page',
    audio,
    video: video?.itemId ? { itemId: video.itemId, position: video.pos || 0, paused: !!video.paused } : null,
    sentAt: new Date().toISOString(),
  };
}

export function ContinuityButton() {
  const location = useLocation();
  const [state, setState] = useState<{ currentDeviceId: string; devices: any[] }>({ currentDeviceId: '', devices: [] });
  const load = () => api.deviceFabric.devices().then(setState).catch(() => {});
  useEffect(() => { load(); const timer = setInterval(load, 30_000); return () => clearInterval(timer); }, []);
  const peers = state.devices.filter(device => device.id !== state.currentDeviceId);
  const send = async (device: any) => {
    try {
      const sent = await api.deviceFabric.send(device.id, 'handoff', currentActivity(location.pathname, location.search));
      // It moves to the other device: two devices playing would also overwrite each other's place in a book.
      // The server leaves out audio the other device cannot play; then it goes on here.
      const player = usePlayer.getState();
      const wasPlaying = player.playing && !!sent?.payload?.audio;
      if (wasPlaying) player.setPlaying(false);
      toast(`Sent to ${device.name}`, 'success', `${wasPlaying ? 'Paused here. ' : ''}Tap Continue on that device within 5 minutes.`);
    } catch (error: any) {
      const gone = error?.status === 404;
      toast(gone ? `${device.name} is no longer online` : `Could not send to ${device.name}`, 'error',
        gone ? 'Open Aerie on that device and try again.' : 'Check your connection and try again.');
      load();
    }
  };
  return (
    <Menu
      trigger={<button type="button" className="icon-btn !w-11 !h-11 !text-white" title="Continue on another device" aria-label="Continue on another device" onClick={load}><Icon.Send size={21} /></button>}
      items={peers.length ? peers.map(device => ({
        label: `${device.name}${device.trusted ? '' : ' (browser)'}`,
        icon: device.type === 'android' ? <Icon.Phone size={16} /> : <Icon.Desktop size={16} />,
        onClick: () => send(device),
      })) : [{ label: 'No other devices online', onClick: () => toast('No other device to send to', 'info', 'Open Aerie on your other device with the same account, then try again.') }]}
    />
  );
}

export function ContinuityReceiver() {
  const location = useLocation();
  const navigate = useNavigate();
  const [incoming, setIncoming] = useState<any>(null);
  // Answered here already. A presence reply that was still under way must not ask again.
  const answered = useRef(new Set<string>());
  const shown = useRef<string | null>(null);
  const show = (message: any) => { shown.current = message?.id || null; setIncoming(message); };
  const receive = (message: any) => { if (!answered.current.has(message.id)) show(message); };
  const playing = usePlayer(playingTitle);
  const [deviceName, setDeviceName] = useState(() => deviceLabel() || 'Web browser');

  useEffect(() => {
    nativeIdentity().then(identity => { if (identity?.name) setDeviceName(identity.name); }).catch(() => {});
  }, []);

  const activity = useMemo(() => ({
    path: location.pathname + location.search,
    title: playing || activityLabel({ path: location.pathname }),
    kind: (window as any).__cbVideo ? 'media' : usePlayer.getState().current ? 'media' : 'page',
  }), [location.pathname, location.search, playing]);

  useEffect(() => {
    const beat = () => { const before = shown.current; return api.deviceFabric.presence({
      name: deviceName,
      capabilities: ['handoff', 'continuity', ...(hasNativeDeviceIdentity() ? ['native', 'secure-storage'] : [])],
      activity,
    }).then(result => {
      if (shown.current !== before) return; // a newer one came in, or it was answered, while this was under way
      const handoff = (result.messages || []).filter((message: any) => message.kind === 'handoff').pop();
      if (handoff) receive(handoff);
      else if (before) show(null); // expired while the phone slept, or answered in another tab
    }).catch(() => {}); };
    beat();
    const timer = setInterval(beat, 60_000);
    // Closing the tab says goodbye instead of staying "online" until presence expires; a bfcache restore re-announces.
    const bye = () => { api.deviceFabric.offline().catch(() => {}); };
    const back = (event: PageTransitionEvent) => { if (event.persisted) beat(); };
    window.addEventListener('pagehide', bye);
    window.addEventListener('pageshow', back);
    return () => { clearInterval(timer); window.removeEventListener('pagehide', bye); window.removeEventListener('pageshow', back); };
  }, [deviceName, activity.path, activity.title]);

  useEffect(() => api.deviceFabric.subscribe(event => {
    if (event?.type === 'message' && event.message?.kind === 'handoff') receive(event.message);
  }), []);

  // The server keeps a handoff for five minutes; do not leave the question standing after that.
  useEffect(() => {
    if (!incoming) return;
    const timer = setTimeout(() => show(null), 5 * 60_000);
    return () => clearTimeout(timer);
  }, [incoming?.id]);

  if (!incoming) return null;
  const answer = () => {
    answered.current.add(incoming.id);
    show(null);
    api.deviceFabric.ack(incoming.id).catch(() => {});
  };
  const accept = () => {
    answer();
    const payload = incoming.payload || {};
    if (payload.audio?.queue?.length) {
      const queue = payload.audio.queue.slice(0, 100).map(safeTrack).filter((track: Track | null): track is Track => !!track);
      const index = Math.min(Math.max(0, Number(payload.audio.index) || 0), queue.length - 1);
      const position = Number(payload.audio.position);
      if (queue[index]) {
        if (Number.isFinite(position) && position >= 0 && position <= 365 * 24 * 3600) {
          queue[index] = { ...queue[index], startAt: position };
        }
        usePlayer.getState().playQueue(queue, index);
        if (payload.audio.playing !== true) usePlayer.getState().setPlaying(false);
      }
    }
    const route = normalizeInternalRoute(payload.path);
    if (route) navigate(route);
  };
  return (
    <div role="status" className="fixed left-1/2 -translate-x-1/2 bottom-20 lg:bottom-6 z-[100] w-[min(92vw,520px)] glass-strong rounded-2xl shadow-float p-4 flex items-center gap-3">
      <div className="w-10 h-10 rounded-xl bg-brand-500/15 text-brand-300 grid place-items-center shrink-0"><Icon.Send size={20} /></div>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-semibold text-white">Continue here?</p>
        <p className="text-xs text-slate-400 line-clamp-2 break-words">{activityLabel(incoming.payload)}</p>
      </div>
      <button className="btn-secondary !px-3 !min-h-11" onClick={answer}>Not now</button>
      <button className="btn-primary !px-3 !min-h-11" onClick={accept}>Continue</button>
    </div>
  );
}
