export async function uploadFetch(url: string, options: RequestInit, signal: AbortSignal): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      const response = await fetch(url, { ...options, signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) });
      if (attempt === 3 || ![408, 429, 500, 502, 503, 504].includes(response.status)) return response;
      await response.body?.cancel();
    } catch (error) { if (signal.aborted || attempt === 3) throw error; }
    await new Promise<void>((resolve, reject) => {
      const abort = () => { clearTimeout(timer); reject(signal.reason || new DOMException('Cancelled', 'AbortError')); };
      const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, 500 * 2 ** attempt);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
  }
}

export function checkedUploadOffset(value: unknown, previous: number, size: number): number {
  const next = Number(value);
  if (!Number.isSafeInteger(next) || next < previous || next > size) throw new Error('Invalid upload offset. Retry to reconcile the upload.');
  return next;
}
