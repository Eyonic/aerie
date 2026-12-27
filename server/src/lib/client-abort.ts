// A viewer closing a tab or seeking in a video aborts its response mid-stream.
// That is normal traffic, not a server fault: callers log it as one quiet line
// (or not at all) instead of a stack trace.
const CLIENT_ABORT_CODES = new Set(['ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET', 'EPIPE', 'ECONNABORTED', 'ERR_STREAM_DESTROYED', 'ABORT_ERR']);

export function isClientAbort(error: unknown): boolean {
  const e = error as { code?: unknown; name?: unknown; message?: unknown } | null;
  if (!e) return false;
  return CLIENT_ABORT_CODES.has(String(e.code || '')) || e.name === 'AbortError'
    || e.message === 'aborted' || e.message === 'Premature close';
}
