// Client-side photo compression for student photos (2026-12-04, item 6).
// Photos are stored as data URLs on the student record (the school-logo
// precedent); the DB column caps the value at 300000 chars, so the
// browser compresses to <=200KB binary first. Output is always JPEG
// (student photos have no transparency). HEIC (the iPhone default)
// cannot be decoded by browsers and is rejected with a plain message —
// iOS Safari usually converts to JPEG when a photo is picked, but a
// HEIC file picked from Files stays HEIC.
export const PHOTO_ACCEPT = 'image/jpeg,image/png,image/webp';
export const PHOTO_MAX_BYTES = 200 * 1024;
/** Long edge of the stored photo, in pixels. */
export const PHOTO_MAX_EDGE = 512;

function canvasToBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Could not process this photo.'))),
      'image/jpeg',
      quality,
    );
  });
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Could not read this photo.'));
    reader.readAsDataURL(blob);
  });
}

/** Compress an image file to a JPEG data URL of at most PHOTO_MAX_BYTES.
 * Throws a plain-language Error for unusable files (wrong type, HEIC,
 * or still too large after compression). */
export async function compressPhoto(file: File): Promise<string> {
  if (!/^image\/(jpeg|png|webp)$/.test(file.type)) {
    throw new Error('Use a JPEG, PNG or WebP photo.');
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error("This photo format can't be used — please pick a JPEG or PNG.");
  }
  try {
    const scale = Math.min(1, PHOTO_MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Photos are not supported in this browser.');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.85, 0.7, 0.55]) {
      const blob = await canvasToBlob(canvas, quality);
      if (blob.size <= PHOTO_MAX_BYTES) return blobToDataUrl(blob);
    }
    // Still too big: halve the dimensions once more and retry.
    const small = document.createElement('canvas');
    small.width = Math.max(1, Math.round(canvas.width / 2));
    small.height = Math.max(1, Math.round(canvas.height / 2));
    const sctx = small.getContext('2d');
    if (!sctx) throw new Error('Photos are not supported in this browser.');
    sctx.fillStyle = '#ffffff';
    sctx.fillRect(0, 0, small.width, small.height);
    sctx.drawImage(canvas, 0, 0, small.width, small.height);
    const blob = await canvasToBlob(small, 0.6);
    if (blob.size <= PHOTO_MAX_BYTES) return blobToDataUrl(blob);
    throw new Error('This photo is too large even after compression — try a smaller photo.');
  } finally {
    bitmap.close();
  }
}
