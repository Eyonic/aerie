import React from 'react';
import { Icon } from '../lib/icons';

// After a redeploy the hashed lazy chunks of the previous build are gone, so
// the first navigation in an already-open tab rejects its dynamic import.
const CHUNK_ERROR = /Failed to fetch dynamically imported module|ChunkLoadError|Loading (CSS )?chunk|Importing a module script failed|error loading dynamically imported module/i;
const RELOAD_KEY = 'aerie_chunk_reload';
const RELOAD_WINDOW_MS = 60_000;

export function isChunkLoadError(error: unknown) {
  const e = error as { name?: string; message?: string } | null;
  return CHUNK_ERROR.test(`${e?.name || ''} ${e?.message || ''}`);
}

// One automatic reload picks up the new build; the timestamp stops a reload
// loop when the chunk is really missing (or storage is unavailable).
export function reloadOnceForChunkError(error: unknown, reload: () => void = () => window.location.reload()) {
  if (!isChunkLoadError(error) || navigator.onLine === false) return false; // offline a reload only makes it worse
  try {
    const last = Number(sessionStorage.getItem(RELOAD_KEY) || 0);
    if (last && Date.now() - last < RELOAD_WINDOW_MS) return false;
    sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
  } catch { return false; }
  reload();
  return true;
}

type Props = { children: React.ReactNode; variant?: 'page' | 'root' };
type State = { error: unknown; reloading: boolean; offline: boolean };

export class ErrorBoundary extends React.Component<Props, State> {
  state: State = { error: null, reloading: false, offline: false };
  static getDerivedStateFromError(error: unknown): Partial<State> { return { error, offline: isChunkLoadError(error) && navigator.onLine === false }; }
  // A page that could not load without a connection loads by itself once it is back.
  private onOnline = () => { if (this.state.offline) window.location.reload(); };
  componentDidMount() { window.addEventListener('online', this.onOnline); }
  componentWillUnmount() { window.removeEventListener('online', this.onOnline); }
  componentDidCatch(error: unknown) {
    console.error('[aerie] render error', error);
    if (reloadOnceForChunkError(error)) this.setState({ reloading: true });
  }
  render() {
    const { error, reloading, offline } = this.state;
    if (!error) return this.props.children;
    const root = this.props.variant === 'root';
    const stale = isChunkLoadError(error);
    return (
      <div role="alert" className={root ? 'min-h-screen grid place-items-center p-6 bg-ink-950' : 'grid place-items-center py-16 px-2'}>
        <div className="card p-6 max-w-md w-full text-center">
          <div className="w-14 h-14 mx-auto rounded-2xl bg-accent-amber/10 border border-accent-amber/20 grid place-items-center text-accent-amber mb-4">
            <Icon.Warning size={26} />
          </div>
          <h2 className="text-white font-semibold text-lg">{reloading ? 'Updating Aerie…' : offline ? 'You are offline' : 'Something went wrong'}</h2>
          <p className="muted text-sm mt-1">{offline
            ? 'This page is not on this device yet. It opens by itself when you are connected again.'
            : stale
            ? 'Aerie was updated while this tab was open. Reload to get the new version.'
            : 'This page hit an unexpected error. Reloading usually fixes it.'}</p>
          {!reloading && (
            <div className="mt-5 flex justify-center gap-2">
              <button type="button" className="btn-primary" onClick={() => window.location.reload()}>Reload</button>
              {/* Full navigation, not router state: the router itself may be what broke. */}
              <a className="btn-secondary" href="/">Go home</a>
            </div>
          )}
        </div>
      </div>
    );
  }
}
