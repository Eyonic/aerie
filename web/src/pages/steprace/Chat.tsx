// Walking chat: one family room. Polls ?after= every 4 s while visible, loads
// older pages on scroll-up, and only auto-scrolls when already at the bottom.
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { GameIcon, IconText } from './GameIcon';
import { cx } from '../../lib/utils';
import { Icon } from '../../lib/icons';
import { friendlyError, gameApi, isMissing, REACTIONS, stepsImageSrc, type ChatMsg } from '../../lib/steprace-api';
import { buildChatRows, mergeMessages, reconcileLatest, toggleReaction } from '../../lib/steprace-game';
import { prepareImage, type PreparedImage } from '../../lib/steprace-image';
import { haptic, useFx } from '../../lib/steprace-fx';
import { Empty, GameAvatar, ImageViewer, LoadError, NeedsUpdate, PhotoButton, Skeleton, useGame } from './ui';

const POLL_MS = 4000;
const RESYNC_MS = 30_000; // ?after= never reports deletions or reaction changes: re-read the latest page now and then
const EVENT_ICON: Record<string, string> = { goal: '🎯', levelup: '⬆️', achievement: '🏅', race_lead: '👑', gift: '🎁', moment: '📸' };
const clock = (iso: string) => { const date = new Date(iso); return Number.isFinite(date.getTime()) ? date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : ''; };
const drafts = new Map<number, string>(); // unsent text per member, kept while they look at another tab
const DRAFT_BACK = 'steprace-draft-back';
type LocalMsg = ChatMsg & { pending?: boolean; localImage?: string };

function Bubble({ msg, showAuthor, showAvatar, picking, onPick, onReact, onDelete, onImage }: {
  msg: LocalMsg; showAuthor: boolean; showAvatar: boolean; picking: boolean; onPick: (open: boolean) => void; onReact: (emoji: string) => void; onDelete: () => void; onImage: (src: string, alt: string) => void;
}) {
  const press = useRef<number | null>(null);
  const cancel = () => { if (press.current) { window.clearTimeout(press.current); press.current = null; } };
  useEffect(() => cancel, []);
  const image = msg.localImage || stepsImageSrc(msg.imageUrl);
  const name = msg.user?.displayName || 'Someone';
  return (
    <div className={cx('group flex items-end gap-2', msg.mine ? 'justify-end' : 'justify-start', showAuthor ? 'mt-3' : 'mt-0.5')}>
      {!msg.mine && <span className="w-8 shrink-0">{showAvatar && msg.user && <GameAvatar user={msg.user} frame={msg.user.equipped?.frame} className="!block w-8 h-8" />}</span>}
      <div className={cx('relative min-w-0 max-w-[78%] flex flex-col', msg.mine ? 'items-end' : 'items-start')}>
        {showAuthor && <span className="mb-0.5 ml-1 text-[11px] font-semibold text-slate-400 truncate max-w-full">{name}{msg.user?.level ? <span className="ml-1 text-brand-300">Lv {msg.user.level}</span> : null}</span>}
        {picking && (
          <div className={cx('sr-pop absolute bottom-full mb-1 z-20 flex items-center gap-0.5 p-1 rounded-full bg-ink-700 border border-white/10 shadow-float', msg.mine ? 'right-0' : 'left-0')} role="group" aria-label="React to message" data-sr-react>
            {REACTIONS.map(emoji => <button key={emoji} type="button" aria-label={`React ${emoji}`} onClick={() => { onReact(emoji); onPick(false); }} className="w-9 h-9 grid place-items-center rounded-full text-xl hover:bg-white/10 outline-none focus-visible:ring-2 focus-visible:ring-brand-400">{emoji}</button>)}
            {msg.mine && !msg.pending && <button type="button" aria-label="Delete message" onClick={() => { onDelete(); onPick(false); }} className="w-9 h-9 grid place-items-center rounded-full text-accent-red hover:bg-white/10"><Icon.Trash size={16} /></button>}
          </div>
        )}
        <div className={cx('flex items-center gap-1', msg.mine && 'flex-row-reverse')}>
          <div onPointerDown={() => { cancel(); if (!msg.pending) press.current = window.setTimeout(() => { haptic(15); onPick(true); }, 450); }} onPointerUp={cancel} onPointerLeave={cancel} onPointerCancel={cancel} onContextMenu={event => { event.preventDefault(); if (!msg.pending) onPick(true); }}
            className={cx('min-w-0 rounded-2xl overflow-hidden select-none [-webkit-touch-callout:none]', msg.mine ? 'bg-brand-500 text-ink-950 rounded-br-md' : 'bg-ink-700 text-white rounded-bl-md', msg.pending && 'opacity-60')}>
            {image && (
              <button type="button" className="block" aria-label={`Open photo from ${name}`} onClick={() => onImage(image, msg.text || `Photo from ${name}`)}>
                <img src={image} alt={msg.text || `Photo from ${name}`} loading="lazy" className="block max-h-64 w-auto max-w-full object-cover bg-black/30 min-w-[8rem] min-h-[6rem]" />
              </button>
            )}
            {msg.text && <p className="px-3 py-2 text-[15px] leading-snug whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{msg.text}</p>}
          </div>
          {!msg.pending && <button type="button" aria-label={`React to ${msg.mine ? 'your' : `${name}’s`} message`} aria-expanded={picking} data-sr-react onClick={() => onPick(!picking)}
            className="shrink-0 w-7 h-7 grid place-items-center rounded-full text-slate-500 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:bg-white/10 outline-none focus-visible:ring-2 focus-visible:ring-brand-400 [@media(hover:none)]:hidden"><Icon.Smile size={20} aria-hidden="true" /></button>}
        </div>
        <div className={cx('flex items-center gap-1 flex-wrap mt-0.5', msg.mine && 'justify-end')}>
          {msg.reactions.map(reaction => (
            <button key={reaction.emoji} type="button" aria-pressed={reaction.mine} aria-label={`${reaction.emoji} ${reaction.count}`} onClick={() => onReact(reaction.emoji)}
              className={cx('px-1.5 h-6 rounded text-xs tabular-nums border', reaction.mine ? 'bg-white border-white text-ink-950' : 'bg-ink-800 border-ink-500 text-slate-300')}>{reaction.emoji} {reaction.count}</button>
          ))}
          {(showAvatar || msg.mine) && <span className="text-[10px] text-slate-500 px-1">{msg.pending ? 'Sending…' : clock(msg.createdAt)}</span>}
        </div>
      </div>
    </div>
  );
}

export function ChatTab({ fill }: { fill: boolean }) {
  const game = useGame();
  const fx = useFx();
  const [messages, setMessages] = useState<LocalMsg[] | null | 'error' | 'missing'>(null);
  const [lastRead, setLastRead] = useState<number | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [older, setOlder] = useState(false);
  const meId = game.summary?.users.find(user => user.me)?.id ?? 0;
  const [text, setText] = useState(() => drafts.get(meId) || '');
  useEffect(() => { drafts.set(meId, text); }, [meId, text]);
  useEffect(() => { // a send that failed after its tab was left gives its text back to the chat opened since
    const back = () => setText(drafts.get(meId) || '');
    window.addEventListener(DRAFT_BACK, back);
    return () => window.removeEventListener(DRAFT_BACK, back);
  }, [meId]);
  const [photo, setPhoto] = useState<PreparedImage | null>(null);
  const [sending, setSending] = useState<number | null>(null);
  const [picking, setPicking] = useState<number | null>(null);
  const [viewer, setViewer] = useState<{ src: string; alt: string } | null>(null);
  const [fresh, setFresh] = useState(0);
  const scroller = useRef<HTMLDivElement | null>(null);
  const atBottom = useRef(true);
  const keepFrom = useRef<number | null>(null); // scrollHeight before older messages were prepended
  const placed = useRef(false);
  const messagesRef = useRef<LocalMsg[]>([]);
  const readSent = useRef(0);
  const list = Array.isArray(messages) ? messages : null;
  messagesRef.current = list || [];

  const markRead = useCallback(() => {
    const last = [...messagesRef.current].reverse().find(msg => msg.id > 0)?.id || 0;
    if (!last || last <= readSent.current) return;
    readSent.current = last;
    gameApi.readChat(last).then(() => { if (game.me && game.me.unread.chat > 0) game.setMe({ ...game.me, unread: { ...game.me.unread, chat: 0 } }); }).catch(() => { readSent.current = 0; });
  }, [game]);

  const loadFirst = useCallback(() => {
    setMessages(null);
    gameApi.chat({ limit: 50 }).then(page => { setMessages(page.messages || []); setLastRead(page.lastReadId ?? 0); setHasMore(!!page.hasMore); })
      .catch(error => setMessages(isMissing(error) ? 'missing' : 'error'));
  }, []);
  useEffect(loadFirst, [loadFirst]);

  useEffect(() => {
    if (!list) return;
    let busy = false;
    const poll = async () => {
      if (busy || document.visibilityState !== 'visible') return;
      busy = true;
      try {
        const after = [...messagesRef.current].reverse().find(msg => msg.id > 0)?.id || 0;
        const page = await gameApi.chat({ after, limit: 100 });
        if (page.messages?.length) {
          if (!atBottom.current) setFresh(count => count + page.messages.filter(msg => !msg.mine).length);
          setMessages(current => (Array.isArray(current) ? mergeMessages(current.filter(msg => !(msg.pending && page.messages.some(item => item.mine && item.text === msg.text))), page.messages) : current));
        }
      } catch { /* the next tick retries */ }
      busy = false;
    };
    const resync = async () => {
      if (document.visibilityState !== 'visible') return;
      try { const page = await gameApi.chat({ limit: 50 }); setMessages(current => (Array.isArray(current) ? reconcileLatest(current, page.messages || []) : current)); } catch { /* next round */ }
    };
    const onVisible = () => { void poll(); void resync(); };
    const timer = window.setInterval(poll, POLL_MS), slow = window.setInterval(resync, RESYNC_MS);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', resync);
    return () => { window.clearInterval(timer); window.clearInterval(slow); document.removeEventListener('visibilitychange', onVisible); window.removeEventListener('focus', resync); };
  }, [!!list]); // eslint-disable-line react-hooks/exhaustive-deps

  const toBottom = (smooth = false) => { const node = scroller.current; if (node) { node.scrollTo?.({ top: node.scrollHeight, behavior: smooth ? 'smooth' : 'auto' }); atBottom.current = true; setFresh(0); } };
  useLayoutEffect(() => {
    const node = scroller.current;
    if (!node || !list) return;
    if (keepFrom.current !== null) { node.scrollTop += node.scrollHeight - keepFrom.current; keepFrom.current = null; return; }
    if (!placed.current) {
      placed.current = true;
      const divider = node.querySelector('[data-sr-unread]') as HTMLElement | null;
      if (divider) { node.scrollTop = Math.max(0, divider.offsetTop - 60); atBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < 80; } else toBottom();
    } else if (atBottom.current) toBottom();
    if (atBottom.current) markRead();
  }, [list?.length, list?.[list.length - 1]?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadOlder = async () => {
    const first = messagesRef.current.find(msg => msg.id > 0);
    if (older || !hasMore || !first) return;
    setOlder(true);
    try {
      const page = await gameApi.chat({ before: first.id, limit: 50 });
      keepFrom.current = scroller.current?.scrollHeight ?? null;
      setHasMore(!!page.hasMore && page.messages.length > 0);
      setMessages(current => (Array.isArray(current) ? mergeMessages(current, page.messages || []) : current));
    } catch (error) { fx.toast(friendlyError(error, 'Couldn’t load older messages.'), 'error'); }
    setOlder(false);
  };
  const onScroll = () => {
    const node = scroller.current;
    if (!node) return;
    atBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < 80;
    if (atBottom.current) { if (fresh) setFresh(0); markRead(); }
    if (node.scrollTop < 120) void loadOlder();
    if (picking !== null) setPicking(null);
  };

  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (picking === null) return;
    const outside = (event: PointerEvent) => { if (!(event.target as Element).closest?.('[data-sr-react]')) setPicking(null); };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [picking]);

  const send = async () => {
    const body = text.trim();
    if ((!body && !photo) || sending !== null || !list) return;
    const tempId = -Date.now(), attached = photo;
    const mine = game.me?.user || null;
    const temp: LocalMsg = { id: tempId, kind: attached ? 'image' : 'text', user: mine ? { ...mine, level: game.me?.level.level, equipped: game.me?.equipped } : null, text: body || null, imageUrl: null, localImage: attached?.previewUrl, meta: null, createdAt: new Date().toISOString(), reactions: [], mine: true, pending: true };
    setMessages(current => (Array.isArray(current) ? [...current, temp] : current));
    setText(''); setPhoto(null); setSending(attached ? 0 : -1); atBottom.current = true;
    try {
      const saved = attached ? await gameApi.sendChatImage(attached.blob, body, fraction => setSending(fraction)) : await gameApi.sendChat(body);
      setMessages(current => (Array.isArray(current) ? mergeMessages(current.filter(msg => msg.id !== tempId), [saved]) : current));
      haptic(10);
    } catch (error) {
      setMessages(current => (Array.isArray(current) ? current.filter(msg => msg.id !== tempId) : current));
      const restore = (current: string) => (current.trim() ? `${body}\n${current}`.trim() : body); // keep what was typed meanwhile
      setText(restore); setPhoto(current => current || attached);
      if (!mounted.current) { drafts.set(meId, restore(drafts.get(meId) || '')); window.dispatchEvent(new Event(DRAFT_BACK)); }
      fx.toast(friendlyError(error, 'Message not sent. Try again.'), 'error');
    }
    setSending(null);
  };
  const react = (msg: LocalMsg, emoji: string) => {
    const flip = () => setMessages(current => (Array.isArray(current) ? current.map(item => (item.id === msg.id ? { ...item, reactions: toggleReaction(item.reactions, emoji) } : item)) : current));
    flip(); haptic(10);
    gameApi.reactChat(msg.id, emoji).then(saved => { if (saved && saved.id === msg.id && Array.isArray(saved.reactions)) setMessages(current => (Array.isArray(current) ? current.map(item => (item.id === msg.id ? { ...item, reactions: saved.reactions } : item)) : current)); }).catch(error => { flip(); fx.toast(friendlyError(error, 'Couldn’t react. Try again.'), 'error'); });
  };
  const remove = (msg: LocalMsg) => {
    const before = messagesRef.current;
    setMessages(current => (Array.isArray(current) ? current.filter(item => item.id !== msg.id) : current));
    gameApi.deleteChat(msg.id).catch(error => { setMessages(before); fx.toast(friendlyError(error, 'Couldn’t delete that message.'), 'error'); });
  };

  const rows = useMemo(() => (list ? buildChatRows(list, lastRead) : []), [list, lastRead]);
  if (game.v2 === false || messages === 'missing') return <NeedsUpdate what="The family chat" />;
  if (messages === 'error') return <LoadError onRetry={loadFirst} />;

  return (
    <div className={cx('flex flex-col min-h-0', fill ? 'h-full' : 'h-[calc(100dvh-23rem)] min-h-[18rem] lg:h-[calc(100dvh-16rem)] lg:min-h-[26rem] card overflow-hidden')}>
      <div ref={scroller} onScroll={onScroll} className="relative flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 pb-3" role="log" aria-label="Family chat" aria-live="polite" aria-relevant="additions">
        {!list ? <div className="grid gap-3 pt-4"><Skeleton className="h-10 w-2/3" /><Skeleton className="h-10 w-1/2 ml-auto" /><Skeleton className="h-10 w-3/5" /></div>
          : list.length === 0 ? <div className="pt-8"><Empty icon="💬" title="Say hi to the family" text="Share where you’re walking, cheer someone on, or send a photo." /></div>
            : <>
              <div className="h-8 grid place-items-center text-[11px] text-slate-500">{older ? 'Loading older messages…' : hasMore ? <button type="button" className="underline" onClick={() => void loadOlder()}>Load older messages</button> : 'This is the start of the chat'}</div>
              {rows.map(row => row.type === 'day' ? <div key={row.key} className="sticky top-1 z-10 my-3 flex justify-center"><span className="px-2.5 py-0.5 rounded bg-ink-800/95 border border-white/[0.06] text-[11px] font-semibold text-slate-400">{row.label}</span></div>
                : row.type === 'unread' ? <div key={row.key} data-sr-unread className="my-3 flex items-center gap-2 text-[11px] font-bold text-brand-400" role="separator"><span className="flex-1 h-px bg-brand-500/50" />New messages<span className="flex-1 h-px bg-brand-500/50" /></div>
                  : row.msg.kind === 'system' ? <div key={row.key} className="my-2.5 flex justify-center"><span className="max-w-[90%] px-3 py-1.5 rounded bg-white/[0.05] border border-white/[0.06] text-xs text-slate-300 text-center break-words"><span aria-hidden="true"><GameIcon name={EVENT_ICON[String(row.msg.meta?.event || '')] || 'sparkle'} /> </span><IconText lastOnly text={row.msg.text} /></span></div>
                    : <Bubble key={row.key} msg={row.msg} showAuthor={row.showAuthor} showAvatar={row.showAvatar} picking={picking === row.msg.id} onPick={open => setPicking(open ? row.msg.id : null)}
                      onReact={emoji => react(row.msg, emoji)} onDelete={() => remove(row.msg)} onImage={(src, alt) => setViewer({ src, alt })} />)}
            </>}
      </div>
      {fresh > 0 && <div className="relative h-0"><button type="button" onClick={() => toBottom(true)} className="sr-pop absolute bottom-2 left-1/2 -translate-x-1/2 px-3.5 py-1.5 rounded-lg bg-brand-500 text-ink-950 text-xs font-bold shadow-float whitespace-nowrap">↓ {fresh} new message{fresh === 1 ? '' : 's'}</button></div>}
      <form className="shrink-0 border-t border-white/[0.06] bg-ink-900 px-2.5 py-2" onSubmit={event => { event.preventDefault(); void send(); }}>
        {photo && (
          <div className="mb-2 flex items-center gap-2.5 p-1.5 rounded-xl bg-white/[0.05]">
            <img src={photo.previewUrl} alt="Photo to send" className="w-12 h-12 rounded-lg object-cover" />
            <span className="flex-1 min-w-0 text-xs text-slate-400 truncate">Photo attached</span>
            <button type="button" aria-label="Remove photo" className="w-8 h-8 grid place-items-center rounded-full bg-white/[0.06]" onClick={() => setPhoto(null)}>✕</button>
          </div>
        )}
        {sending !== null && sending >= 0 && <div className="mb-2 h-1 rounded-full bg-white/10 overflow-hidden" role="progressbar" aria-label="Uploading photo" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(sending * 100)}><div className="h-full bg-brand-500 transition-[width]" style={{ width: `${Math.max(5, sending * 100)}%` }} /></div>}
        <div className="flex items-end gap-2">
          <PhotoButton gallery label="Send a photo" disabled={sending !== null || !list} onPick={async file => setPhoto(await prepareImage(file))} className="shrink-0 w-11 h-11 grid place-items-center rounded-full bg-ink-700 text-xl outline-none focus-visible:ring-2 focus-visible:ring-brand-400"><GameIcon name="📷" /></PhotoButton>
          <label className="sr-only" htmlFor="sr-chat-input">Message</label>
          <textarea id="sr-chat-input" rows={1} value={text} maxLength={1000} onChange={event => setText(event.target.value)} placeholder="Message the family…" enterKeyHint="send"
            onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); } }}
            className="flex-1 min-w-0 resize-none max-h-28 rounded-2xl bg-ink-900 border border-edge px-3.5 py-2.5 text-[15px] text-white placeholder:text-slate-500 outline-none focus:border-white focus:ring-1 focus:ring-white" style={{ fieldSizing: 'content' } as React.CSSProperties} />
          <button type="submit" aria-label="Send message" disabled={(!text.trim() && !photo) || sending !== null || !list} className="sr-press-fx shrink-0 w-11 h-11 grid place-items-center rounded-full bg-brand-500 text-ink-950 disabled:opacity-40 outline-none focus-visible:ring-2 focus-visible:ring-white"><Icon.Send size={18} /></button>
        </div>
      </form>
      {viewer && <ImageViewer src={viewer.src} alt={viewer.alt} onClose={() => setViewer(null)} />}
    </div>
  );
}
