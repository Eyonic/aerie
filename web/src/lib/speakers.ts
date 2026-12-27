// Aerie Speakers client state: rooms, Raspberry Pi speakers and the queues
// playing on them. One shared poller feeds the Speakers page, the speaker bar
// and the cast picker so they never disagree.
import { useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { api } from './api';
import { useAuth, type Track } from './store';

export interface SpeakerDevice {
  id: string; name: string; hostname: string; ip: string; connected: boolean;
  volume: number; muted: boolean; latency: number; version: string; lastSeen: number; roomId: string | null;
}
export interface SpeakerRoom {
  id: string; name: string; createdAt: string; speakerIds: string[]; online: boolean;
  volume: number; muted: boolean; sessionId: string | null;
}
export interface SpeakerTrack { itemId: string; title: string; subtitle?: string; artUrl?: string; durationSec?: number }
export interface SpeakerSession {
  id: string; streamId: string; roomIds: string[]; state: 'playing' | 'paused' | 'stopped'; error: string | null;
  index: number; repeat: 'off' | 'all' | 'one'; positionSec: number; track: SpeakerTrack | null;
  durationSec: number; queue: SpeakerTrack[];
}
export interface SpeakersState {
  configured: boolean; online: boolean; error?: string | null;
  rooms?: SpeakerRoom[]; speakers?: SpeakerDevice[]; sessions?: SpeakerSession[];
}

const req = <T,>(method: string, path: string, body?: unknown) => api.speakers<T>(method, path, body);

export const speakersApi = {
  access: () => req<{ allowed: boolean }>('GET', '/access'),
  state: () => req<SpeakersState>('GET', '/state'),
  createRoom: (name: string) => req<SpeakerRoom>('POST', '/rooms', { name }),
  renameRoom: (id: string, name: string) => req('PATCH', `/rooms/${encodeURIComponent(id)}`, { name }),
  deleteRoom: (id: string) => req('DELETE', `/rooms/${encodeURIComponent(id)}`),
  roomVolume: (id: string, volume?: number, muted?: boolean) => req('POST', `/rooms/${encodeURIComponent(id)}/volume`, { volume, muted }),
  updateSpeaker: (id: string, patch: { name?: string; roomId?: string | null; latency?: number; volume?: number; muted?: boolean }) =>
    req('PATCH', `/speakers/${encodeURIComponent(id)}`, patch),
  forgetSpeaker: (id: string) => req('DELETE', `/speakers/${encodeURIComponent(id)}`),
  play: (roomIds: string[], tracks: SpeakerTrack[], index: number, positionSec: number, repeat?: string) =>
    req<SpeakerSession>('POST', '/play', { roomIds, tracks, index, positionSec, repeat }),
  control: (sessionId: string, action: 'play' | 'pause' | 'toggle' | 'next' | 'prev' | 'seek' | 'jump' | 'repeat' | 'stop', value?: unknown) =>
    req<{ session: SpeakerSession | null }>('POST', `/sessions/${encodeURIComponent(sessionId)}/control`, { action, value }),
  setRooms: (sessionId: string, roomIds: string[]) => req<SpeakerSession>('POST', `/sessions/${encodeURIComponent(sessionId)}/rooms`, { roomIds }),
  enqueue: (sessionId: string, tracks: SpeakerTrack[], playNext = false) =>
    req<SpeakerSession>('POST', `/sessions/${encodeURIComponent(sessionId)}/queue`, { tracks, playNext }),
};

/** Music tracks that can play on room speakers (Jellyfin library audio). */
export function speakerTrack(track: Track): SpeakerTrack | null {
  if (track.kind !== 'music' || track.cast?.source !== 'jellyfin' || !track.cast.itemId) return null;
  return { itemId: track.cast.itemId, title: track.title, subtitle: track.subtitle, artUrl: track.artUrl, durationSec: track.durationSec };
}

interface SpeakersStore {
  /** null until the server answered for this account. */
  allowed: boolean | null;
  /** The last request did not get through; `state` is then the last known one. */
  failed: boolean;
  state: SpeakersState | null;
  fetchedAt: number;
  refresh: () => Promise<void>;
  checkAccess: () => Promise<boolean>;
}

let inflight: Promise<void> | null = null;
export const useSpeakers = create<SpeakersStore>((set, get) => ({
  allowed: null,
  failed: false,
  state: null,
  fetchedAt: 0,
  async checkAccess() {
    if (get().allowed !== null) return !!get().allowed;
    const user = useAuth.getState().user?.id;
    const sameUser = () => useAuth.getState().user?.id === user;
    try {
      const { allowed } = await speakersApi.access();
      if (!sameUser()) return false;
      set({ allowed });
      return allowed;
    } catch {
      // No answer is not a "no": the next poll asks again.
      if (sameUser()) set({ failed: true });
      return false;
    }
  },
  refresh() {
    if (inflight) return inflight;
    const user = useAuth.getState().user?.id;
    const sameUser = () => useAuth.getState().user?.id === user;
    const run: Promise<void> = (async () => {
      if (!(await get().checkAccess()) || !sameUser()) return;
      try {
        const state = await speakersApi.state();
        if (sameUser()) set({ state, fetchedAt: Date.now(), failed: false });
      } catch (e: any) {
        if (!sameUser()) return;
        if (e?.status === 403) set({ allowed: false, state: null, failed: false });
        else set({ failed: true });
      }
    })().finally(() => { if (inflight === run) inflight = null; });
    inflight = run;
    return run;
  },
}));

// Another family member signing in on this device must not keep the owner's rooms.
useAuth.subscribe((next, previous) => {
  if (next.user?.id === previous.user?.id) return;
  inflight = null;
  useSpeakers.setState({ allowed: null, failed: false, state: null, fetchedAt: 0 });
});

/** What went wrong with the speakers, in words that tell somebody what to do. */
export function speakerErrorText(error: unknown): string {
  const code = String((error as { message?: unknown } | null)?.message || error || '').split(' ')[0];
  if (code === 'speaker_server_unavailable') return 'The speakers do not answer right now. Try again in a minute.';
  if (code === 'track_unavailable') return 'This music cannot be played right now. Try again, or choose something else.';
  if (code === 'speaker_not_found') return 'This speaker is no longer known.';
  if (code === 'speaker_is_online') return 'This speaker is switched on. Unplug it first.';
  if (code === 'room_not_found') return 'This room no longer exists.';
  if (code === 'session_not_found') return 'This music has already stopped.';
  if (code === 'too_many_rooms') return 'You can have up to 32 rooms.';
  if (code === 'too_many_sessions') return 'Four rooms already play their own music. Stop one first.';
  if (code === 'bad_latency') return 'Choose a delay between -1000 and 2000 ms.';
  return 'That did not work. Try again.';
}

/** A slider that shows the finger's place at once and sends one value when it is
 *  let go (or, with keys and screen readers, when it stops changing). */
export function useSlider(value: number, send: (value: number) => Promise<unknown>) {
  const [draft, setDraft] = useState<number | null>(null);
  const pending = useRef<number | null>(null);
  const held = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  const commit = () => {
    held.current = false;
    clearTimeout(timer.current);
    const next = pending.current;
    if (next === null) return;
    pending.current = null;
    void send(next).finally(() => { if (pending.current === null) setDraft(null); });
  };
  return {
    value: draft ?? value,
    input: {
      onPointerDown: () => { held.current = true; },
      onChange: (e: { target: { value: string } }) => {
        pending.current = Number(e.target.value);
        setDraft(pending.current);
        clearTimeout(timer.current);
        if (!held.current) timer.current = setTimeout(commit, 400);
      },
      onPointerUp: commit,
      onPointerCancel: commit,
      onBlur: commit,
    },
  };
}

/** Polls while mounted; faster when something is playing. */
export function startSpeakerPolling(fastMs = 2000, slowMs = 10_000): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  const loop = async () => {
    if (stopped) return;
    if (!document.hidden) await useSpeakers.getState().refresh();
    const playing = useSpeakers.getState().state?.sessions?.some(s => s.state === 'playing');
    timer = setTimeout(loop, playing ? fastMs : slowMs);
  };
  void loop();
  return () => { stopped = true; clearTimeout(timer); };
}

export function roomNames(state: SpeakersState | null, ids: string[]): string {
  const names = ids.map(id => state?.rooms?.find(r => r.id === id)?.name).filter(Boolean) as string[];
  return names.length ? names.join(' + ') : 'Speakers';
}
