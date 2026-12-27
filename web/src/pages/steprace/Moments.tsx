// Moments: 24 h family photo stories — bubbles row, full-screen viewer, capture.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { GameIcon, IconText } from './GameIcon';
import { cx } from '../../lib/utils';
import { Icon } from '../../lib/icons';
import { friendlyError, gameApi, isMissing, REACTIONS, stepsImageSrc, type Moment, type MomentUser, type StickerKind } from '../../lib/steprace-api';
import { firstUnseenIndex, orderStories, timeAgo, toggleReaction } from '../../lib/steprace-game';
import { prepareImage, type PreparedImage } from '../../lib/steprace-image';
import { formatSteps } from '../../lib/steprace';
import { haptic, useFx } from '../../lib/steprace-fx';
import { Empty, firstName, FullScreen, GameAvatar, LoadError, NeedsUpdate, PhotoButton, Sheet, Skeleton, useGame } from './ui';

const STORY_MS = 5500;
export function stickerText(kind: StickerKind, value: number): string {
  return kind === 'steps' ? `👟 ${formatSteps(value)} steps` : kind === 'streak' ? `🔥 ${value} day streak` : `⭐ Level ${value}`;
}
const StickerPill = ({ kind, value }: { kind: StickerKind; value: number }) => (
  <span className="inline-block px-3.5 py-2 rounded-2xl bg-white text-ink-950 text-sm font-black shadow-float -rotate-3 tabular-nums"><IconText text={stickerText(kind, value)} /></span>
);

// ---- viewer ----
function StoryViewer({ stories, start, onClose, onSeen, onReact, onDelete }: {
  stories: MomentUser[]; start: number; onClose: () => void; onSeen: (moment: Moment) => void; onReact: (moment: Moment, emoji: string) => void; onDelete: (moment: Moment) => Promise<void>;
}) {
  const [at, setAt] = useState(() => ({ user: start, moment: firstUnseenIndex(stories[start]) }));
  const [progress, setProgress] = useState(0);
  const [held, setHeld] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [viewers, setViewers] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [drag, setDrag] = useState(0);
  const story = stories[Math.min(at.user, stories.length - 1)];
  const moment = story?.moments[Math.min(at.moment, (story?.moments.length || 1) - 1)];
  const paused = held || viewers || deleting || (!loaded && !failed);
  const elapsed = useRef(0);
  const pointer = useRef<{ x: number; y: number; at: number } | null>(null);

  const go = useCallback((delta: 1 | -1) => {
    setAt(current => {
      const list = stories[current.user]?.moments || [];
      if (delta === 1) {
        if (current.moment < list.length - 1) return { user: current.user, moment: current.moment + 1 };
        if (current.user < stories.length - 1) return { user: current.user + 1, moment: firstUnseenIndex(stories[current.user + 1]) };
        window.setTimeout(onClose, 0); // ran off the end: close like every stories UI
        return current;
      }
      if (current.moment > 0) return { user: current.user, moment: current.moment - 1 };
      if (current.user > 0) return { user: current.user - 1, moment: Math.max(0, stories[current.user - 1].moments.length - 1) };
      return current;
    });
  }, [stories, onClose]);

  useEffect(() => { if (!story || !moment) onClose(); }, [story, moment, onClose]); // the last moment was deleted
  useEffect(() => { elapsed.current = 0; setProgress(0); setLoaded(false); setFailed(false); }, [moment?.id]);
  useEffect(() => { if (moment && !moment.seen && !moment.mine) onSeen(moment); }, [moment?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (paused || !moment || typeof requestAnimationFrame !== 'function') return;
    let frame = 0, last = performance.now();
    const tick = (now: number) => {
      elapsed.current += Math.min(100, now - last); last = now; // a hidden tab must not skip a whole story
      if (elapsed.current >= STORY_MS) { go(1); return; }
      setProgress(elapsed.current / STORY_MS);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [paused, moment?.id, go]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!story || !moment) return null;
  const src = stepsImageSrc(moment.imageUrl) || '';
  return (
    <FullScreen label={`${story.user.displayName}’s moments`} onClose={onClose}
      onKey={event => { if ((event.target as HTMLElement).closest('button,input')) return; if (event.key === 'ArrowRight') go(1); else if (event.key === 'ArrowLeft') go(-1); else if (event.key === ' ') { event.preventDefault(); setHeld(current => !current); } }}>
      <div className="relative h-full w-full max-w-lg mx-auto select-none touch-none overflow-hidden" style={{ transform: drag ? `translateY(${drag}px) scale(${1 - Math.min(0.15, drag / 1500)})` : undefined, transition: drag ? undefined : 'transform .2s', opacity: 1 - Math.min(0.5, drag / 500) }}
        onPointerDown={event => { if ((event.target as HTMLElement).closest('[data-sr-ui]')) return; pointer.current = { x: event.clientX, y: event.clientY, at: Date.now() }; setHeld(true); }}
        onPointerMove={event => { const from = pointer.current; if (from) setDrag(Math.max(0, event.clientY - from.y)); }}
        onPointerCancel={() => { pointer.current = null; setHeld(false); setDrag(0); }}
        onPointerUp={event => {
          const from = pointer.current; pointer.current = null; setHeld(false); setDrag(0);
          if (!from) return;
          const dy = event.clientY - from.y, dx = event.clientX - from.x;
          if (dy > 90 && dy > Math.abs(dx)) { onClose(); return; }
          if (Date.now() - from.at > 280 || Math.abs(dx) > 24 || Math.abs(dy) > 24) return; // a hold (pause) or a drag, not a tap
          const box = event.currentTarget.getBoundingClientRect();
          go(event.clientX - box.left < box.width * 0.32 ? -1 : 1);
        }}>
        {failed ? <div className="absolute inset-0 grid place-items-center text-center px-8"><p className="text-sm text-slate-300">This moment has expired or couldn’t load.</p></div>
          : <img key={moment.id} src={src} alt={moment.caption || `Moment by ${story.user.displayName}`} draggable={false} onLoad={() => setLoaded(true)} onError={() => setFailed(true)} className={cx('absolute inset-0 w-full h-full object-contain transition-opacity duration-200', loaded ? 'opacity-100' : 'opacity-0')} />}
        {!loaded && !failed && <div className="absolute inset-0 grid place-items-center"><span className="w-8 h-8 rounded-full border-2 border-white/30 border-t-white sr-spin" aria-label="Loading" /></div>}
        <div className="absolute inset-x-0 top-0 h-28 bg-gradient-to-b from-black/70 to-transparent pointer-events-none" />
        <div className="absolute inset-x-0 bottom-0 h-44 bg-gradient-to-t from-black/80 to-transparent pointer-events-none" />

        <div className="absolute inset-x-0 top-0 px-3" style={{ paddingTop: 'calc(var(--aerie-safe-top, 0px) + 0.5rem)' }}>
          <div className="flex gap-1" role="progressbar" aria-label={`Moment ${at.moment + 1} of ${story.moments.length}`} aria-valuemin={1} aria-valuemax={story.moments.length} aria-valuenow={at.moment + 1}>
            {story.moments.map((item, index) => (
              <span key={item.id} className="flex-1 h-[3px] rounded-full bg-white/30 overflow-hidden"><span className="block h-full bg-white rounded-full" style={{ width: `${index < at.moment ? 100 : index === at.moment ? progress * 100 : 0}%` }} /></span>
            ))}
          </div>
          <div className="mt-2.5 flex items-center gap-2.5" data-sr-ui>
            <GameAvatar user={story.user} className="w-9 h-9" />
            <div className="min-w-0 flex-1"><div className="text-sm font-bold truncate drop-shadow">{moment.mine ? 'Your moment' : story.user.displayName}</div><div className="text-[11px] text-white/70">{timeAgo(moment.createdAt)}{held && !viewers ? ' · paused' : ''}</div></div>
            <button type="button" aria-label="Close" onClick={onClose} className="w-10 h-10 grid place-items-center rounded-full bg-black/40 text-lg">✕</button>
          </div>
        </div>

        {moment.sticker && <div className="absolute left-4 top-[22%] pointer-events-none sr-pop"><StickerPill kind={moment.sticker.kind} value={moment.sticker.value} /></div>}

        <div className="absolute inset-x-0 bottom-0 px-4" style={{ paddingBottom: 'calc(var(--aerie-safe-bottom, 0px) + 0.9rem)' }}>
          {moment.caption && <p className="mb-3 text-[15px] font-medium text-white text-center break-words drop-shadow-[0_1px_3px_rgba(0,0,0,.9)] max-h-24 overflow-hidden">{moment.caption}</p>}
          {moment.mine ? (
            <div className="flex items-center gap-2" data-sr-ui>
              <button type="button" onClick={() => setViewers(true)} className="flex-1 min-w-0 h-11 px-4 rounded-full bg-white/15 text-sm font-semibold text-left truncate"><Icon.Eye size={18} className="inline-block align-middle" aria-hidden="true" /> {moment.views ?? moment.viewers?.length ?? 0} viewed{moment.reactions.length > 0 && ` · ${moment.reactions.map(reaction => `${reaction.emoji}${reaction.count}`).join(' ')}`}</button>
              <button type="button" aria-label="Delete this moment" onClick={() => setDeleting(true)} className="w-11 h-11 grid place-items-center rounded-full bg-white/15"><Icon.Trash size={20} aria-hidden="true" /></button>
            </div>
          ) : (
            <div className="flex justify-between gap-1 max-w-sm mx-auto" role="group" aria-label="React" data-sr-ui>
              {REACTIONS.map(emoji => {
                const mine = moment.reactions.find(reaction => reaction.emoji === emoji);
                return <button key={emoji} type="button" aria-pressed={!!mine?.mine} aria-label={`React ${emoji}`} onClick={() => { onReact(moment, emoji); haptic(12); }}
                  className={cx('sr-press-fx relative w-12 h-12 rounded-full grid place-items-center text-2xl transition-colors', mine?.mine ? 'bg-white/35 ring-2 ring-white' : 'bg-white/15')}>
                  {emoji}{!!mine?.count && <span className="absolute -top-1 -right-1 min-w-[18px] h-[18px] px-1 rounded-full bg-brand-500 text-ink-950 text-[10px] leading-none font-bold grid place-items-center">{mine.count}</span>}
                </button>;
              })}
            </div>
          )}
        </div>
      </div>
      {viewers && (
        <Sheet title={`Viewed by ${moment.viewers?.length ?? 0}`} onClose={() => setViewers(false)}>
          {!moment.viewers?.length ? <p className="text-sm text-slate-400 py-4 text-center">Nobody has seen this one yet.</p>
            : <ul className="divide-y divide-white/[0.06]">{moment.viewers.map(viewer => <li key={viewer.id} className="py-2.5 text-sm text-slate-200 truncate">{viewer.displayName}</li>)}</ul>}
        </Sheet>
      )}
      {deleting && (
        <Sheet title="Delete this moment?" onClose={() => setDeleting(false)}>
          <p className="text-sm text-slate-400">It disappears for everyone right away.</p>
          <div className="mt-4 grid grid-cols-2 gap-2"><button type="button" className="btn-secondary justify-center" onClick={() => setDeleting(false)}>Keep</button>
            <button type="button" className="btn-danger justify-center" disabled={removing} onClick={async () => { setRemoving(true); await onDelete(moment); setRemoving(false); setDeleting(false); }}>{removing ? 'Deleting…' : 'Delete'}</button></div>
        </Sheet>
      )}
    </FullScreen>
  );
}

// ---- capture ----
function Composer({ image, onClose, onPosted }: { image: PreparedImage; onClose: () => void; onPosted: () => void }) {
  const game = useGame();
  const fx = useFx();
  const [caption, setCaption] = useState('');
  const [sticker, setSticker] = useState<StickerKind | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const values: Record<StickerKind, number> = { steps: game.summary?.users.find(user => user.me)?.today || 0, streak: game.me?.streak.current || 0, level: game.me?.level.level || 1 };
  const post = async () => {
    setProgress(0);
    try { await gameApi.postMoment(image.blob, caption, sticker, setProgress); haptic(40); fx.toast('Moment shared with the family!', 'ok'); onPosted(); }
    catch (error) { setProgress(null); fx.toast(friendlyError(error, 'Couldn’t share that photo. Try again.'), 'error'); }
  };
  const busy = progress !== null;
  return (
    <FullScreen label="New moment" onClose={() => { if (!busy) onClose(); }}>
      <div className="h-full max-w-lg mx-auto flex flex-col">
        <div className="relative flex-1 min-h-0">
          <img src={image.previewUrl} alt="Preview of your photo" className="absolute inset-0 w-full h-full object-contain" />
          {sticker && <div className="absolute left-4 top-[22%] sr-pop" key={sticker}><StickerPill kind={sticker} value={values[sticker]} /></div>}
          <button type="button" aria-label="Discard photo" disabled={busy} onClick={onClose} className="absolute left-3 w-10 h-10 grid place-items-center rounded-full bg-black/55 text-lg" style={{ top: 'calc(var(--aerie-safe-top, 0px) + 0.75rem)' }}>✕</button>
        </div>
        <div className="shrink-0 bg-ink-950 px-4 pt-3" style={{ paddingBottom: 'calc(var(--aerie-safe-bottom, 0px) + 0.9rem)' }}>
          <div className="flex gap-1.5 overflow-x-auto sr-noscroll -mx-1 px-1 pb-2" role="group" aria-label="Sticker">
            {([null, 'steps', 'streak', 'level'] as (StickerKind | null)[]).map(kind => (
              <button key={kind || 'none'} type="button" aria-pressed={sticker === kind} disabled={busy} onClick={() => setSticker(kind)}
                className={cx('shrink-0 px-3 py-1.5 rounded text-xs font-bold border whitespace-nowrap', sticker === kind ? 'bg-white text-ink-950 border-white' : 'bg-white/[0.06] text-slate-200 border-white/10')}><IconText text={kind ? stickerText(kind, values[kind]) : 'No sticker'} /></button>
            ))}
          </div>
          <label className="sr-only" htmlFor="sr-caption">Caption</label>
          <input id="sr-caption" value={caption} maxLength={200} disabled={busy} onChange={event => setCaption(event.target.value)} placeholder="Add a caption…" className="input w-full" enterKeyHint="done" />
          {busy
            ? <div className="mt-3" aria-live="polite"><div className="h-2 rounded-full bg-white/10 overflow-hidden" role="progressbar" aria-label="Uploading" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round((progress || 0) * 100)}><div className="h-full bg-brand-500 transition-[width]" style={{ width: `${Math.max(4, (progress || 0) * 100)}%` }} /></div><p className="mt-1.5 text-center text-xs text-slate-400">{(progress || 0) >= 1 ? 'Finishing…' : `Uploading ${Math.round((progress || 0) * 100)}%`}</p></div>
            : <button type="button" className="btn-primary w-full justify-center mt-3 !py-3 sr-press-fx" onClick={post}>Share with the family</button>}
        </div>
      </div>
    </FullScreen>
  );
}

// ---- tab ----
export function MomentsTab() {
  const game = useGame();
  const fx = useFx();
  const [users, setUsers] = useState<MomentUser[] | null | 'error' | 'missing'>(null);
  const [viewing, setViewing] = useState<number | null>(null);
  const [draft, setDraft] = useState<PreparedImage | null>(null);
  const [preparing, setPreparing] = useState(false);
  const load = useCallback(() => gameApi.moments().then(result => setUsers(result.users || [])).catch(error => setUsers(current => (Array.isArray(current) ? current : isMissing(error) ? 'missing' : 'error'))), []);
  const watching = useRef(false); watching.current = viewing !== null;
  // The shell reloads its summary every minute and when the app comes back to the front: follow along, but never under an open story.
  useEffect(() => { if (!watching.current) void load(); }, [load, game.summary]);
  useEffect(() => () => { if (draft) URL.revokeObjectURL(draft.previewUrl); }, [draft]);
  const meId = game.me?.user.id ?? game.summary?.users.find(user => user.me)?.id ?? null;
  const stories = useMemo(() => (Array.isArray(users) ? orderStories(users, meId) : []), [users, meId]);
  // The viewer walks a frozen order: marking things seen must not reshuffle the row under the user's thumb.
  const frozen = useRef<MomentUser[]>([]);
  const patchMoment = (id: Moment['id'], change: (moment: Moment) => Moment | null) => setUsers(current => (Array.isArray(current)
    ? current.map(entry => ({ ...entry, moments: entry.moments.map(moment => (moment.id === id ? change(moment) : moment)).filter((moment): moment is Moment => !!moment) })) : current));

  const pick = async (file: File) => { setPreparing(true); try { setDraft(await prepareImage(file)); } finally { setPreparing(false); } };
  const viewerStories = viewing === null ? [] : frozen.current.map(entry => stories.find(item => item.user.id === entry.user.id)).filter((entry): entry is MomentUser => !!entry);
  // Deleting your last moment empties the viewer: close it, or the next photo you post would open it by itself.
  const ranOut = viewing !== null && viewerStories.length === 0;
  useEffect(() => { if (ranOut) setViewing(null); }, [ranOut]);
  if (game.v2 === false || users === 'missing') return <NeedsUpdate what="Moments" />;
  return (
    <div>
      <div className="flex gap-3 overflow-x-auto sr-noscroll -mx-4 px-4 pb-2" role="list" aria-label="Stories">
        <div role="listitem" className="shrink-0 w-[68px] text-center">
          <PhotoButton onPick={pick} disabled={preparing} label="Add a moment: take a photo" className="sr-press-fx w-[64px] h-[64px] mx-auto rounded-full border-2 border-dashed border-edge bg-ink-850 grid place-items-center text-2xl text-brand-500 outline-none focus-visible:ring-2 focus-visible:ring-brand-300">{preparing ? <span className="w-5 h-5 rounded-full border-2 border-white/30 border-t-white sr-spin" /> : <Icon.Plus size={26} />}</PhotoButton>
          <div className="mt-1 text-[11px] text-slate-300 truncate">Add</div>
        </div>
        {users === null && Array.from({ length: 4 }, (_, index) => <Skeleton key={index} className="shrink-0 !rounded-full w-[64px] h-[64px]" />)}
        {stories.map((story, index) => (
          <div role="listitem" key={story.user.id} className="shrink-0 w-[68px] text-center">
            <button type="button" aria-label={`${story.user.displayName}: ${story.moments.length} moment${story.moments.length === 1 ? '' : 's'}${story.allSeen ? ', all seen' : ', new'}`}
              onClick={() => { frozen.current = stories; setViewing(index); }}
              className={cx('sr-press-fx block mx-auto p-[3px] rounded-full outline-none focus-visible:ring-2 focus-visible:ring-white', story.allSeen ? 'bg-ink-500' : 'bg-brand-500')}>
              <span className="block p-[2px] rounded-full bg-ink-950"><GameAvatar user={story.user} className="!block w-[54px] h-[54px]" /></span>
            </button>
            <div className={cx('mt-1 text-[11px] truncate', story.allSeen ? 'text-slate-500' : 'text-white font-semibold')}>{story.moments.some(moment => moment.mine) ? 'You' : firstName(story.user.displayName)}</div>
          </div>
        ))}
      </div>

      <div className="mt-4">
        {users === 'error' ? <LoadError onRetry={() => { setUsers(null); void load(); }} />
          : users === null ? <Skeleton className="h-64" />
            : stories.length === 0 ? <Empty icon="📸" title="No moments yet today" text="Snap something from your walk — it stays for 24 hours and only the family sees it."
              action={<PhotoButton onPick={pick} disabled={preparing} label="Take a photo for your first moment" className="btn-primary sr-press-fx"><GameIcon name="📷" /> Take a photo</PhotoButton>} />
              : <>
                <ul className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {stories.flatMap((story, index) => story.moments.slice(-1).map(moment => (
                    <li key={moment.id}>
                      <button type="button" onClick={() => { frozen.current = stories; setViewing(index); }} aria-label={`Open ${story.user.displayName}’s moments`}
                        className="sr-press-fx relative block w-full aspect-[3/4] rounded-2xl overflow-hidden bg-ink-800 border border-white/[0.06] outline-none focus-visible:ring-2 focus-visible:ring-brand-400">
                        <img src={stepsImageSrc(moment.imageUrl) || ''} alt={moment.caption || `Moment by ${story.user.displayName}`} loading="lazy" className="absolute inset-0 w-full h-full object-cover" />
                        <span className="absolute inset-x-0 bottom-0 p-2 pt-8 bg-gradient-to-t from-black/85 to-transparent flex items-center gap-1.5 text-left">
                          <GameAvatar user={story.user} className="w-6 h-6" /><span className="min-w-0 flex-1 text-xs font-semibold text-white truncate">{moment.mine ? 'You' : firstName(story.user.displayName)}</span><span className="text-[10px] text-white/70 shrink-0">{timeAgo(moment.createdAt)}</span>
                        </span>
                        {!story.allSeen && <span className="absolute top-2 right-2 w-2.5 h-2.5 rounded-full bg-brand-500 ring-2 ring-ink-950" aria-hidden="true" />}
                      </button>
                    </li>
                  )))}
                </ul>
                <div className="mt-5 flex justify-center"><PhotoButton onPick={pick} disabled={preparing} label="Take a photo for a new moment" className="sr-press-fx w-16 h-16 rounded-full bg-brand-500 grid place-items-center text-3xl outline-none focus-visible:ring-4 focus-visible:ring-white/60"><GameIcon name="📷" /></PhotoButton></div>
              </>}
      </div>

      {viewing !== null && viewerStories.length > 0 && (
        <StoryViewer stories={viewerStories} start={Math.min(viewing, viewerStories.length - 1)} onClose={() => { setViewing(null); void load(); }}
          onSeen={moment => { patchMoment(moment.id, item => ({ ...item, seen: true })); gameApi.viewMoment(moment.id).catch(() => undefined); }}
          onReact={(moment, emoji) => {
            patchMoment(moment.id, item => ({ ...item, reactions: toggleReaction(item.reactions, emoji) }));
            gameApi.reactMoment(moment.id, emoji).then(saved => { if (saved && Array.isArray(saved.reactions)) patchMoment(moment.id, item => ({ ...item, reactions: saved.reactions })); }).catch(error => { patchMoment(moment.id, item => ({ ...item, reactions: toggleReaction(item.reactions, emoji) })); fx.toast(friendlyError(error, 'Couldn’t react. Try again.'), 'error'); });
          }}
          onDelete={async moment => {
            try { await gameApi.deleteMoment(moment.id); patchMoment(moment.id, () => null); fx.toast('Moment deleted'); }
            catch (error) { fx.toast(friendlyError(error, 'Couldn’t delete that. Try again.'), 'error'); }
          }} />
      )}
      {draft && <Composer image={draft} onClose={() => setDraft(null)} onPosted={() => { setDraft(null); void load(); void game.refreshMe(); }} />}
    </div>
  );
}
