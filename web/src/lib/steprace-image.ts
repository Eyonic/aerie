// Client-side photo shrink before upload: phone cameras produce 4–12 MB files,
// the server keeps at most 1600 px anyway, so send that and save mobile data.
import { downscaleSize } from './steprace-game';

export interface PreparedImage { blob: Blob; width: number; height: number; previewUrl: string }

async function decode(file: Blob): Promise<{ source: CanvasImageSource; width: number; height: number; close: () => void }> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' } as ImageBitmapOptions);
      return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close?.() };
    } catch { /* fall through to <img> (older WebViews reject the options bag or HEIC) */ }
  }
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.decoding = 'async';
    await new Promise<void>((resolve, reject) => { image.onload = () => resolve(); image.onerror = () => reject(new Error('decode_failed')); image.src = url; });
    return { source: image, width: image.naturalWidth, height: image.naturalHeight, close: () => URL.revokeObjectURL(url) };
  } catch (error) { URL.revokeObjectURL(url); throw error; }
}

/**
 * Downscales to ≤ `max` px on the longest edge as JPEG. A file the browser
 * cannot decode (e.g. HEIC on desktop) or a canvas failure falls back to the
 * ORIGINAL file — the server re-encodes anyway — so capture never dead-ends.
 */
export async function prepareImage(file: File | Blob, max = 1600, quality = 0.86): Promise<PreparedImage> {
  const original = (): PreparedImage => ({ blob: file, width: 0, height: 0, previewUrl: URL.createObjectURL(file) });
  try {
    const decoded = await decode(file);
    try {
      const size = downscaleSize(decoded.width, decoded.height, max);
      // Small JPEGs go up untouched: re-encoding would only lose quality.
      if (!size.scaled && file.type === 'image/jpeg' && file.size < 1_500_000) return { ...original(), width: size.width, height: size.height };
      const canvas = document.createElement('canvas');
      canvas.width = size.width; canvas.height = size.height;
      const context = canvas.getContext('2d');
      if (!context) return original();
      context.drawImage(decoded.source, 0, 0, size.width, size.height);
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
      if (!blob || (blob.size >= file.size && !size.scaled)) return { ...original(), width: size.width, height: size.height };
      return { blob, width: size.width, height: size.height, previewUrl: URL.createObjectURL(blob) };
    } finally { decoded.close(); }
  } catch { return original(); }
}
