import React, { useEffect, useRef, useState, Suspense } from 'react';
import { NavLink, Outlet, useNavigate, useLocation } from 'react-router-dom';
import { Icon } from '../lib/icons';
import { useAuth, useUi, usePlayer, toast } from '../lib/store';
import { cx, formatRelative, initials } from '../lib/utils';
import { api } from '../lib/api';
import { appearanceFrom, applyAppearance, cacheAppearance } from '../lib/preferences';
import { ADMIN_ONLY, canOpen } from '../lib/access';
import { normalizeInternalRoute } from '../lib/internal-route';
import { GlobalUploads } from './UploadPanel';
import { useUploadQueue } from '../lib/upload-queue';
import { GlobalAudioPlayer } from './GlobalAudioPlayer';
import { SpeakerBar } from './SpeakerBar';
import { VideoPlayer } from './media';
import { takePendingHandoff } from '../lib/handoff';
import { SearchOverlay } from './SearchOverlay';
import { Toaster, Menu, PageLoader } from './ui';
import { ErrorBoundary } from './ErrorBoundary';
import { prefetchMediaPagesWhenIdle, prefetchRoute } from '../lib/route-prefetch';
import type { AppCapabilities, Notification } from '../lib/model';
import { translate, useLanguage } from '../lib/i18n';
import { NavIcon } from '../lib/navIcons';
import { mediaLanding, MEDIA_TAB_PATHS, sectionOf, visibleNav, type NavGroup, type NavItem, type NavViewer } from '../lib/nav';
import { useBackToClose } from '../lib/back-close';
import { usePageScroll } from '../lib/page-scroll';
import { ContinuityButton, ContinuityReceiver } from './Continuity';
import { PushAgent } from './PushAgent';
import { textOn } from '../lib/tones';

// Shared, cached capability lookup for the sidebar, bottom bar and More sheet.
let capabilitiesPromise: Promise<AppCapabilities> | null = null;
function useCapabilities() {
  const [capabilities, setCapabilities] = useState<AppCapabilities | null>(null);
  useEffect(() => {
    let active = true;
    (capabilitiesPromise ||= api.capabilities().catch(error => { capabilitiesPromise = null; throw error; }))
      .then(value => { if (active) setCapabilities(value); }).catch(() => {});
    return () => { active = false; };
  }, []);
  return capabilities;
}

function useNavViewer(): NavViewer {
  const { user } = useAuth();
  const capabilities = useCapabilities();
  return { isAdmin: user?.role === 'admin', features: user?.features, capabilities };
}

/** Which submenu is open: none at first, one at a time, and always the one that
 * holds the page you are on. Not remembered, so Aerie opens with a short menu. */
function useOpenSection(groups: NavGroup[], pathname: string) {
  const current = sectionOf(groups, pathname);
  const [open, setOpen] = useState<string | null>(current);
  useEffect(() => { setOpen(current); }, [current, pathname]);
  return { open, current, toggle: (section: string) => setOpen(value => value === section ? null : section), reset: () => setOpen(current) };
}

function NavSectionButton({ group, open, current, controls, onToggle }: {
  group: NavGroup; open: boolean; current: boolean; controls: string; onToggle: () => void;
}) {
  const { t: tr } = useLanguage();
  return (
    <button type="button" className={cx('nav-item w-full', current && 'nav-item-has')} aria-expanded={open} aria-controls={controls} onClick={onToggle}>
      {group.icon}<span className="flex-1 text-left">{tr(group.section!)}</span>
      <Icon.ChevronDown size={15} className={cx('transition-transform', open && 'rotate-180')} />
    </button>
  );
}

/** The page you are on has a solid icon, the others a line drawing. */
const solid = (icon: React.ReactElement, active: boolean) => active ? React.cloneElement(icon, { active: true }) : icon;

function NavItemLink({ it, onNavigate }: { it: NavItem; onNavigate: () => void }) {
  const { t: tr } = useLanguage();
  return (
    <NavLink to={it.to} end={it.to === '/' || it.to === '/studio'} onClick={onNavigate}
      onMouseEnter={() => prefetchRoute(it.to)} onFocus={() => prefetchRoute(it.to)} onTouchStart={() => prefetchRoute(it.to)}
      className={({ isActive }) => cx('nav-item', isActive && 'nav-item-active')}>
      {({ isActive }) => <>{solid(it.icon, isActive)}<span>{tr(it.label)}</span></>}
    </NavLink>
  );
}

function useDesktopSidebar() {
  const [desktop, setDesktop] = useState(() => typeof window !== 'undefined' && window.matchMedia('(min-width: 1024px)').matches);
  useEffect(() => {
    const media = window.matchMedia('(min-width: 1024px)');
    const update = () => setDesktop(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  return desktop;
}

function Sidebar({ openerRef, backgroundRef }: {
  openerRef: React.RefObject<HTMLButtonElement>;
  backgroundRef: React.RefObject<HTMLDivElement>;
}) {
  const viewer = useNavViewer();
  const groups = visibleNav(viewer);
  const { pathname } = useLocation();
  const { sidebarOpen, setSidebarOpen } = useUi();
  const { t: tr } = useLanguage();
  const sections = useOpenSection(groups, pathname);
  const asideRef = useRef<HTMLElement>(null);
  const desktop = useDesktopSidebar();
  const openMobile = sidebarOpen && !desktop;
  useBackToClose(openMobile, () => setSidebarOpen(false), true);
  // Also when the leave guard took over the click on a link.
  useEffect(() => { setSidebarOpen(false); }, [pathname, setSidebarOpen]);
  // The drawer flag means nothing on desktop; drop it so resizing back to a
  // narrow width doesn't reopen a drawer the user never asked for.
  useEffect(() => { if (desktop && sidebarOpen) setSidebarOpen(false); }, [desktop, sidebarOpen, setSidebarOpen]);

  useEffect(() => {
    const aside = asideRef.current;
    if (!aside) return;
    const closedMobile = !desktop && !sidebarOpen;
    (aside as HTMLElement & { inert: boolean }).inert = closedMobile;
    if (closedMobile) {
      aside.setAttribute('inert', '');
      aside.setAttribute('aria-hidden', 'true');
    } else {
      aside.removeAttribute('inert');
      aside.removeAttribute('aria-hidden');
    }
  }, [desktop, sidebarOpen]);

  useEffect(() => {
    if (!openMobile) return;
    const aside = asideRef.current;
    const background = backgroundRef.current;
    if (!aside || !background) return;
    const previousBackground = {
      inert: (background as HTMLDivElement & { inert: boolean }).inert,
      inertAttribute: background.getAttribute('inert'),
      ariaHidden: background.getAttribute('aria-hidden'),
    };
    (background as HTMLDivElement & { inert: boolean }).inert = true;
    background.setAttribute('inert', '');
    background.setAttribute('aria-hidden', 'true');
    const frame = window.requestAnimationFrame(() => {
      const firstLink = aside.querySelector<HTMLElement>('a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])');
      (firstLink || aside).focus();
    });
    return () => {
      window.cancelAnimationFrame(frame);
      (background as HTMLDivElement & { inert: boolean }).inert = previousBackground.inert;
      if (previousBackground.inertAttribute === null) background.removeAttribute('inert');
      else background.setAttribute('inert', previousBackground.inertAttribute);
      if (previousBackground.ariaHidden === null) background.removeAttribute('aria-hidden');
      else background.setAttribute('aria-hidden', previousBackground.ariaHidden);
      if (!window.matchMedia('(min-width: 1024px)').matches && openerRef.current?.isConnected) openerRef.current.focus();
    };
  }, [backgroundRef, openMobile, openerRef]);

  useEffect(() => {
    if (!openMobile) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      const aside = asideRef.current;
      if (!aside) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        setSidebarOpen(false);
        return;
      }
      if (event.key !== 'Tab') return;
      const focusable = Array.from(aside.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])'))
        .filter(element => !element.hidden && element.getClientRects().length > 0);
      if (focusable.length === 0) {
        event.preventDefault();
        aside.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === aside)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [openMobile, setSidebarOpen]);

  return (
    <>
      {sidebarOpen && <button type="button" aria-label="Close navigation menu" className="fixed inset-0 bg-ink-950/75 z-40 lg:hidden" onClick={() => setSidebarOpen(false)} />}
      <aside id="aerie-sidebar" ref={asideRef} tabIndex={-1} aria-label="Primary navigation"
        aria-hidden={!desktop && !sidebarOpen ? true : undefined} className={cx(
        'aerie-sidebar fixed lg:static inset-y-0 left-0 z-50 w-[248px] shrink-0 flex flex-col bg-ink-950 border-r border-ink-600 transition-transform',
        sidebarOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0')}>
        <div className="h-16 flex items-center gap-2.5 px-4 shrink-0">
          <img src="/logo.png?v=4" alt="Aerie" className="w-12 h-12 object-contain shrink-0" />
          <div>
            <p className="font-display text-[1.3125rem] font-extrabold text-white leading-none">Aerie</p>
            <p className="text-xs text-slate-400 mt-1 leading-none">{tr('private cloud')}</p>
          </div>
        </div>
        <nav aria-label="Main navigation" className="flex-1 overflow-y-auto px-3 py-2 space-y-0.5">
          {groups.map((group, gi) => {
            if (!group.section) return group.items.map(it => <NavItemLink key={it.to} it={it} onNavigate={() => setSidebarOpen(false)} />);
            const open = sections.open === group.section;
            return (
              <div key={group.section}>
                <NavSectionButton group={group} open={open} current={sections.current === group.section} controls={`nav-section-${gi}`}
                  onToggle={() => sections.toggle(group.section!)} />
                <div id={`nav-section-${gi}`} hidden={!open} className="ml-6 pl-2 mt-0.5 mb-1.5 border-l border-ink-600 space-y-0.5">
                  {open && group.items.map(it => <NavItemLink key={it.to} it={it} onNavigate={() => setSidebarOpen(false)} />)}
                </div>
              </div>
            );
          })}
        </nav>
      </aside>
    </>
  );
}

/** Good news is read once the list was open; a problem stays unread until it is opened. */
const seenAtAGlance = (n: Notification) => !n.read && n.level !== 'warning' && n.level !== 'error';

export function NotificationsMenu() {
  const [items, setItems] = useState<Notification[]>([]);
  // What was new when the list opened stays bold while you read it.
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  const navigate = useNavigate();
  const unread = items.filter(n => !n.read).length;
  const load = () => api.notifications.list().then(setItems).catch(() => {});
  const markRead = (ids: string[]) => {
    setItems(prev => prev.map(n => ids.includes(n.id) ? { ...n, read: true } : n));
    void api.notifications.read(ids.length === 1 ? ids[0] : ids).catch(() => {}).then(load);
  };
  useEffect(() => {
    load();
    const t = setInterval(load, 30000);
    // Live push: instant toast + badge update when a job finishes.
    const unsub = api.notifications.subscribe((n) => {
      // The upload panel already shows this device's own uploads; a toast per file would bury the page.
      if (!n.update && (n.title !== 'Upload complete' || !useUploadQueue.getState().items.length)) toast(n.title, n.level || 'info', n.body);
      setItems(prev => [{ ...n, read: !!n.read }, ...prev.filter(old => old.id !== n.id)].slice(0, 50));
    }, load); // hidden tabs drop the stream; catch up when visible again
    return () => { clearInterval(t); unsub(); };
  }, []);
  const opened = () => {
    setFresh(new Set(items.filter(n => !n.read).map(n => n.id)));
    const seen = items.filter(seenAtAGlance).map(n => n.id);
    if (seen.length) markRead(seen);
  };
  return (
    <Menu
      trigger={
        <button type="button" onClick={opened} className="icon-btn !w-11 !h-11 !text-white" aria-label={unread > 0 ? `Notifications, ${unread} unread` : 'Notifications'}>
          <Icon.Bell size={21} />
          {unread > 0 && <span aria-hidden="true" className="absolute top-2 right-2 w-2.5 h-2.5 rounded-full bg-brand-500 ring-2 ring-ink-950" />}
        </button>}
      items={items.length ? [...items.slice(0, 8).map(n => ({
        label: <span className="block w-64 max-w-[calc(100vw-6rem)] min-w-0">
          <span className={cx('line-clamp-2', (!n.read || fresh.has(n.id)) && 'font-semibold text-white')}>{n.title}</span>
          <span className="flex gap-2 text-xs muted"><span className="min-w-0 flex-1 truncate">{n.body}</span><span className="shrink-0">{formatRelative(n.ts)}</span></span>
        </span>,
        icon: <span className={cx('w-1.5 h-1.5 rounded-full',
          n.level === 'success' ? 'bg-accent-green' : n.level === 'error' ? 'bg-accent-red' : n.level === 'warning' ? 'bg-accent-amber' : 'bg-white')} />,
        onClick: () => {
          const destination = normalizeInternalRoute(n.link) || (n.category === 'jobs' ? '/jobs' : null);
          if (!n.read) markRead([n.id]);
          if (destination) navigate(destination);
        },
      })), ...(items.length > 8 ? [{ label: 'More notifications', divider: true, onClick: () => navigate('/jobs') }] : [])]
        : [{ label: 'No notifications', onClick: () => {} }]}
    />
  );
}

function Topbar({ mobileMenuButtonRef }: { mobileMenuButtonRef: React.RefObject<HTMLButtonElement> }) {
  const { user, logout } = useAuth();
  const { sidebarOpen, setSidebarOpen, setSearchOpen } = useUi();
  const nav = useNavigate();
  const { t: tr } = useLanguage();
  return (
    <header className="h-16 shrink-0 flex items-center gap-1 sm:gap-1.5 px-3 lg:px-6 border-b border-ink-600 bg-ink-950 z-30">
      <button ref={mobileMenuButtonRef} type="button" className="icon-btn !w-11 !h-11 !text-white lg:hidden" onClick={() => setSidebarOpen(true)}
        aria-label="Open navigation menu" aria-controls="aerie-sidebar" aria-expanded={sidebarOpen}><Icon.Menu size={22} /></button>
      <div className="flex-1" />
      <button type="button" className="icon-btn !w-11 !h-11 !text-white" onClick={() => setSearchOpen(true)} title={`${tr('Search')} (Ctrl+K)`} aria-label={tr('Search')}><Icon.Search size={21} /></button>
      <ContinuityButton />
      <NotificationsMenu />
      <Menu
        trigger={
          <button type="button" aria-label={`Account menu, ${user?.displayName || 'user'}`} className="flex items-center gap-2.5 p-1 sm:pr-2 rounded-xl hover:bg-ink-700 transition-colors">
            {user?.avatarUrl
              ? <img src={api.url(user.avatarUrl)} alt="" className="w-9 h-9 rounded-full object-cover bg-ink-800" />
              : <div className={cx('w-9 h-9 rounded-full grid place-items-center text-sm font-bold', user?.avatarColor ? textOn(user.avatarColor) : 'bg-white text-ink-950')} style={{ background: user?.avatarColor || undefined }}>
                  {initials(user?.displayName || 'U')}
                </div>}
            <div className="hidden sm:block text-left">
              <p className="text-sm font-semibold text-white leading-none">{user?.displayName}</p>
              <p className="text-xs text-slate-400 mt-1 leading-none capitalize">{user?.role}</p>
            </div>
            <Icon.ChevronDown size={15} className="text-slate-300 hidden sm:block" />
          </button>}
        items={[
          { label: tr('Settings'), icon: <Icon.Settings size={16} />, onClick: () => nav('/settings') },
          { label: tr('Devices'), icon: <Icon.Device size={16} />, onClick: () => nav('/devices') },
          { divider: true, label: '', onClick: () => {} },
          { label: tr('Sign out'), icon: <Icon.Logout size={16} />, danger: true, onClick: async () => { await logout(); nav('/login'); } },
        ]}
      />
    </header>
  );
}

// Mobile bottom tab bar — fast one-handed access to the core sections. Hidden on
// desktop (the sidebar takes over there). Four fixed tabs plus "More", a sheet with
// the rest of this member's nav.
const TAB_PATHS = new Set(['/', '/photos', '/files']);
function BottomTabBar() {
  const { pathname } = useLocation();
  const { t: tr } = useLanguage();
  const viewer = useNavViewer();
  const [moreOpen, setMoreOpen] = useState(false);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  // Any navigation (a sheet link, Back to another page) dismisses the sheet.
  useEffect(() => { setMoreOpen(false); }, [pathname]);
  // The image editor has its own full-width bottom tool bar; the global tabs would
  // overlap it and hijack taps. Hide there.
  if (pathname.startsWith('/image-editor')) return null;
  const media = mediaLanding(viewer);
  const tabs = [
    { to: '/', label: 'Home', icon: <NavIcon.Dashboard size={23} /> },
    { to: '/photos', label: 'Photos', icon: <NavIcon.Photos size={23} /> },
    ...(media ? [{ to: media, label: 'Media', icon: <NavIcon.Watch size={23} /> }] : []),
    { to: '/files', label: 'Files', icon: <NavIcon.Files size={23} /> },
  ].filter(t => t.to === media || canOpen(viewer.features, t.to));
  const onTab = tabs.some(t => t.to === '/' ? pathname === '/' : (t.to === media ? MEDIA_TAB_PATHS.test(pathname) : pathname === t.to || pathname.startsWith(t.to + '/')));
  const tabClass = (active: boolean) => cx('relative flex-1 min-w-0 flex flex-col items-center justify-center gap-1 pt-2.5 pb-2 text-xs font-semibold transition-colors',
    active ? 'text-white [&>svg]:text-brand-500 before:absolute before:top-0 before:h-[3px] before:w-9 before:bg-brand-500' : 'text-slate-400 hover:text-white');
  return (
    <>
      <nav aria-label="Quick navigation" className="aerie-bottom-nav lg:hidden shrink-0 bg-ink-950 border-t border-ink-600 flex items-stretch z-40">
        {tabs.map(t => (
          <NavLink key={t.label} to={t.to} end={t.to === '/'} onTouchStart={() => prefetchRoute(t.to)}
            onClick={() => { if (pathname === t.to) document.getElementById('main-content')?.scrollTo?.({ top: 0, behavior: 'smooth' }); }}
            className={({ isActive }) => tabClass(isActive || (t.to === media && MEDIA_TAB_PATHS.test(pathname)))}>
            {({ isActive }) => <>{solid(t.icon, isActive || (t.to === media && MEDIA_TAB_PATHS.test(pathname)))}<span>{tr(t.label)}</span></>}
          </NavLink>
        ))}
        <button ref={moreButtonRef} type="button" className={tabClass(moreOpen || !onTab)} aria-haspopup="dialog" aria-expanded={moreOpen}
          onClick={() => setMoreOpen(open => !open)}>
          <NavIcon.More size={23} active={moreOpen || !onTab} /><span>{tr('More')}</span>
        </button>
      </nav>
      <MoreSheet open={moreOpen} onClose={() => setMoreOpen(false)} viewer={viewer} hide={new Set([...TAB_PATHS])} returnFocus={moreButtonRef} />
    </>
  );
}

function MoreSheet({ open, onClose, viewer, hide, returnFocus }: {
  open: boolean; onClose: () => void; viewer: NavViewer; hide: Set<string>; returnFocus: React.RefObject<HTMLButtonElement>;
}) {
  const { t: tr } = useLanguage();
  const { pathname } = useLocation();
  const sheetRef = useRef<HTMLDivElement>(null);
  const groups = visibleNav(viewer).map(group => ({ ...group, items: group.items.filter(item => !hide.has(item.to)) })).filter(group => group.items.length > 0);
  const sections = useOpenSection(groups, pathname);
  useEffect(() => { if (!open) sections.reset(); }, [open]); // starts short every time
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useBackToClose(open, () => { onCloseRef.current(); }, true);
  useEffect(() => {
    if (!open) return;
    const sheet = sheetRef.current;
    sheet?.querySelector<HTMLElement>('a[href], button[aria-expanded]')?.focus({ preventScroll: true });
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); onCloseRef.current(); return; }
      if (event.key !== 'Tab' || !sheet) return;
      const focusable = Array.from(sheet.querySelectorAll<HTMLElement>('a[href], button:not([disabled])')).filter(element => element.getClientRects().length > 0);
      const edge = event.shiftKey ? focusable[0] : focusable[focusable.length - 1];
      if (document.activeElement !== edge && sheet.contains(document.activeElement)) return;
      event.preventDefault();
      (event.shiftKey ? focusable[focusable.length - 1] : focusable[0])?.focus();
    };
    document.addEventListener('keydown', onKey);
    const focusBack = returnFocus.current;
    return () => { document.removeEventListener('keydown', onKey); if (focusBack?.isConnected) focusBack.focus({ preventScroll: true }); };
  }, [open, returnFocus]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-[60] lg:hidden" onClick={onClose}>
      <div className="absolute inset-0 bg-ink-950/75 animate-opacity-in" />
      <div ref={sheetRef} role="dialog" aria-modal="true" aria-label={tr('More')} onClick={e => e.stopPropagation()}
        className="aerie-more-sheet absolute inset-x-0 bottom-0 max-h-[80dvh] overflow-y-auto glass-strong rounded-t-2xl px-4 pt-3 pb-[calc(1rem+env(safe-area-inset-bottom))] animate-scale-in">
        <div className="flex items-center justify-between mb-2">
          <p className="font-title text-lg font-bold text-white">{tr('More')}</p>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}><Icon.Close size={18} /></button>
        </div>
        <div className="space-y-0.5">
          {groups.map((group, gi) => {
            if (!group.section) return group.items.map(it => <NavItemLink key={it.to} it={it} onNavigate={onClose} />);
            const expanded = sections.open === group.section;
            return (
              <div key={group.section}>
                <NavSectionButton group={group} open={expanded} current={sections.current === group.section} controls={`more-section-${gi}`}
                  onToggle={() => sections.toggle(group.section!)} />
                <div id={`more-section-${gi}`} hidden={!expanded} className="py-1">
                  {expanded && <div className="grid grid-cols-4 gap-1.5">
                    {group.items.map(it => (
                      <NavLink key={it.to} to={it.to} end={it.to === '/studio'} onClick={onClose} onTouchStart={() => prefetchRoute(it.to)}
                        className={({ isActive }) => cx('min-w-0 flex flex-col items-center gap-1 rounded-xl px-1 py-2.5 text-[11px] font-medium text-center leading-tight transition-colors',
                          isActive ? 'bg-brand-500 text-ink-950 font-bold' : 'text-slate-300 hover:bg-ink-700 [&>svg]:text-slate-200')}>
                        {({ isActive }) => <>{solid(it.icon, isActive)}<span className="w-full break-words">{tr(it.label)}</span></>}
                      </NavLink>
                    ))}
                  </div>}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export function Layout() {
  const current = usePlayer(state => state.current); // not the whole player: that changes four times a second
  const { user } = useAuth();
  const location = useLocation();
  usePageScroll();
  useEffect(() => { prefetchMediaPagesWhenIdle(); }, []);
  // The language/appearance are saved per account; a new browser or device only
  // has the local cache, so adopt the account's saved preferences once per session.
  useEffect(() => {
    if (!user) return;
    let alive = true;
    api.settings.get().then(r => {
      if (!alive || !r?.preferences) return;
      const p = appearanceFrom(r.preferences);
      applyAppearance(p); cacheAppearance(p);
    }).catch(() => {});
    return () => { alive = false; };
  }, [user?.id]);
  const fullBleed = /^\/studio\/[^/]+/.test(location.pathname);
  const navigate = useNavigate();
  const mobileMenuButtonRef = useRef<HTMLButtonElement>(null);
  const shellContentRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = '/' + location.pathname.split('/').filter(Boolean)[0];
    if ((ADMIN_ONLY.has(root) && user?.role !== 'admin') || !canOpen(user?.features, root)) {
      // Say why instead of silently landing on the dashboard (a shared link, an
      // old bookmark). Not while the session is still loading its user.
      if (user) toast(translate('Not enabled for your account'), 'info');
      navigate('/', { replace: true });
    }
  }, [location.pathname, user?.role, user?.features]);
  // heartbeat device presence
  useEffect(() => { const t = setInterval(() => api.devices.heartbeat(navigator.platform || 'Web', 'web').catch(() => {}), 120000); return () => clearInterval(t); }, []);

  // Network handoff (native app origin hop): restore the audio queue and/or the
  // playing video exactly where the previous origin left off.
  const [handoffVideo, setHandoffVideo] = useState<any>(null);
  useEffect(() => {
    const h = takePendingHandoff();
    if (!h) return;
    if (h.player?.queue?.length) {
      const q = h.player.queue.slice();
      const idx = Math.min(Math.max(0, h.player.index || 0), q.length - 1);
      if (q[idx]) q[idx] = { ...q[idx], startAt: h.player.position || 0 };
      usePlayer.getState().playQueue(q, idx);
      // Synchronous, not a setTimeout: the player mounts on the next render, so
      // setting playing:false now means it never calls play() (no audible blip).
      if (!h.player.playing) usePlayer.getState().setPlaying(false);
    }
    if (h.video?.itemId) {
      const vid = h.video;
      const open = (attempt = 0): void => {
        api.media.item(vid.itemId)
          .then(it => setHandoffVideo({ ...it, positionTicks: Math.round((vid.position || 0) * 1e7), _resumePaused: vid.paused }))
          .catch(() => { if (attempt < 5) setTimeout(() => open(attempt + 1), 1500 * (attempt + 1)); });
      };
      open();
    }
  }, []);

  return (
    <>
    <a href="#main-content" className="skip-link">Skip to main content</a>
    <div className="aerie-app-shell flex overflow-hidden bg-ink-950">
      <Sidebar openerRef={mobileMenuButtonRef} backgroundRef={shellContentRef} />
      <div ref={shellContentRef} className="aerie-safe-top-frame flex-1 flex flex-col min-w-0 min-h-0">
        <Topbar mobileMenuButtonRef={mobileMenuButtonRef} />
        <main id="main-content" className="flex-1 overflow-y-auto" tabIndex={-1}>
          {/* Full-screen tools (the Craft editors) take the whole content area. */}
          <div className={fullBleed ? 'h-full p-2 lg:p-3' : 'max-w-[1400px] mx-auto px-4 lg:px-8 py-6'}>
            {/* Keyed by path: navigating away from a crashed page clears the error. */}
            <ErrorBoundary key={location.pathname}>
              <Suspense fallback={<PageLoader />}>
                <Outlet />
              </Suspense>
            </ErrorBoundary>
          </div>
        </main>
        <GlobalUploads />
        {current ? <GlobalAudioPlayer /> : <SpeakerBar />}
        <BottomTabBar />
      </div>
      <SearchOverlay />
      <Toaster />
      <ContinuityReceiver />
      <PushAgent />
      {handoffVideo && <VideoPlayer item={handoffVideo} onClose={() => setHandoffVideo(null)} onEpisodeSelect={setHandoffVideo} />}
    </div>
    </>
  );
}
