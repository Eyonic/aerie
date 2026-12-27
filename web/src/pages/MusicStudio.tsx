import React, { useState, useEffect, useRef, useCallback } from 'react';
import { api } from '../lib/api';
import { NavIcon } from '../lib/navIcons';
import { Icon } from '../lib/icons';
import { cx, formatRelative, formatDuration } from '../lib/utils';
import { toast, useAuth, usePlayer, type Track } from '../lib/store';
import { Spinner, PageLoader, EmptyState, PageHeader, Badge, ConfirmModal, railStyle } from '../components/ui';

// ---- backend track shape (music-gen) ----
interface GenTrack {
  id: string;
  prompt: string;
  lyrics?: string;
  status: 'queued' | 'running' | 'done' | 'error';
  url?: string;
  durationSec?: number;
  progress?: number;
  error?: string;
  createdAt?: string;
}

// Engine status shape (server also returns live gpu state)
interface EngineStatus {
  up: boolean;
  queue?: number;
  gpu?: { busy?: boolean; running?: string | null; runningSeconds?: number; queued?: number };
}

// The server stores createdAt as UTC but serializes it WITHOUT a timezone
// (e.g. "2026-07-04 08:47:10"). new Date() would parse that as *local* time,
// so a freshly made track reads hours off ("2h ago"). Normalize to a real
// UTC ISO string first.
//
// Second, createdAt is stamped by the *server* clock, which on a self-hosted box
// routinely drifts several minutes from the viewer's device clock. Measured naively
// against the browser clock, a just-created track reads "~10m ago". We correct for
// that by shifting the timestamp by the measured server↔client skew so it is compared
// against server "now" — a fresh track then reads "just now".
function relTime(s?: string, skewMs = 0): string {
  if (!s) return '';
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/.exec(s.trim());
  const iso = m ? `${m[1]}T${m[2]}Z` : s;
  const t = Date.parse(iso);
  if (isNaN(t)) return formatRelative(s);
  return formatRelative(new Date(t - skewMs).toISOString());
}

const GENRE_PRESETS: { label: string; prompt: string; emoji: string }[] = [
  { label: 'Lofi Chill', emoji: '🌙', prompt: 'lofi hip hop, chill, mellow piano, vinyl crackle, relaxed boom bap beat' },
  { label: 'Synthwave', emoji: '🌆', prompt: 'retro synthwave, 80s, pulsing analog synths, driving bass, neon nostalgia' },
  { label: 'Epic Cinematic', emoji: '🎬', prompt: 'epic orchestral cinematic, soaring strings, powerful drums, heroic brass' },
  { label: 'Deep House', emoji: '🪩', prompt: 'deep house, four on the floor, warm bassline, groovy, late night club vibe' },
  { label: 'Acoustic Folk', emoji: '🪕', prompt: 'acoustic folk, fingerpicked guitar, warm vocals, cozy campfire, heartfelt' },
  { label: 'Jazz Cafe', emoji: '☕', prompt: 'smooth jazz, upright bass, brushed drums, saxophone, cozy cafe ambience' },
  { label: 'Ambient', emoji: '🌌', prompt: 'ambient soundscape, ethereal pads, gentle drones, dreamy, meditative' },
  { label: 'Trap Beat', emoji: '🔥', prompt: 'modern trap beat, hard 808s, crisp hi-hats, dark melodic, hard hitting' },
  { label: 'Metal', emoji: '🤘', prompt: 'heavy metal, distorted guitars, double kick drums, aggressive, powerful' },
  { label: 'Pop Anthem', emoji: '✨', prompt: 'upbeat pop anthem, catchy hook, bright synths, punchy drums, feel good' },
];

// Map raw backend error strings to plain words; the raw text stays under "Show details".
function friendlyError(raw?: string): string {
  const r = (raw || '').toLowerCase();
  if (/too_many_active/.test(r)) return 'You already have 3 songs in the making. Wait until one is finished.';
  if (/quota/.test(r)) return 'Your storage is full, so the song could not be saved. Delete something and try again.';
  if (/ai_disabled|feature_disabled/.test(r)) return 'AI is turned off for your account.';
  if (/vram|out of memory|\boom\b|cuda|memory/.test(r))
    return 'The server ran out of graphics memory. Try a shorter song, or try again a little later.';
  if (/network_error|upstream_status|http 5\d\d|fetch failed|failed to fetch|econn/.test(r))
    return 'The music maker could not be reached. Try again a little later.';
  if (/timed out|timeout|deadline/.test(r))
    return 'This took too long and was stopped. Try again, or choose a shorter song.';
  return 'The song could not be made. Please try again.';
}

const isPreset = (text: string) => GENRE_PRESETS.some(g => g.prompt === text.trim());

// What someone typed survives leaving the page or a reload.
const draftKey = (accountId?: number) => `aerie_music_draft:${accountId ?? 0}`;
function readDraft(accountId?: number): { prompt: string; lyrics: string; duration: number } {
  try {
    const d = JSON.parse(sessionStorage.getItem(draftKey(accountId)) || '{}');
    const duration = Number(d.duration);
    return {
      prompt: typeof d.prompt === 'string' ? d.prompt : '',
      lyrics: typeof d.lyrics === 'string' ? d.lyrics : '',
      duration: duration >= 10 && duration <= 240 ? duration : 30,
    };
  } catch { return { prompt: '', lyrics: '', duration: 30 }; }
}

function fileNameFor(t: GenTrack): string {
  const name = t.prompt.replace(/[^\p{L}\p{N}]+/gu, ' ').trim().slice(0, 50).trim();
  return `${name || 'Aerie song'}.mp3`;
}

function Slider({ label, value, min, max, step = 1, onChange, format }: {
  label: string; value: number; min: number; max: number; step?: number; onChange: (v: number) => void; format: (v: number) => string;
}) {
  const pct = ((value - min) / (max - min)) * 100;
  return (
    <div>
      <div className="flex items-center justify-between mb-2">
        <span className="text-xs font-medium text-slate-300">{label}</span>
        <span className="text-xs font-semibold text-white tabular-nums">{format(value)}</span>
      </div>
      <input
        type="range" aria-label={label} aria-valuetext={format(value)} min={min} max={max} step={step} value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="cb-range aerie-player-hit w-full"
        style={railStyle(pct)}
      />
    </div>
  );
}

export default function MusicStudio() {
  const playTrack = usePlayer(s => s.playTrack);

  const [engine, setEngine] = useState<EngineStatus | null>(null);
  const [tracks, setTracks] = useState<GenTrack[] | null>(null);

  const [loadFailed, setLoadFailed] = useState(false);
  const [checking, setChecking] = useState(false);

  const accountId = useAuth(s => s.user?.id);
  const [draft] = useState(() => readDraft(accountId));
  const [prompt, setPrompt] = useState(draft.prompt);
  const [lyrics, setLyrics] = useState(draft.lyrics);
  const [duration, setDuration] = useState(draft.duration);
  const [busy, setBusy] = useState(false);
  const [confirmDel, setConfirmDel] = useState<GenTrack | null>(null);
  // serverMs - clientMs, from a response Date header (see relTime).
  const [skewMs, setSkewMs] = useState(0);

  const inFlight = useRef(false);
  const loadSeq = useRef({ asked: 0, shown: 0 });

  useEffect(() => {
    try { sessionStorage.setItem(draftKey(accountId), JSON.stringify({ prompt, lyrics, duration })); } catch { /* storage blocked */ }
  }, [accountId, prompt, lyrics, duration]);

  const loadTracks = useCallback(async () => {
    const seq = ++loadSeq.current.asked;
    try {
      const t = await api.musicGen.tracks();
      // On a slow line answers can arrive out of order; never go back to an older list.
      if (seq < loadSeq.current.shown) return;
      loadSeq.current.shown = seq;
      setTracks(Array.isArray(t) ? t : []);
      setLoadFailed(false);
    } catch {
      // Keep the songs on screen; one missed answer must not empty the list.
      if (seq > loadSeq.current.shown) setLoadFailed(true);
    }
  }, []);

  const loadStatus = useCallback(async () => {
    try { setEngine(await api.musicGen.status()); }
    catch { setEngine(prev => prev ?? { up: false }); }
  }, []);

  async function checkEngine() {
    setChecking(true);
    await loadStatus();
    setChecking(false);
  }

  useEffect(() => {
    loadStatus();
    loadTracks();
    // Measure server↔client clock skew from a response Date header so relative
    // timestamps track server time, not the (possibly-drifted) device clock.
    fetch('/api/apps', { cache: 'no-store' }).then(r => {
      const d = r.headers.get('date');
      if (d) { const server = Date.parse(d); if (!isNaN(server)) setSkewMs(server - Date.now()); }
    }).catch(() => { /* keep skew 0 */ });
  }, [loadStatus, loadTracks]);

  // Poll while work is queued or running. The durable server queue exposes the
  // distinction so a track waiting for the shared GPU is not called running.
  const anyRunning = (tracks || []).some(t => t.status === 'queued' || t.status === 'running');
  const offline = engine?.up === false;
  useEffect(() => {
    if (!anyRunning && !loadFailed && !offline) return;
    const refresh = () => {
      if (document.hidden) return;
      loadStatus();
      if (anyRunning || loadFailed) loadTracks();
    };
    const timer = setInterval(refresh, anyRunning ? 3000 : 15_000);
    document.addEventListener('visibilitychange', refresh);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', refresh); };
  }, [anyRunning, loadFailed, offline, loadTracks, loadStatus]);

  async function generate() {
    const text = prompt.trim();
    if (!text) { toast('Describe a style first', 'warning', 'e.g. "lofi hip hop, chill, mellow piano"'); return; }
    await submit({ prompt: text, lyrics: lyrics.trim() || undefined, durationSec: duration });
  }

  // `replaces`: the failed card that gives way to this new attempt. Everything stays
  // locked until it is gone, so a second tap cannot start the same song twice.
  async function submit(song: { prompt: string; lyrics?: string; durationSec?: number }, replaces?: string) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      await api.musicGen.generate(song);
      toast('Your song is in the making', 'success', 'This can take a few minutes. You get a message when it is ready.');
      if (replaces) await api.musicGen.remove(replaces).catch(() => { /* the old card can still be deleted by hand */ });
      await Promise.all([loadTracks(), loadStatus()]);
    } catch (e: any) {
      toast('Could not start your song', 'error', friendlyError(e?.message));
      // The answer can get lost after the song was already accepted.
      loadTracks();
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  const retry = (t: GenTrack) => submit({ prompt: t.prompt, lyrics: t.lyrics || undefined, durationSec: t.durationSec }, t.id);

  // A preset replaces another preset, but is added to words someone typed.
  // Tapping a highlighted preset takes it out again.
  function pickPreset(text: string) {
    const own = prompt.trim();
    if (own.includes(text)) {
      const [before, ...after] = own.split(text);
      setPrompt([before, after.join(text)].map(part => part.replace(/^[,\s]+|[,\s]+$/g, '')).filter(Boolean).join(', '));
      return;
    }
    setPrompt(!own || isPreset(own) ? text : `${own.replace(/[,\s]+$/, '')}, ${text}`);
  }

  async function doDelete(t: GenTrack) {
    try {
      await api.musicGen.remove(t.id);
      setTracks(prev => (prev || []).filter(x => x.id !== t.id));
      toast('Song deleted', 'success');
    } catch (e: any) {
      toast('Could not delete the song', 'error', 'Check your connection and try again.');
    }
    setConfirmDel(null);
  }

  function playInAerie(t: GenTrack) {
    if (!t.url) return;
    const track: Track = {
      id: `musicgen:${t.id}`,
      title: t.prompt.slice(0, 60) || 'AI song',
      subtitle: 'AI Music Studio',
      streamUrl: api.musicGen.audioUrl(t.url),
      kind: 'music',
      durationSec: t.durationSec,
    };
    playTrack(track);
    toast('Playing in Aerie', 'success');
  }

  // Strict online check: null only before the first status load, otherwise a
  // real boolean straight from api.musicGen.status().up.
  const up = engine == null ? null : engine.up === true;
  // Live GPU state (music shares one GPU with the AI Image Studio via the mutex).
  const gpuBusy = !!engine?.gpu?.busy;
  const gpuRunning = engine?.gpu?.running || null;
  const list = tracks || [];
  const doneCount = list.filter(t => t.status === 'done').length;

  return (
    <div className="animate-fade-in">
      <PageHeader
        title="AI Music Studio"
        subtitle="Describe the music you want, and Aerie makes the song for you."
        icon={<NavIcon.MusicSpark size={26} />}
        actions={
          <div className="flex items-center gap-2">
            {up === false && (
              <button onClick={checkEngine} disabled={checking} className="btn-secondary">
                {checking ? <Spinner size={15} /> : <Icon.Refresh size={15} />} Check again
              </button>
            )}
            <span className={cx('chip', !up && 'text-slate-400')}>
              <span className={cx('w-1.5 h-1.5 rounded-full mr-0.5', up ? 'bg-accent-green' : up === false ? 'bg-accent-red' : 'bg-slate-500')} />
              {up == null ? 'Checking…' : up ? 'Ready' : 'Not available'}
              {up && engine?.queue ? ` · ${engine.queue} waiting` : ''}
            </span>
          </div>
        }
      />

      {/* ---- Status banners ---- */}
      {up === false && (
        <div className="mb-4 rounded-2xl border border-accent-red/30 bg-ink-850 px-4 py-3 flex items-start gap-3 animate-fade-in">
          <div className="w-9 h-9 rounded-xl bg-accent-red/15 grid place-items-center text-accent-red shrink-0"><Icon.Warning size={18} /></div>
          <div className="min-w-0">
            <p className="text-sm font-semibold text-white">The music maker is not available</p>
            <p className="text-xs text-slate-300 mt-0.5">New songs cannot be made right now. This page checks by itself when it is back; your finished songs still play.</p>
          </div>
        </div>
      )}
      <div className="mb-6 rounded-2xl border border-ink-600 bg-ink-850 px-4 py-3 flex items-start gap-3">
        <div className="w-9 h-9 rounded-xl bg-ink-700 grid place-items-center text-brand-400 shrink-0"><Icon.Info size={18} /></div>
        <div className="min-w-0">
          {up && gpuBusy && gpuRunning !== 'music' ? (
            <p className="text-xs text-slate-300 leading-relaxed">
              The server is <span className="font-semibold">busy right now</span>
              {gpuRunning === 'image' ? ' making an AI image' : ''}. Your song waits its turn and starts by itself.
            </p>
          ) : (
            <p className="text-xs text-slate-300 leading-relaxed">
              A song takes a few minutes. You can leave this page: you get a message when it is ready. Songs and
              pictures from the <span className="font-semibold">AI Image Studio</span> are made one at a time.
            </p>
          )}
        </div>
      </div>

      {/* ---- Composer ---- */}
      <div className="card p-0 overflow-hidden mb-8 relative">
        <div className="relative p-5 sm:p-6 grid lg:grid-cols-[1fr_300px] gap-6">
          {/* prompt column */}
          <div className="flex flex-col gap-3 min-w-0">
            <label htmlFor="music-style" className="section-title flex items-center gap-2"><Icon.Sparkles size={13} /> Style / genre</label>
            <textarea
              id="music-style"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') generate(); }}
              placeholder="lofi hip hop, chill, mellow piano, warm vinyl crackle, relaxed beat…"
              rows={3}
              className="input resize-none text-[15px] leading-relaxed min-h-[84px]"
            />

            <div>
              <p className="section-title mb-2">Presets</p>
              <div className="flex flex-wrap gap-2">
                {GENRE_PRESETS.map(g => (
                  <button key={g.label} type="button" onClick={() => pickPreset(g.prompt)} aria-pressed={prompt.includes(g.prompt)}
                    className={cx('chip transition-colors', prompt.includes(g.prompt) && 'chip-on')}>
                    <span className="mr-0.5">{g.emoji}</span> {g.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="mt-1">
              <label htmlFor="music-lyrics" className="section-title flex items-center gap-2 mb-2">
                <Icon.Edit size={13} /> Lyrics
                <span className="muted font-normal normal-case tracking-normal text-[11px]">optional</span>
              </label>
              <textarea
                id="music-lyrics"
                value={lyrics}
                onChange={(e) => setLyrics(e.target.value)}
                placeholder="Leave empty for music without singing&#10;&#10;[verse]&#10;Write your lyrics here…&#10;[chorus]&#10;…"
                rows={5}
                className="input resize-none text-sm leading-relaxed min-h-[120px]"
              />
            </div>
          </div>

          {/* settings column */}
          <div className="flex flex-col gap-5">
            <Slider label="Duration" value={duration} min={10} max={240} step={5} format={formatDuration} onChange={setDuration} />
            <p className="text-[11px] text-slate-500 -mt-3">The song can end a little earlier. Longer songs take longer to make.</p>

            <button onClick={generate} disabled={busy || !prompt.trim()}
              className="btn-primary w-full justify-center h-11 text-[15px] mt-auto">
              {busy ? <><Spinner size={16} /> Starting…</> : <><Icon.Music size={17} /> Generate music</>}
            </button>
            <p className="text-[11px] text-slate-500 text-center -mt-2 [@media(pointer:coarse)]:hidden">⌘ / Ctrl + Enter to generate</p>
          </div>
        </div>
      </div>

      {/* ---- Tracks ---- */}
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-lg font-semibold text-white tracking-tight flex items-center gap-2">
          <Icon.Play size={16} className="text-brand-500" /> Your songs
          {doneCount > 0 && <Badge color="slate">{doneCount}</Badge>}
        </h2>
        <button onClick={loadTracks} className="icon-btn" aria-label="Refresh"><Icon.Refresh size={16} /></button>
      </div>

      {tracks !== null && loadFailed && (
        <p role="status" className="muted text-xs mb-3">No connection right now. This list updates by itself when it is back.</p>
      )}

      {tracks === null && loadFailed ? (
        <EmptyState
          icon={<Icon.Warning size={28} />}
          title="Could not load your songs"
          subtitle="This page keeps trying by itself."
          action={<button onClick={loadTracks} className="btn-secondary">Try again</button>}
        />
      ) : tracks === null ? (
        <PageLoader />
      ) : list.length === 0 ? (
        <EmptyState
          art="emptyMusic"
          icon={<Icon.Music size={28} />}
          title="No songs yet"
          subtitle="Describe the music you want above and press Generate music. Your songs appear here."
        />
      ) : (
        <div className="grid gap-4 sm:grid-cols-2">
          {list.map((t: GenTrack) => (
            <TrackCard key={t.id} t={t} skewMs={skewMs} onDelete={() => { setConfirmDel(t); }} onPlay={() => { playInAerie(t); }}
              onRetry={() => { retry(t); }} busy={busy} behindImage={gpuRunning === 'image'} />
          ))}
        </div>
      )}

      <ConfirmModal
        open={!!confirmDel}
        onClose={() => setConfirmDel(null)}
        onConfirm={() => confirmDel && doDelete(confirmDel)}
        title="Delete song?"
        message="This song will be removed for good. This cannot be undone."
        confirmLabel="Delete"
        danger
      />
    </div>
  );
}

function TrackCard({ t, skewMs = 0, onDelete, onPlay, onRetry, busy, behindImage }: {
  t: GenTrack; skewMs?: number; onDelete: () => void; onPlay: () => void; onRetry: () => void; busy: boolean; behindImage: boolean;
}) {
  // The server marks a song as running while an image still holds the GPU.
  const waiting = t.status === 'queued' || (t.status === 'running' && !t.progress && behindImage);
  const audioUrl = t.url ? api.musicGen.audioUrl(t.url) : undefined;
  return (
    <div className="card p-4 flex flex-col gap-3 min-w-0 animate-fade-in">
      <div className="flex items-start gap-3 min-w-0">
        <div className={cx('w-10 h-10 rounded-xl grid place-items-center shrink-0',
          t.status === 'done' ? 'bg-ink-700 text-brand-400'
            : t.status === 'error' ? 'bg-accent-red/15 text-accent-red'
              : 'bg-ink-700 text-slate-300')}>
          {t.status === 'running' || t.status === 'queued' ? <Spinner size={18} /> : <Icon.Music size={18} />}
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-white leading-snug line-clamp-2 break-words">{t.prompt || 'Untitled song'}</p>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mt-1 text-[11px] text-slate-500">
            {waiting && <span className="text-brand-400 font-medium">{behindImage ? 'Waiting for an image to finish…' : 'Waiting its turn…'}</span>}
            {t.status === 'running' && !waiting && (
              <span className="text-brand-400 font-medium tabular-nums">Composing…{t.progress ? ` ${Math.round(t.progress * 100)}%` : ''}</span>
            )}
            {t.status === 'done' && <Badge color="green">Done</Badge>}
            {t.status === 'error' && <Badge color="red">Not made</Badge>}
            {t.durationSec ? <span className="tabular-nums">{formatDuration(t.durationSec)}</span> : null}
            {t.createdAt && <span>{relTime(t.createdAt, skewMs)}</span>}
          </div>
        </div>
      </div>

      {t.lyrics && t.lyrics.trim() && t.lyrics.trim().toLowerCase() !== '[inst]' && (
        <p className="text-[11px] text-slate-500 line-clamp-2 whitespace-pre-line -mt-1">{t.lyrics}</p>
      )}

      {t.status === 'error' && (
        <div className="rounded-xl border border-accent-red/30 bg-ink-900 px-3 py-2 leading-relaxed break-words">
          <p className="text-[11px] text-slate-200" title={t.error || undefined}>{friendlyError(t.error)}</p>
          {t.error && (
            <details className="mt-1">
              <summary className="text-[10px] text-slate-400 hover:text-white cursor-pointer select-none list-none marker:content-['']">
                Show details
              </summary>
              <p className="mt-1 text-[10px] text-slate-400 font-mono break-words whitespace-pre-wrap">{t.error}</p>
            </details>
          )}
        </div>
      )}

      {t.status === 'done' && audioUrl && (
        <div className="flex flex-wrap gap-2">
          <button onClick={onPlay} className="btn-secondary flex-1 justify-center min-w-[120px]">
            <Icon.Play size={14} /> Play in Aerie
          </button>
          <a href={audioUrl} download={fileNameFor(t)} className="btn-secondary justify-center px-3" aria-label="Download">
            <Icon.Download size={15} />
          </a>
          <button onClick={onDelete} className="btn-danger justify-center px-3" aria-label="Delete">
            <Icon.Trash size={15} />
          </button>
        </div>
      )}

      {t.status !== 'done' && (
        <div className="flex justify-end gap-2">
          {t.status === 'error' && (
            <button onClick={onRetry} disabled={busy} className="btn-secondary flex-1 justify-center">
              <Icon.Refresh size={14} /> Try again
            </button>
          )}
          <button onClick={onDelete} className="btn-ghost text-slate-400 hover:text-accent-red px-3" aria-label="Delete">
            <Icon.Trash size={15} />
          </button>
        </div>
      )}
    </div>
  );
}
