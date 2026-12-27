// Compact remote for music playing on the room speakers. Takes the audio
// player's place while this device itself plays nothing, so the speakers can
// be paused, skipped and turned down from any page.
import React, { useEffect } from 'react';
import { Link } from 'react-router-dom';
import { Icon } from '../lib/icons';
import { cx } from '../lib/utils';
import { toast } from '../lib/store';
import { roomNames, speakerErrorText, speakersApi, startSpeakerPolling, useSlider, useSpeakers } from '../lib/speakers';
import { railStyle } from './ui';

export function SpeakerBar() {
  const allowed = useSpeakers(s => s.allowed);
  const state = useSpeakers(s => s.state);
  const refresh = useSpeakers(s => s.refresh);

  // Unknown (null) polls too: the first poll asks whether this account may.
  const poll = allowed !== false;
  useEffect(() => (poll ? startSpeakerPolling(3000, 15_000) : undefined), [poll]);

  const session = state?.sessions?.find(s => s.state === 'playing') || state?.sessions?.find(s => s.state === 'paused');
  const rooms = (state?.rooms || []).filter(r => session?.roomIds.includes(r.id));
  const roomVolume = rooms.length ? Math.round(rooms.reduce((a, r) => a + r.volume, 0) / rooms.length) : 0;
  const volume = useSlider(roomVolume, value => Promise.all(rooms.map(r => speakersApi.roomVolume(r.id, value)))
    .then(() => refresh()).catch(e => toast('Volume change failed', 'error', speakerErrorText(e))));
  if (!allowed || !session?.track) return null;

  const act = (action: 'toggle' | 'next' | 'prev' | 'stop') =>
    speakersApi.control(session.id, action).then(() => refresh()).catch((e: any) => toast('Speaker control failed', 'error', speakerErrorText(e)));

  return (
    <div className="shrink-0 h-16 bg-ink-850 border-t border-ink-600 px-3 sm:px-4 flex items-center gap-3 z-40 relative" role="region" aria-label="Speakers remote">
      <Link to="/speakers" className="flex items-center gap-3 min-w-0 flex-1">
        {session.track.artUrl
          ? <img src={session.track.artUrl} alt="" className="w-11 h-11 rounded-lg object-cover bg-white/5 shrink-0" />
          : <div className="w-11 h-11 rounded-lg bg-white/5 grid place-items-center shrink-0"><Icon.Music size={20} /></div>}
        <div className="min-w-0">
          <p className="text-sm font-semibold text-white truncate">{session.track.title}</p>
          <p className="text-xs text-brand-300 truncate flex items-center gap-1"><Icon.Volume size={12} />{roomNames(state, session.roomIds)}</p>
        </div>
      </Link>
      <div className="flex items-center gap-1">
        <button className="icon-btn !w-11 !h-11 hidden sm:grid" aria-label="Previous" onClick={() => act('prev')}><Icon.Prev size={18} /></button>
        <button className="play-btn w-11 h-11" aria-label={session.state === 'playing' ? 'Pause speakers' : 'Play speakers'}
          onClick={() => act('toggle')}>{session.state === 'playing' ? <Icon.Pause size={18} /> : <Icon.Play size={18} />}</button>
        <button className="icon-btn !w-11 !h-11" aria-label="Next" disabled={session.index >= session.queue.length - 1 && session.repeat !== 'all'} onClick={() => act('next')}><Icon.Next size={18} /></button>
      </div>
      <div className={cx('hidden md:flex items-center gap-2 w-40')}>
        <Icon.Volume size={16} className="muted shrink-0" />
        <input type="range" className="cb-range cb-volume flex-1" style={railStyle(volume.value)} min={0} max={100} value={volume.value} aria-label="Speakers volume" {...volume.input} />
      </div>
      <button className="icon-btn !w-11 !h-11" aria-label="Stop speakers" title="Stop" onClick={() => act('stop')}><Icon.Close size={16} /></button>
    </div>
  );
}
