import { ApiError } from './api.js';

/** The server refuses uploads over 10 MB; a shrunk photo is far below that. */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
/** A shrunk photo above this is shrunk again, smaller. */
const TARGET_BYTES = 2 * 1024 * 1024;

type Decoded = { source: CanvasImageSource; width: number; height: number; close: () => void };

/** Decodes a photo, trying the ways older phones support too. Null when this browser cannot read it (e.g. HEIC). */
async function decode(file: Blob): Promise<Decoded | null> {
  for (const opts of [{ imageOrientation: 'from-image' } as ImageBitmapOptions, undefined]) {
    try {
      if (typeof createImageBitmap !== 'function') break;
      const b = await (opts ? createImageBitmap(file, opts) : createImageBitmap(file));
      return { source: b, width: b.width, height: b.height, close: () => b.close() };
    } catch { /* this browser refuses the option or the bitmap: try the next way */ }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return { source: img, width: img.naturalWidth, height: img.naturalHeight, close: () => undefined };
  } catch {
    return null;
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}

async function encode(d: Decoded, maxDim: number, quality: number): Promise<Blob | null> {
  const scale = Math.min(1, maxDim / Math.max(d.width, d.height));
  const w = Math.max(1, Math.round(d.width * scale)), h = Math.max(1, Math.round(d.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(d.source, 0, 0, w, h);
  const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', quality));
  canvas.width = canvas.height = 0; // frees the memory at once on phones
  return blob && blob.size > 0 ? blob : null;
}

/**
 * Shrinks a phone photo before upload: camera images are often 3–12 MB and may carry EXIF rotation.
 * Output: JPEG, longest side <= maxDim, normally well under 2 MB. If this browser cannot read the photo it is sent
 * as it is; a photo that would still be over the server's limit is refused here with FILE_TOO_LARGE.
 */
export async function compressImage(file: File | Blob, maxDim = 1600, quality = 0.82): Promise<Blob> {
  const d = await decode(file);
  if (d) {
    try {
      let out: Blob | null = null;
      for (const [dim, q] of [[maxDim, quality], [1280, 0.75], [1024, 0.7]] as const) {
        out = await encode(d, dim, q);
        if (out && out.size <= TARGET_BYTES) break;
      }
      if (out && out.size <= MAX_UPLOAD_BYTES) return out;
    } catch { /* fall back to the original below */ } finally { d.close(); }
  }
  if (file.size > MAX_UPLOAD_BYTES) throw new ApiError('FILE_TOO_LARGE', 0, {});
  return file;
}
