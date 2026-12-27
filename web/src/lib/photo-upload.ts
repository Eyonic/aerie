// Formats the server can decode but no browser can draw; the lightbox asks for a transcoded preview.
export function needsPhotoPreview(path: string): boolean {
  return /\.(tiff|heic|heif)$/i.test(path);
}

const REASONS: Record<string, string> = {
  unsupported_image_format: 'this image format cannot be decoded by the server — export it as JPEG and try again',
  invalid_image: 'the file is not a readable image',
  not_a_photo: 'only images can be added to Photos — upload videos in Files',
  bad_path: 'the file name is not allowed',
  storage_quota_exceeded: 'not enough storage space left',
  storage_device_full: 'the server is out of disk space',
  unsupported_file_type: 'this file type is blocked by the administrator',
  request_too_large: 'the file is too large',
  file_too_large: 'the file is too large',
  upload_failed: 'the connection was interrupted',
};

/** The upload XHR rejects with the raw response body; turn it into a sentence. */
export function photoUploadFailureReason(error: unknown): string {
  const raw = String((error as { message?: unknown } | null)?.message ?? error ?? '');
  let code = raw;
  try { const parsed = JSON.parse(raw); if (parsed && typeof parsed.error === 'string') code = parsed.error; } catch { /* not JSON */ }
  if (REASONS[code]) return REASONS[code];
  return /^[a-z][a-z0-9_]{1,60}$/i.test(code) ? code.replace(/_/g, ' ') : 'the upload failed';
}

export function photoUploadSummary(added: number, failures: { name: string; reason: string }[]): { title: string; tone: 'success' | 'error' | 'warning'; detail: string } {
  const addedText = `${added} photo${added === 1 ? '' : 's'} added`;
  if (!failures.length) return { title: 'Upload complete', tone: 'success', detail: `${addedText}.` };
  const shown = failures.slice(0, 3).map(f => `${f.name}: ${f.reason}`).join('; ');
  const more = failures.length > 3 ? `; and ${failures.length - 3} more` : '';
  return {
    title: added ? `${failures.length} of ${added + failures.length} uploads failed` : 'Upload failed',
    tone: added ? 'warning' : 'error',
    detail: `${added ? `${addedText}. ` : ''}${shown}${more}.`,
  };
}
