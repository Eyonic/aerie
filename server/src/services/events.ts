// Per-user server-sent-events bus. Powers live notifications: when a job (image,
// music, backup, upload) finishes, connected clients get an instant push instead
// of polling. Lightweight in-process registry keyed by user id.
import type { Response } from 'express';

const clients = new Map<number, Set<Response>>();
// Which login session opened each stream, so revoking that session (logout,
// "sign out others", password change, deactivation) also ends its live stream.
const streamSessions = new WeakMap<Response, string>();
// Combined streams (/api/events/stream) also carry device-fabric events, so
// notification frames on them are named to let the client tell the kinds apart.
const multiplexed = new WeakSet<Response>();

const MAX_STREAMS_PER_USER = 5;

// Over the cap the NEWEST stream is refused (the route answers 204, which makes
// EventSource stop reconnecting). Evicting the oldest instead made six or more
// clients knock each other off in an endless reconnect loop.
export function streamCapReached(userId: number): boolean {
  return (clients.get(userId)?.size || 0) >= MAX_STREAMS_PER_USER;
}

export function subscribe(userId: number, res: Response, sessionId?: string, multiplex = false): () => void {
  let set = clients.get(userId);
  if (!set) { set = new Set(); clients.set(userId, set); }
  set.add(res);
  if (sessionId) streamSessions.set(res, sessionId);
  if (multiplex) multiplexed.add(res);
  return () => {
    const s = clients.get(userId);
    if (s) { s.delete(res); if (s.size === 0) clients.delete(userId); }
  };
}

export function emit(userId: number, event: any): void {
  const set = clients.get(userId);
  if (!set || set.size === 0) return;
  const line = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of set) { try { res.write(multiplexed.has(res) ? `event: notification\n${line}` : line); } catch { /* dropped */ } }
}

/**
 * End a user's streams after their sessions were revoked. `onlySessionId` ends
 * just that session's streams; otherwise every stream except the ones opened by
 * `exceptSessionId` (the caller's own surviving session) is ended.
 */
export function closeStreams(userId: number, exceptSessionId?: string, onlySessionId?: string): number {
  const set = clients.get(userId);
  if (!set) return 0;
  let closed = 0;
  for (const res of [...set]) {
    const sessionId = streamSessions.get(res);
    if (onlySessionId ? sessionId !== onlySessionId : !!exceptSessionId && sessionId === exceptSessionId) continue;
    set.delete(res);
    closed += 1;
    try { if (!res.writableEnded) res.end(); } catch { /* already disconnected */ }
  }
  if (set.size === 0) clients.delete(userId);
  return closed;
}

export function connectionCount(): number {
  let n = 0; for (const s of clients.values()) n += s.size; return n;
}

/**
 * End every long-lived notification response before HTTP shutdown waits for
 * active connections. EventSource clients reconnect to the replacement
 * process; leaving these responses open would otherwise consume the whole
 * container stop deadline.
 */
export function closeAllStreams(): number {
  const responses = [...clients.values()].flatMap(set => [...set]);
  clients.clear();
  for (const res of responses) {
    try { if (!res.writableEnded) res.end(); } catch { /* already disconnected */ }
  }
  return responses.length;
}
