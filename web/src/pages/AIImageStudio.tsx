import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../lib/api';
import { NavIcon } from '../lib/navIcons';
import { Icon } from '../lib/icons';
import { cx, formatRelative, copyText } from '../lib/utils';
import { toast, useAuth } from '../lib/store';
import { Spinner, PageLoader, EmptyState, PageHeader, Modal, ConfirmModal, Badge, railStyle } from '../components/ui';
import type { GeneratedImage, ImageJob } from '../lib/model';
import {
  aiPromptHistoryKey,
  loadAiPromptHistory,
  saveAiPromptHistory,
  switchScopedSnapshot,
} from '../lib/request-local-state';

// ---- size presets ----
type Preset = { id: string; label: string; ratio: number; w: number; h: number };
const PRESETS: Preset[] = [
  { id: 'sq512', label: '512', ratio: 1, w: 512, h: 512 },
  { id: 'sq768', label: '768', ratio: 1, w: 768, h: 768 },
  { id: 'sq1024', label: '1024', ratio: 1, w: 1024, h: 1024 },
  { id: 'portrait', label: 'Portrait', ratio: 0.7, w: 768, h: 1152 },
  { id: 'landscape', label: 'Landscape', ratio: 1.5, w: 1152, h: 768 },
];

function AspectGlyph({ r }: { r: number }) {
  const base = 14;
  const w = r >= 1 ? base : base * r;
  const h = r >= 1 ? base / r : base;
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
      <rect x={(16 - w) / 2} y={(16 - h) / 2} width={w} height={h} rx="2.5" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

const IDEAS = [
  'A serene bioluminescent forest at dusk, volumetric god rays, ultra-detailed, cinematic lighting',
  'Retro-futuristic city skyline at golden hour, flying cars, synthwave palette, 35mm film grain',
  'A cozy rain-soaked Tokyo alley at night, neon reflections on wet pavement, moody cinematic',
  'Majestic snow leopard on a misty mountain ridge, national geographic photo, sharp focus, bokeh',
  'Surreal floating islands with waterfalls into the clouds, epic fantasy concept art, dramatic sky',
  'Portrait of an astronaut made of stained glass, intricate, glowing, studio lighting, 8k',
  'Minimalist Scandinavian living room, warm morning light, soft shadows, architectural photography',
  'An enchanted library with towering shelves and floating candles, warm golden glow, painterly',
  'Macro shot of a dewy spiderweb at sunrise, iridescent droplets, extreme detail, shallow depth of field',
  'Cyberpunk samurai in the rain, glowing katana, holographic signage, cinematic wide shot',
  'A whimsical hot air balloon festival over rolling lavender fields, dreamy pastel colors',
  'Ancient overgrown temple reclaimed by jungle, shafts of sunlight, atmospheric, hyperreal',
];

// A picture that is not ready yet: asked for here (`local`), or found on the server after coming back to the page.
type Pending = { key: string; prompt: string; count: number; status: 'waiting' | 'drawing' | 'lost'; since: number; waitingFor: ImageJob['waitingFor'] };
const PAGE = 200;

const GENERATE_ERRORS: Record<string, string> = {
  image_engine_offline: 'The picture maker is not running right now. Try again later.',
  image_timeout: 'The picture took too long.',
  storage_quota_exceeded: 'Your storage is full. Delete some files or pictures first.',
  storage_device_full: 'The server is out of space, so the picture could not be saved.',
  ai_disabled: 'AI is turned off for your account.',
};
// The studio that is on screen. A request started before leaving still answers, into a page that is gone.
let onScreen: object | null = null;
const errorCode = (e: any) => String(e?.message || '').split(' ')[0];
function generateError(e: any, left: boolean) {
  return `${GENERATE_ERRORS[errorCode(e)] || 'Something went wrong while making the picture.'} ${left ? 'Your text is under Recent prompts.' : 'Your text is still here.'}`;
}
/** No answer from Aerie itself (phone lost its connection, a proxy gave up): the picture may still be on its way. */
const noAnswer = (e: any) => !e?.status || (e.status >= 502 && !e.requestId && !GENERATE_ERRORS[errorCode(e)]);

/** Newest first, without doubles; pictures loaded with "Show older" stay. */
function mergeGallery(fresh: GeneratedImage[], shown: GeneratedImage[] | null) {
  const ids = new Set(fresh.map(g => g.id));
  return [...fresh, ...(shown || []).filter(g => !ids.has(g.id))];
}

function pendingText(p: Pending, now: number) {
  if (p.status === 'lost') return 'No connection. Looking for it…';
  if (p.status === 'waiting') return p.waitingFor ? `Waiting: ${p.waitingFor === 'music' ? 'a song' : 'another picture'} goes first` : 'Starting…';
  const s = Math.max(0, Math.round((now - p.since) / 1000));
  return `Drawing… ${s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`}`;
}

// User-friendly labels for the internal ComfyUI workflow names.
const WORKFLOW_LABEL: Record<string, string> = { txt2img: 'Generated', assistant: 'Generated', img2img: 'Edited', inpaint: 'Retouched' };
const workflowLabel = (w?: string) => (w ? WORKFLOW_LABEL[w.split(':')[0]] || 'Generated' : '');

function Slider({ label, value, min, max, step = 1, onChange, hint }: {
  label: string; value: number; min: number; max: number; step?: number; onChange: (v: number) => void; hint?: string;
}) {
  const pct = ((value - min) / (max - min)) * 100;
  return (
    <div>
      <div className="flex items-center justify-between mb-2">
        <span className="text-xs font-medium text-slate-300">{label}</span>
        <span className="text-xs font-semibold text-white tabular-nums">{value}{hint}</span>
      </div>
      <input
        type="range" aria-label={label} min={min} max={max} step={step} value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="cb-range aerie-player-hit w-full"
        style={railStyle(pct)}
      />
    </div>
  );
}

export default function AIImageStudio() {
  const nav = useNavigate();
  const accountId = useAuth(state => state.user?.id ?? null);
  const historyScopeKey = accountId ? aiPromptHistoryKey(accountId) : null;
  const [available, setAvailable] = useState<boolean | null>(null);
  const [gallery, setGallery] = useState<GeneratedImage[] | null>(null);
  const [historySnapshot, setHistorySnapshot] = useState(() => ({
    scopeKey: historyScopeKey,
    value: loadAiPromptHistory(accountId),
  }));
  const visibleHistorySnapshot = switchScopedSnapshot(
    historySnapshot,
    historyScopeKey,
    () => loadAiPromptHistory(accountId),
  );
  if (visibleHistorySnapshot !== historySnapshot) setHistorySnapshot(visibleHistorySnapshot);
  const history = visibleHistorySnapshot.value;

  const [prompt, setPrompt] = useState('');
  const [presetId, setPresetId] = useState('sq1024');
  const [steps, setSteps] = useState(8); // Krea2 turbo: 8 steps is the sweet spot
  const [batch, setBatch] = useState(1);

  const [local, setLocal] = useState<{ key: string; prompt: string; count: number; lost?: boolean }[]>([]);
  const [jobs, setJobs] = useState<(ImageJob & { since: number })[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const [galleryError, setGalleryError] = useState(false);
  const [older, setOlder] = useState<'none' | 'more' | 'loading'>('none');
  const watched = useRef(new Set<string>()); // server jobs seen unfinished, whose ending still has to be shown
  const answered = useRef(new Set<string>()); // keys whose own request already told how it ended
  const self = useRef({}).current;
  useEffect(() => {
    onScreen = self;
    return () => { if (onScreen === self) onScreen = null; };
  }, [self]);
  const localRef = useRef(local);
  localRef.current = local;
  const [lightbox, setLightbox] = useState<GeneratedImage | null>(null);
  const [confirmDel, setConfirmDel] = useState<GeneratedImage | null>(null);

  const preset = useMemo(() => PRESETS.find(p => p.id === presetId) || PRESETS[2], [presetId]);

  // Prefill the prompt when opened from the ⌘K command palette (/ai-images?prompt=…).
  useEffect(() => {
    const p = new URLSearchParams(window.location.search).get('prompt');
    if (p) { setPrompt(p); window.history.replaceState({}, '', '/ai-images'); }
  }, []);

  useEffect(() => {
    api.images.status().then(s => setAvailable(!!s.available)).catch(() => setAvailable(false));
    void loadGallery();
    void checkJobs();
  }, []);

  const unfinished = jobs.filter(j => j.status === 'waiting' || j.status === 'drawing');
  const pending: Pending[] = [
    ...local.map(p => {
      const job = unfinished.find(j => j.key === p.key);
      return { key: p.key, prompt: p.prompt, count: p.count, since: job?.since ?? now, waitingFor: job?.waitingFor ?? null,
        status: p.lost ? 'lost' as const : job?.status === 'drawing' ? 'drawing' as const : 'waiting' as const };
    }),
    ...unfinished.filter(j => !local.some(p => p.key === j.key))
      .map(j => ({ key: j.id, prompt: j.prompt, count: j.count, since: j.since, waitingFor: j.waitingFor, status: j.status as 'waiting' | 'drawing' })),
  ];
  const working = pending.length > 0;
  const busy = local.length > 0 || unfinished.some(j => j.key);

  useEffect(() => {
    if (!working) return;
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    let timer = 0; let stopped = false;
    const poll = async () => { await checkJobs(); if (!stopped) timer = window.setTimeout(poll, 3000); };
    timer = window.setTimeout(poll, 1000);
    return () => { stopped = true; window.clearInterval(tick); window.clearTimeout(timer); };
  }, [working]);

  // The engine comes back by itself: notice it without a tap.
  useEffect(() => {
    if (available !== false) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) api.images.status().then(s => { if (s.available) setAvailable(true); }).catch(() => {});
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [available]);

  async function loadGallery() {
    setGalleryError(false);
    try {
      const fresh = await api.images.gallery();
      setGallery(prev => mergeGallery(fresh, prev));
      setOlder(prev => prev === 'none' && fresh.length >= PAGE ? 'more' : prev);
    } catch { setGalleryError(true); }
  }

  async function showOlder() {
    setOlder('loading');
    try {
      const next = await api.images.gallery(gallery?.length ?? 0);
      setGallery(prev => mergeGallery(prev || [], next));
      setOlder(next.length >= PAGE ? 'more' : 'none');
    } catch { setOlder('more'); toast('Could not load older pictures', 'error', 'Check your connection and try again.'); }
  }

  async function checkJobs() {
    let list: ImageJob[];
    // Only these: a request that gets lost while this answer is on its way may be missing from it.
    const lost = localRef.current.filter(p => p.lost);
    try { list = (await api.images.active()).filter(j => !j.key || !answered.current.has(j.key)); } catch { return; }
    const at = Date.now();
    setJobs(list.map(j => ({ ...j, since: at - j.seconds * 1000 })));
    const settle = (job: ImageJob | undefined) => {
      if (job?.status === 'done') { void loadGallery(); toast('Your picture is ready', 'success', job.prompt); }
      else toast('No picture this time', 'error', job?.error || 'Your request did not reach the server. Your text is still here.');
    };
    for (const p of lost) {
      const job = list.find(j => j.key === p.key);
      if (job && (job.status === 'waiting' || job.status === 'drawing')) watched.current.add(job.id);
      else if (!watched.current.has(job?.id || '')) settle(job);
      setLocal(prev => prev.filter(q => q.key !== p.key));
    }
    for (const j of list) {
      if (localRef.current.some(p => p.key === j.key && !lost.includes(p))) continue;
      if (j.status === 'waiting' || j.status === 'drawing') watched.current.add(j.id);
      else if (watched.current.delete(j.id)) settle(j);
    }
  }

  async function reloadStatus() {
    try {
      const s = await api.images.status();
      setAvailable(!!s.available);
      toast(s.available ? 'The picture maker is ready' : 'Still not running', s.available ? 'success' : 'warning');
    } catch { setAvailable(false); toast('Still not running', 'warning'); }
  }

  function pushHistory(p: string) {
    const next = [p, ...history.filter(h => h !== p)].slice(0, 12);
    setHistorySnapshot({ scopeKey: historyScopeKey, value: next });
    saveAiPromptHistory(accountId, next);
  }

  function clearHistory() {
    setHistorySnapshot({ scopeKey: historyScopeKey, value: [] });
    saveAiPromptHistory(accountId, []);
  }

  function surprise() {
    const pool = IDEAS.filter(i => i !== prompt);
    setPrompt(pool[Math.floor(Math.random() * pool.length)] || IDEAS[0]);
  }

  async function copyPrompt(p: string) {
    // navigator.clipboard is undefined on this plain-HTTP origin — copyText falls back safely.
    const ok = await copyText(p);
    toast(ok ? 'Prompt copied' : 'Copy failed', ok ? 'success' : 'error');
  }

  function remix(img: GeneratedImage) {
    setPrompt(img.prompt);
    const pr = PRESETS.find(p => p.w === img.width && p.h === img.height);
    if (pr) setPresetId(pr.id);
    setLightbox(null);
    window.scrollTo({ top: 0, behavior: 'smooth' });
    toast('Text is ready to change', 'success', 'Change it if you like, then press Generate.');
  }

  async function generate() {
    const text = prompt.trim();
    if (!text) { toast('Enter a prompt first', 'warning'); return; }
    if (busy) return;
    const key = `img-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    setLocal(prev => [{ key, prompt: text, count: batch }, ...prev]);
    let lost = false;
    pushHistory(text);
    try {
      const res = await api.images.generate({
        prompt: text,
        width: preset.w, height: preset.h, steps, batch, key,
      });
      if (onScreen && onScreen !== self) return; // left and came back: the new page follows it
      const imgs = res?.images || [];
      if (!imgs.length) {
        toast('No picture came back', 'warning', 'Your text is still here. Press Generate to try again.');
        return;
      }
      // The generate response often omits createdAt until the gallery is re-fetched,
      // which left the lightbox showing "—" for the timestamp until reload. Stamp a
      // real time now so a freshly generated image reads correctly straight away.
      const now = new Date().toISOString();
      const stamped = imgs.map(im => ({ ...im, createdAt: im.createdAt || now }));
      setGallery(prev => mergeGallery(stamped, prev));
      if (!gallery) void loadGallery(); // it had not loaded: do not let this one look like the only picture
      setAvailable(true);
      toast(imgs.length > 1 ? `${imgs.length} pictures ready` : 'Your picture is ready', 'success', text);
    } catch (e: any) {
      lost = noAnswer(e);
      if (lost) {
        if (!onScreen && e?.name !== 'AbortError') toast('Connection lost', 'warning', 'If the picture still gets made, you get a message.');
        return;
      }
      if (onScreen && onScreen !== self) return;
      if (errorCode(e) === 'image_engine_offline') setAvailable(false);
      toast('No picture this time', 'error', generateError(e, onScreen !== self));
    } finally {
      // Without an answer the card stays until checkJobs() knows how it ended.
      if (!lost) { answered.current.add(key); setJobs(prev => prev.filter(j => j.key !== key)); }
      setLocal(prev => lost ? prev.map(p => p.key === key ? { ...p, lost: true } : p) : prev.filter(p => p.key !== key));
    }
  }

  async function doSaveToFiles(img: GeneratedImage) {
    try { const r = await api.images.saveToFiles(img.id); toast('Saved to Files', 'success', r?.path); }
    catch (e: any) {
      if (e?.message === 'already_exists') toast('Already in Files', 'info', 'This image was saved to your AI Images folder before.');
      else toast('Could not save', 'error', GENERATE_ERRORS[errorCode(e)] || 'Try again in a moment.');
    }
  }

  async function doDelete(img: GeneratedImage) {
    try {
      await api.images.remove(img.id);
      setGallery(prev => (prev || []).filter(g => g.id !== img.id));
      if (lightbox?.id === img.id) setLightbox(null);
      toast('Image deleted', 'success');
    } catch { toast('Could not delete the picture', 'error', 'Try again in a moment.'); }
    setConfirmDel(null);
  }

  const galleryCount = gallery?.length ?? 0;
  const hasContent = pending.length > 0 || galleryCount > 0;

  const lbIndex = lightbox ? (gallery || []).findIndex(g => g.id === lightbox.id) : -1;
  function stepLightbox(dir: number) {
    if (!gallery || lbIndex < 0) return;
    const n = lbIndex + dir;
    if (n >= 0 && n < gallery.length) setLightbox(gallery[n]);
  }

  useEffect(() => {
    if (!lightbox) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') stepLightbox(-1);
      else if (e.key === 'ArrowRight') stepLightbox(1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightbox, gallery]);

  return (
    <div className="animate-fade-in">
      <PageHeader
        title="AI Image Studio"
        subtitle="Describe a picture and Aerie draws it for you."
        icon={<NavIcon.Image size={26} />}
        actions={
          <div className="flex items-center gap-2">
            {available === false && (
              <button onClick={reloadStatus} className="btn-secondary">
                <Icon.Refresh size={15} /> Check again
              </button>
            )}
            <span className={cx('chip', !available && 'text-slate-400')}>
              <span className={cx('w-1.5 h-1.5 rounded-full mr-0.5', available ? 'bg-accent-green' : available === false ? 'bg-accent-red' : 'bg-slate-500')} />
              {available == null ? 'Checking…' : available ? 'Ready' : 'Not running'}
            </span>
          </div>
        }
      />

      {available === false && (
        <div className="mb-6 rounded-2xl border border-accent-amber/30 bg-ink-850 px-4 py-3 flex items-start gap-3 animate-scale-in">
          <div className="w-9 h-9 rounded-xl bg-accent-amber/15 grid place-items-center text-accent-amber shrink-0"><Icon.Warning size={18} /></div>
          <div className="min-w-0">
            <p className="text-sm font-semibold text-white">The picture maker is not running</p>
            <p className="text-xs text-slate-300 mt-0.5">You can already write your text. This page checks by itself and shows when it is ready.</p>
          </div>
        </div>
      )}

      {/* ---- Composer ---- */}
      <div className="card p-0 overflow-hidden mb-8 relative">
        <div className="relative p-5 sm:p-6 grid lg:grid-cols-[1fr_320px] gap-6">
          {/* prompt column */}
          <div className="flex flex-col gap-3 min-w-0">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="image-prompt" className="section-title flex items-center gap-2"><Icon.Edit size={13} /> Prompt</label>
              <button onClick={surprise} type="button"
                className="chip transition-colors shrink-0">
                <Icon.Shuffle size={13} /> Surprise me
              </button>
            </div>
            <textarea
              id="image-prompt" maxLength={4000}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') generate(); }}
              placeholder="A serene bioluminescent forest at dusk, volumetric light, ultra-detailed, cinematic…"
              rows={5}
              className="input resize-none text-[15px] leading-relaxed min-h-[120px]"
            />
            {/* No negative prompt: the Krea2 graph samples at cfg 1, where negative
                conditioning has no effect, so the field would be a placebo. */}

            {history.length > 0 && (
              <div className="mt-1">
                <div className="flex items-center justify-between mb-2">
                  <p className="section-title flex items-center gap-2"><Icon.Clock size={13} /> Recent prompts</p>
                  <button onClick={clearHistory} type="button" className="text-[11px] text-slate-500 hover:text-slate-300 transition-colors">Clear</button>
                </div>
                <div className="flex flex-wrap gap-2">
                  {history.map((h, i) => (
                    <button key={i} onClick={() => setPrompt(h)} title={h}
                      className="chip max-w-[240px] truncate transition-colors">
                      {h}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* settings column */}
          <div className="flex flex-col gap-5">
            <div>
              <p className="section-title mb-2">Size</p>
              <div className="grid grid-cols-3 gap-2">
                {PRESETS.map(p => (
                  <button key={p.id} type="button" aria-pressed={presetId === p.id} onClick={() => setPresetId(p.id)}
                    className={cx('flex flex-col items-center gap-1.5 rounded-xl border px-2 py-2.5 transition-all',
                      presetId === p.id ? 'border-white bg-white text-ink-950' : 'border-edge text-slate-300 hover:bg-ink-700 hover:text-white')}>
                    <AspectGlyph r={p.ratio} />
                    <span className="text-[11px] font-medium leading-none">{p.label}</span>
                  </button>
                ))}
              </div>
              <p className="text-[11px] text-slate-500 mt-1.5 text-right tabular-nums">{preset.w} × {preset.h}px</p>
            </div>

            <Slider label="Steps" value={steps} min={4} max={30} onChange={setSteps} />
            <p className="text-[11px] text-slate-500 -mt-1">8 is best. More steps take longer and change little.</p>

            <div>
              <p className="section-title mb-2">Number of pictures</p>
              <div className="grid grid-cols-4 gap-2">
                {[1, 2, 3, 4].map(n => (
                  <button key={n} type="button" aria-pressed={batch === n} onClick={() => setBatch(n)}
                    className={cx('h-11 md:h-9 rounded-xl border text-sm font-semibold transition-all',
                      batch === n ? 'border-white bg-white text-ink-950' : 'border-edge text-slate-300 hover:bg-ink-700 hover:text-white')}>
                    {n}
                  </button>
                ))}
              </div>
            </div>

            <button onClick={generate} disabled={busy || !prompt.trim()}
              className="btn-primary w-full justify-center h-11 text-[15px] mt-1">
              {busy ? <><Spinner size={16} /> {pending[0] ? pendingText(pending[0], now) : 'Starting…'}</> : <><Icon.Sparkles size={17} /> Generate{batch > 1 ? ` × ${batch}` : ''}</>}
            </button>
            {busy
              ? <p role="status" className="text-xs text-slate-300 text-center -mt-2 [text-wrap:balance]">You can leave this page. You get a message when it is ready.</p>
              : <p className="hidden md:block text-[11px] text-slate-500 text-center -mt-2">⌘ / Ctrl + Enter to generate</p>}
          </div>
        </div>
      </div>

      {/* ---- Gallery ---- */}
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-lg font-semibold text-white tracking-tight flex items-center gap-2">
          <Icon.Image size={18} className="text-brand-500" /> Gallery
          {galleryCount > 0 && <Badge color="slate">{galleryCount}{older !== 'none' && '+'}</Badge>}
        </h2>
      </div>

      {gallery === null && !working ? (
        galleryError ? (
          <EmptyState
            icon={<Icon.Warning size={28} />}
            title="Could not load your pictures"
            subtitle="They are still there. Check your connection and try again."
            action={<button onClick={() => void loadGallery()} className="btn-secondary"><Icon.Refresh size={15} /> Try again</button>}
          />
        ) : <PageLoader />
      ) : !hasContent ? (
        <EmptyState
          icon={<Icon.Sparkles size={28} />}
          title="No pictures yet"
          subtitle="Describe a picture above and press Generate. It will appear here."
        />
      ) : (
        <div className="columns-2 sm:columns-3 lg:columns-4 gap-4 [column-fill:_balance]">
          {pending.flatMap(p => Array.from({ length: p.count }).map((_, i) => (
            <PendingCard key={`${p.key}-${i}`} prompt={p.prompt} text={pendingText(p, now)} />
          )))}
          {(gallery || []).map(img => (
            <GalleryCard key={img.id} img={img} onOpen={() => setLightbox(img)} />
          ))}
        </div>
      )}
      {older !== 'none' && (
        <div className="flex justify-center mt-2">
          <button onClick={showOlder} disabled={older === 'loading'} className="btn-secondary">
            {older === 'loading' ? <Spinner size={15} /> : <Icon.Clock size={15} />} Show older pictures
          </button>
        </div>
      )}

      {/* ---- Lightbox ---- */}
      <Modal open={!!lightbox} onClose={() => setLightbox(null)} title="Generated image" size="xl">
        {lightbox && (
          <div className="grid md:grid-cols-[1fr_260px] gap-5">
            <div className="relative rounded-xl overflow-hidden bg-ink-950 grid place-items-center min-h-[240px]">
              {/* The small version stands in while the full picture loads. */}
              <img key={lightbox.id} src={lightbox.url} alt={lightbox.prompt} className="max-h-[70vh] w-full object-contain bg-contain bg-center bg-no-repeat"
                style={{ backgroundImage: lightbox.thumbUrl ? `url("${lightbox.thumbUrl}")` : undefined,
                  aspectRatio: lightbox.width && lightbox.height ? `${lightbox.width}/${lightbox.height}` : undefined }} />
              {lbIndex > 0 && (
                <button onClick={() => stepLightbox(-1)} aria-label="Previous"
                  className="absolute left-2 top-1/2 -translate-y-1/2 w-10 h-10 rounded-full bg-ink-950/75 grid place-items-center text-white hover:bg-ink-950 transition-colors">
                  <Icon.ChevronLeft size={20} />
                </button>
              )}
              {gallery && lbIndex >= 0 && lbIndex < gallery.length - 1 && (
                <button onClick={() => stepLightbox(1)} aria-label="Next"
                  className="absolute right-2 top-1/2 -translate-y-1/2 w-10 h-10 rounded-full bg-ink-950/75 grid place-items-center text-white hover:bg-ink-950 transition-colors">
                  <Icon.ChevronRight size={20} />
                </button>
              )}
              {gallery && lbIndex >= 0 && gallery.length > 1 && (
                <span className="absolute bottom-2 left-1/2 -translate-x-1/2 text-[11px] font-medium text-white bg-ink-950/75 rounded px-2.5 py-1 tabular-nums">
                  {lbIndex + 1} / {gallery.length}
                </span>
              )}
            </div>
            {/* Actions live at the TOP of this column: the global toaster is fixed bottom-right
                (z-[200], above the Modal's z-[100]), so keeping the buttons out of the
                bottom-right corner stops success toasts from overlapping/blocking them. */}
            <div className="flex flex-col gap-3 min-w-0">
              <div className="flex flex-col gap-2">
                <button onClick={() => remix(lightbox)} className="btn-primary justify-center">
                  <Icon.Shuffle size={15} /> Remix this prompt
                </button>
                <a href={lightbox.url} download={`aerie-${lightbox.id}.png`} className="btn-secondary justify-center">
                  <Icon.Download size={15} /> Download
                </a>
                <button onClick={() => doSaveToFiles(lightbox)} className="btn-secondary justify-center">
                  <Icon.Cloud size={15} /> Save to Files
                </button>
                <button onClick={() => nav(`/image-editor?src=${encodeURIComponent(lightbox.url)}`)} className="btn-secondary justify-center">
                  <Icon.Crop size={15} /> Edit in Image Editor
                </button>
                <button onClick={() => setConfirmDel(lightbox)} className="btn-danger justify-center">
                  <Icon.Trash size={15} /> Delete
                </button>
              </div>
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <p className="section-title">Prompt</p>
                  <button onClick={() => copyPrompt(lightbox.prompt)} className="text-[11px] text-slate-400 hover:text-white transition-colors flex items-center gap-1">
                    <Icon.Copy size={12} /> Copy
                  </button>
                </div>
                <p className="text-sm text-slate-200 leading-relaxed max-h-40 overflow-y-auto pr-1">{lightbox.prompt}</p>
              </div>
              <div className="flex flex-wrap gap-2 text-[11px]">
                <span className="chip">{lightbox.width} × {lightbox.height}</span>
                {lightbox.workflow && <span className="chip">{workflowLabel(lightbox.workflow)}</span>}
                <span className="chip">{formatRelative(lightbox.createdAt)}</span>
              </div>
            </div>
          </div>
        )}
      </Modal>

      <ConfirmModal
        open={!!confirmDel}
        onClose={() => setConfirmDel(null)}
        onConfirm={() => confirmDel && doDelete(confirmDel)}
        title="Delete image?"
        message="This generated image will be permanently removed. This cannot be undone."
        confirmLabel="Delete"
        danger
      />
    </div>
  );
}

function PendingCard({ prompt, text }: { prompt: string; text: string }) {
  return (
    <div className="break-inside-avoid mb-4 rounded-2xl overflow-hidden border border-white/[0.08] bg-ink-850 relative animate-fade-in">
      <div className="aspect-square grid place-items-center skeleton !rounded-none">
        <div className="flex flex-col items-center gap-2 text-slate-400">
          <Spinner size={22} />
          <span className="text-xs font-medium text-center px-3 tabular-nums">{text}</span>
        </div>
      </div>
      <div className="p-3">
        <p className="text-[11px] text-slate-500 line-clamp-2">{prompt}</p>
      </div>
    </div>
  );
}

function GalleryCard({ img, onOpen }: { img: GeneratedImage; onOpen: () => void }) {
  const [loaded, setLoaded] = useState(false);
  const [broken, setBroken] = useState(false);
  return (
    <div role="button" tabIndex={0} aria-label={`Open picture: ${img.prompt.slice(0, 120)}`}
      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(); } }}
      className="break-inside-avoid mb-4 group relative rounded-2xl overflow-hidden bg-ink-850 border border-white/[0.06] cursor-pointer card-hover animate-fade-in"
      onClick={onOpen}>
      {!loaded && <div className="absolute inset-0 skeleton" />}
      <img
        src={img.thumbUrl || img.url}
        alt={img.prompt}
        loading="lazy"
        onLoad={() => setLoaded(true)}
        onError={() => { setLoaded(true); setBroken(true); }}
        className={cx('w-full block transition-opacity duration-300', loaded ? 'opacity-100' : 'opacity-0')}
        style={{ aspectRatio: img.width && img.height ? `${img.width}/${img.height}` : undefined }}
      />
      {broken && <div className="absolute inset-0 grid place-items-center bg-ink-850 text-xs text-slate-400 text-center px-3">This picture could not be loaded</div>}
      <div className="absolute inset-0 opacity-0 group-hover:opacity-100 transition-opacity flex items-end">
        <p className="w-full bg-ink-950/85 px-3 py-2 text-[11px] text-white leading-snug"><span className="line-clamp-2">{img.prompt}</span></p>
      </div>
      <div className="absolute top-2 right-2 opacity-0 group-hover:opacity-100 transition-opacity">
        <div className="icon-btn bg-ink-950/75 text-white"><Icon.Eye size={15} /></div>
      </div>
    </div>
  );
}
