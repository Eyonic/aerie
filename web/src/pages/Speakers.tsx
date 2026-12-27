// Speakers — Sonos-style multi-room audio on the home's Raspberry Pi speakers.
// Rooms are set up here (which speaker stands where); playback starts from any
// music player via its cast button and is controlled from here or the speaker bar.
import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { NavIcon } from '../lib/navIcons';
import { Icon } from '../lib/icons';
import { PageHeader, Spinner, EmptyState, railStyle } from '../components/ui';
import { toast } from '../lib/store';
import { cx, formatDuration } from '../lib/utils';
import {
  speakersApi, speakerErrorText, startSpeakerPolling, useSlider, useSpeakers, roomNames,
  type SpeakerDevice, type SpeakerRoom, type SpeakerSession, type SpeakersState,
} from '../lib/speakers';

const fail = (title: string) => (e: unknown) => toast(title, 'error', speakerErrorText(e));

export default function Speakers() {
  const allowed = useSpeakers(s => s.allowed);
  const failed = useSpeakers(s => s.failed);
  const state = useSpeakers(s => s.state);
  const refresh = useSpeakers(s => s.refresh);
  const [newRoom, setNewRoom] = useState('');

  useEffect(() => startSpeakerPolling(1500, 5000), []);

  if (allowed === false) {
    return <EmptyState icon={<Icon.Volume size={28} />} title="Speakers are private"
      subtitle="The home speakers can only be used by their owner's account." />;
  }
  if (!state && failed) {
    return <EmptyState icon={<Icon.Warning size={28} />} title="Speakers are not reachable"
      subtitle="Aerie keeps trying and shows your rooms as soon as it gets an answer."
      action={<button className="btn-secondary" onClick={() => void refresh()}>Try again</button>} />;
  }
  if (!state) return <div className="h-64 grid place-items-center"><Spinner /></div>;

  const rooms = state.rooms || [];
  const speakers = state.speakers || [];
  const sessions = state.sessions || [];
  const unassigned = speakers.filter(s => !s.roomId);

  const addRoom = async (event: React.FormEvent) => {
    event.preventDefault();
    const name = newRoom.trim();
    if (!name) return;
    try { await speakersApi.createRoom(name); setNewRoom(''); await refresh(); }
    catch (e) { fail('Could not add room')(e); }
  };

  return (
    <div className="max-w-5xl mx-auto">
      <PageHeader title="Speakers" icon={<NavIcon.Volume size={26} />}
        subtitle="Music in every room — grouped, in sync, only for you." />

      {(failed || !state.online) && (
        <div className="card p-4 mb-6 flex items-start gap-3 !border-accent-amber/50">
          <Icon.Warning className="text-accent-amber shrink-0 mt-0.5" />
          <div><p className="font-semibold text-white">Speakers are not reachable</p>
            <p className="text-sm muted">This is how the rooms were last seen. Aerie keeps trying.</p></div>
        </div>
      )}

      {sessions.length > 0 && (
        <section className="mb-8">
          <h2 className="section-title mb-3">Now playing</h2>
          <div className="grid grid-cols-1 gap-4">
            {sessions.map(session => <SessionCard key={session.id} session={session} state={state} />)}
          </div>
        </section>
      )}

      {unassigned.length > 0 && (
        <section className="mb-8">
          <h2 className="section-title mb-3">New speakers</h2>
          <div className="grid grid-cols-1 gap-3">
            {unassigned.map(speaker => <NewSpeaker key={speaker.id} speaker={speaker} rooms={rooms} />)}
          </div>
        </section>
      )}

      <section className="mb-8">
        <div className="flex items-center justify-between gap-3 mb-3 flex-wrap">
          <h2 className="section-title">Rooms</h2>
          <form onSubmit={addRoom} className="flex gap-2">
            <input className="input !min-h-10 w-44" placeholder="New room, e.g. Living room" value={newRoom} maxLength={60}
              onChange={e => setNewRoom(e.target.value)} aria-label="New room name" />
            <button className="btn-primary !min-h-10" disabled={!newRoom.trim()}><Icon.Plus size={16} />Add room</button>
          </form>
        </div>
        {rooms.length === 0
          ? <div className="card p-6 text-center">
              <p className="font-semibold text-white">Set up your first room</p>
              <p className="text-sm muted mt-1">Add a room above, then assign the speaker that stands there.</p>
            </div>
          : <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {rooms.map(room => <RoomCard key={room.id} room={room} state={state} />)}
            </div>}
      </section>

      {speakers.length === 0 && state.online && (
        <div className="card p-5 text-sm muted">
          <p className="font-semibold text-white mb-1">No speakers found yet</p>
          A Raspberry Pi speaker appears here a minute after it boots and joins the WiFi.
        </div>
      )}
      <p className="text-xs muted mt-6">
        Start music from <Link to="/music" className="text-brand-300 hover:underline">Music</Link>, open the player's cast
        button and pick a room. Playback continues on the speakers when you close the app.
      </p>
    </div>
  );
}

function SessionCard({ session, state }: { session: SpeakerSession; state: SpeakersState }) {
  const refresh = useSpeakers(s => s.refresh);
  const fetchedAt = useSpeakers(s => s.fetchedAt);
  const [now, setNow] = useState(Date.now());
  const [showQueue, setShowQueue] = useState(false);
  useEffect(() => {
    if (session.state !== 'playing') return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [session.state]);
  const duration = session.durationSec || session.track?.durationSec || 0;
  const position = Math.min(duration || Infinity,
    session.positionSec + (session.state === 'playing' ? Math.max(0, (now - fetchedAt) / 1000) : 0));
  const seek = useSlider(Math.min(position, duration || 1), value => act('seek', value));
  const act = (action: Parameters<typeof speakersApi.control>[1], value?: unknown) =>
    speakersApi.control(session.id, action, value).then(() => refresh()).catch(fail('Speaker control failed'));
  const toggleRoom = (roomId: string) => {
    const next = session.roomIds.includes(roomId) ? session.roomIds.filter(id => id !== roomId) : [...session.roomIds, roomId];
    if (!next.length) return act('stop');
    speakersApi.setRooms(session.id, next).then(() => refresh()).catch(fail('Could not change rooms'));
  };
  const track = session.track;
  const hasNext = session.index < session.queue.length - 1 || session.repeat === 'all';
  return (
    <div className="card p-4">
      <div className="flex gap-4 items-center">
        {track?.artUrl
          ? <img src={track.artUrl} alt="" className="w-20 h-20 rounded-xl object-cover shrink-0 bg-ink-700" />
          : <div className="w-20 h-20 rounded-xl bg-ink-700 text-slate-400 grid place-items-center shrink-0"><Icon.Music size={28} /></div>}
        <div className="min-w-0 flex-1">
          <p className="text-xs text-brand-300 font-medium truncate">{roomNames(state, session.roomIds)}</p>
          <p className="font-semibold text-white truncate">{track?.title || 'Nothing playing'}</p>
          <p className="text-sm muted truncate">{track?.subtitle}</p>
          {session.error && <p className="text-xs text-accent-amber">{speakerErrorText(session.error)}</p>}
        </div>
      </div>
      <div className="flex items-center gap-2 mt-3">
        <span className="text-[11px] tabular-nums muted w-10 text-right">{formatDuration(seek.value)}</span>
        <input type="range" className="cb-range flex-1" min={0} max={duration || 1} step={1} value={seek.value}
          disabled={!duration} aria-label="Playback position" style={railStyle(duration ? Math.min(100, seek.value / duration * 100) : 0)}
          {...seek.input} />
        <span className="text-[11px] tabular-nums muted w-10">{duration ? formatDuration(duration) : '--:--'}</span>
      </div>
      <div className="flex items-center justify-center gap-2 mt-2">
        <button className={cx('icon-btn !w-10 !h-10', session.repeat !== 'off' && 'control-on')} title={`Repeat: ${session.repeat}`}
          aria-label="Repeat" onClick={() => act('repeat', session.repeat === 'off' ? 'all' : session.repeat === 'all' ? 'one' : 'off')}>
          <span className="relative grid place-items-center"><Icon.Repeat size={18} />{session.repeat === 'one' && <span className="absolute text-[9px] font-bold">1</span>}</span>
        </button>
        <button className="icon-btn !w-11 !h-11" aria-label="Previous" onClick={() => act('prev')}><Icon.Prev size={20} /></button>
        <button className="play-btn w-12 h-12" aria-label={session.state === 'playing' ? 'Pause' : 'Play'}
          onClick={() => act('toggle')}>{session.state === 'playing' ? <Icon.Pause size={22} /> : <Icon.Play size={22} />}</button>
        <button className="icon-btn !w-11 !h-11" aria-label="Next" disabled={!hasNext} onClick={() => act('next')}><Icon.Next size={20} /></button>
        <button className="icon-btn !w-10 !h-10" aria-label="Stop and release the rooms" title="Stop" onClick={() => act('stop')}><Icon.Close size={18} /></button>
      </div>
      <div className="flex flex-wrap gap-2 mt-3">
        {(state.rooms || []).map(room => {
          const on = session.roomIds.includes(room.id);
          return (
            <button key={room.id} onClick={() => toggleRoom(room.id)} aria-pressed={on}
              disabled={!on && !room.online} title={room.online ? undefined : 'Speaker offline'}
              className={cx('chip', on && 'chip-on', !on && !room.online && 'opacity-40')}>
              {on && <Icon.Check size={13} />}{room.name}
            </button>
          );
        })}
      </div>
      {session.queue.length > 1 && (
        <div className="mt-3">
          <button className="text-xs muted hover:text-white flex items-center gap-1 min-h-10" aria-expanded={showQueue} onClick={() => setShowQueue(v => !v)}>
            <Icon.List size={14} />Queue · {session.index + 1} / {session.queue.length}
          </button>
          {showQueue && (
            <ol className="mt-2 max-h-72 overflow-y-auto rounded-xl border border-white/10 divide-y divide-white/5">
              {session.queue.map((t, i) => (
                <li key={`${t.itemId}-${i}`}>
                  <button onClick={() => act('jump', i)}
                    className={cx('w-full px-3 py-2 text-left flex gap-3 hover:bg-white/5', i === session.index ? 'text-brand-400' : 'text-white')}>
                    <span className="w-6 text-xs muted tabular-nums text-right">{i + 1}</span>
                    <span className="min-w-0 flex-1"><span className="block truncate text-sm">{t.title}</span>
                      {t.subtitle && <span className="block truncate text-xs muted">{t.subtitle}</span>}</span>
                  </button>
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </div>
  );
}

function RoomCard({ room, state }: { room: SpeakerRoom; state: SpeakersState }) {
  const refresh = useSpeakers(s => s.refresh);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(room.name);
  const members = (state.speakers || []).filter(s => s.roomId === room.id);
  const session = state.sessions?.find(s => s.id === room.sessionId);
  const save = async () => {
    setEditing(false);
    if (name.trim() && name.trim() !== room.name) await speakersApi.renameRoom(room.id, name.trim()).then(() => refresh()).catch(fail('Rename failed'));
  };
  const remove = async () => {
    if (!confirm(`Remove the room "${room.name}"? Its speakers become unassigned.`)) return;
    await speakersApi.deleteRoom(room.id).then(() => refresh()).catch(fail('Could not remove room'));
  };
  const volume = useSlider(room.volume, value => speakersApi.roomVolume(room.id, value).then(() => refresh()).catch(fail('Volume change failed')));
  return (
    <div className="card p-4">
      <div className="flex items-center gap-2">
        <span className={cx('w-2.5 h-2.5 rounded-full shrink-0', room.online ? 'bg-accent-green' : 'bg-slate-600')} title={room.online ? 'Online' : 'Offline'} />
        {editing
          ? <input className="input !min-h-9 flex-1" autoFocus value={name} maxLength={60} onChange={e => setName(e.target.value)}
              onBlur={save} onKeyDown={e => { if (e.key === 'Enter') void save(); if (e.key === 'Escape') { setName(room.name); setEditing(false); } }}
              aria-label="Room name" />
          : <button className="font-semibold text-white text-lg truncate flex-1 text-left min-h-10" onClick={() => { setName(room.name); setEditing(true); }} title="Rename room">{room.name}</button>}
        <button className="icon-btn !w-10 !h-10" onClick={() => speakersApi.roomVolume(room.id, undefined, !room.muted).then(() => refresh()).catch(fail('Mute failed'))}
          aria-label={room.muted ? 'Unmute room' : 'Mute room'} title={room.muted ? 'Unmute' : 'Mute'} disabled={!room.online}>
          <Icon.Volume size={17} className={room.muted ? 'opacity-40' : ''} />
        </button>
        <button className="icon-btn !w-10 !h-10" onClick={remove} aria-label="Remove room" title="Remove room"><Icon.Trash size={16} /></button>
      </div>
      <p className="text-sm muted mt-1 truncate">
        {session?.track && session.state !== 'stopped' ? `${session.state === 'playing' ? 'Playing' : 'Paused'} · ${session.track.title}` : room.online ? 'Ready' : members.length ? 'Speaker offline' : 'No speaker assigned'}
      </p>
      {members.length > 0 && (
        <div className="flex items-center gap-3 mt-3">
          <Icon.Volume size={16} className="muted shrink-0" />
          <input type="range" className="cb-range cb-volume flex-1" style={railStyle(volume.value)} min={0} max={100} step={1} value={volume.value} disabled={!room.online}
            {...volume.input}
            aria-label={`${room.name} volume`} />
          <span className="text-xs tabular-nums muted w-8 text-right">{volume.value}</span>
        </div>
      )}
      <div className="mt-3 grid gap-2">
        {members.map(speaker => <SpeakerRow key={speaker.id} speaker={speaker} rooms={state.rooms || []} />)}
        {!members.length && <p className="text-xs muted">Assign a speaker from “New speakers”, or move one here from another room.</p>}
      </div>
    </div>
  );
}

function SpeakerRow({ speaker, rooms }: { speaker: SpeakerDevice; rooms: SpeakerRoom[] }) {
  const refresh = useSpeakers(s => s.refresh);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(speaker.name);
  const [latency, setLatency] = useState(String(speaker.latency));
  const update = (patch: Parameters<typeof speakersApi.updateSpeaker>[1]) =>
    speakersApi.updateSpeaker(speaker.id, patch).then(() => refresh()).catch(fail('Speaker update failed'));
  const level = useSlider(speaker.volume, value => update({ volume: value }));
  return (
    <div className="rounded-xl bg-white/[0.03] border border-white/[0.06]">
      <button className="w-full min-h-11 px-3 py-2 flex items-center gap-2 text-left" onClick={() => setOpen(v => !v)} aria-expanded={open}>
        <span className={cx('w-2 h-2 rounded-full', speaker.connected ? 'bg-accent-green' : 'bg-slate-600')} />
        <span className="text-sm text-white truncate flex-1">{speaker.name}</span>
        <span className="text-xs muted">{speaker.connected ? `${speaker.volume}%` : 'offline'}</span>
        <Icon.ChevronDown size={14} className={cx('muted transition', open && 'rotate-180')} />
      </button>
      {open && (
        <div className="px-3 pb-3 grid gap-2 text-sm">
          <p className="text-xs muted">{speaker.hostname || speaker.id}{speaker.ip ? ` · ${speaker.ip}` : ''}{speaker.version ? ` · snapclient ${speaker.version}` : ''}</p>
          <label className="grid gap-1"><span className="text-xs muted">Speaker name</span>
            <input className="input !min-h-9" value={name} maxLength={60} onChange={e => setName(e.target.value)}
              onBlur={() => name.trim() && name !== speaker.name && update({ name: name.trim() })} /></label>
          <label className="grid gap-1"><span className="text-xs muted">Volume</span>
            <input type="range" className="cb-range cb-volume" style={railStyle(level.value)} min={0} max={100} value={level.value} disabled={!speaker.connected} {...level.input} /></label>
          <label className="grid gap-1"><span className="text-xs muted">Delay correction (ms) — raise if this speaker plays ahead of others</span>
            <input className="input !min-h-9" inputMode="numeric" value={latency} onChange={e => setLatency(e.target.value.replace(/[^\d-]/g, ''))}
              onBlur={() => latency !== String(speaker.latency) && update({ latency: Number(latency) || 0 })} /></label>
          <label className="grid gap-1"><span className="text-xs muted">Room</span>
            <select className="input !min-h-9" value={speaker.roomId || ''} onChange={e => update({ roomId: e.target.value || null })}>
              <option value="">Not in a room</option>
              {rooms.map(room => <option key={room.id} value={room.id}>{room.name}</option>)}
            </select></label>
          {!speaker.connected && (
            <button className="btn-secondary !min-h-9 justify-center" onClick={() => speakersApi.forgetSpeaker(speaker.id).then(() => refresh()).catch(fail('Could not forget speaker'))}>
              Forget this speaker
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function NewSpeaker({ speaker, rooms }: { speaker: SpeakerDevice; rooms: SpeakerRoom[] }) {
  const refresh = useSpeakers(s => s.refresh);
  const [roomName, setRoomName] = useState('');
  const assign = async (roomId: string) => {
    await speakersApi.updateSpeaker(speaker.id, { roomId }).then(() => refresh()).catch(fail('Could not assign speaker'));
  };
  const createAndAssign = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!roomName.trim()) return;
    try {
      const room = await speakersApi.createRoom(roomName.trim());
      await speakersApi.updateSpeaker(speaker.id, { roomId: room.id, name: `${room.name} speaker` });
      setRoomName('');
      await refresh();
      toast(`${room.name} is ready`, 'success', 'Pick it from the cast button in any music player.');
    } catch (e) { fail('Could not set up the room')(e); }
  };
  return (
    <div className="card p-4 !border-brand-500/50">
      <div className="flex items-center gap-3">
        <span className={cx('w-2.5 h-2.5 rounded-full', speaker.connected ? 'bg-accent-green' : 'bg-slate-600')} />
        <div className="min-w-0 flex-1">
          <p className="font-semibold text-white truncate">{speaker.name}</p>
          <p className="text-xs muted truncate">{speaker.hostname}{speaker.ip ? ` · ${speaker.ip}` : ''} · {speaker.connected ? 'online' : 'offline'}</p>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap gap-2 items-center">
        <span className="text-sm muted">Where does it stand?</span>
        {rooms.map(room => <button key={room.id} className="chip" onClick={() => assign(room.id)}>{room.name}</button>)}
        <form onSubmit={createAndAssign} className="flex gap-2">
          <input className="input !min-h-9 w-40" placeholder="New room name" value={roomName} maxLength={60}
            onChange={e => setRoomName(e.target.value)} aria-label="New room for this speaker" />
          <button className="btn-primary !min-h-9" disabled={!roomName.trim()}>Set up</button>
        </form>
      </div>
    </div>
  );
}
