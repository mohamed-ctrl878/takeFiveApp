/**
 * Shrinks a phone photo before upload: camera images are often 3–12 MB and may carry EXIF rotation.
 * Output: JPEG, longest side <= maxDim. Falls back to the original file if the browser cannot decode it.
 */
export async function compressImage(file: File, maxDim = 1600, quality = 0.82): Promise<Blob> {
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' } as ImageBitmapOptions);
    const scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
    const w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    canvas.getContext('2d')!.drawImage(bmp, 0, 0, w, h);
    bmp.close();
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', quality));
    if (blob && blob.size > 0) return blob;
  } catch { /* undecodable here (e.g. HEIC on some browsers): send as-is */ }
  return file;
}
