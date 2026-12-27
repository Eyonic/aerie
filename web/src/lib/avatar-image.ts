const SIDE = 512;

/** Centre-crop and shrink a picked photo in the browser, so a huge camera photo uploads
 *  fast and stays inside the server's limits. The original is kept when it cannot be decoded. */
export async function prepareAvatar(file: File): Promise<File> {
  if (typeof createImageBitmap !== 'function') return file;
  let bitmap: ImageBitmap | undefined;
  try {
    bitmap = await createImageBitmap(file);
    const crop = Math.min(bitmap.width, bitmap.height);
    const side = Math.min(SIDE, crop);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = side;
    const context = canvas.getContext('2d');
    if (!context || !side) return file;
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, (bitmap.width - crop) / 2, (bitmap.height - crop) / 2, crop, crop, 0, 0, side, side);
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/webp', 0.92));
    return blob ? new File([blob], 'avatar', { type: blob.type }) : file;
  } catch { return file; } finally { bitmap?.close(); }
}
