import { describe, expect, it } from 'vitest';
import { needsPhotoPreview, photoUploadFailureReason, photoUploadSummary } from '../src/lib/photo-upload';

describe('photo upload feedback', () => {
  it('turns raw server responses into sentences instead of JSON', () => {
    expect(photoUploadFailureReason(new Error('{"error":"unsupported_image_format"}'))).toMatch(/JPEG/);
    expect(photoUploadFailureReason(new Error('{"error":"not_a_photo"}'))).toMatch(/only images/);
    expect(photoUploadFailureReason(new Error('upload_failed'))).toMatch(/interrupted/);
    expect(photoUploadFailureReason(new Error('{"error":"some_new_code"}'))).toBe('some new code');
    expect(photoUploadFailureReason(new Error('<html>502 Bad Gateway</html>'))).toBe('the upload failed');
    expect(photoUploadFailureReason(undefined)).toBe('the upload failed');
  });

  it('reports partial success with the failed file names', () => {
    expect(photoUploadSummary(2, [])).toEqual({ title: 'Upload complete', tone: 'success', detail: '2 photos added.' });
    const partial = photoUploadSummary(1, [{ name: 'IMG_1.heic', reason: 'nope' }]);
    expect(partial.tone).toBe('warning');
    expect(partial.title).toBe('1 of 2 uploads failed');
    expect(partial.detail).toBe('1 photo added. IMG_1.heic: nope.');
    const none = photoUploadSummary(0, Array.from({ length: 5 }, (_, i) => ({ name: `f${i}.bmp`, reason: 'bad' })));
    expect(none.tone).toBe('error');
    expect(none.detail).toContain('and 2 more');
    expect(none.detail).not.toContain('f3.bmp');
  });

  it('asks for a transcoded preview only for formats browsers cannot draw', () => {
    expect(needsPhotoPreview('Photos/2026/01/scan.TIFF')).toBe(true);
    expect(needsPhotoPreview('Photos/2026/01/a.heic')).toBe(true);
    expect(needsPhotoPreview('Photos/2026/01/a.HEIF')).toBe(true);
    expect(needsPhotoPreview('Photos/2026/01/a.jpg')).toBe(false);
    expect(needsPhotoPreview('Photos/2026/01/a.avif')).toBe(false);
  });
});
