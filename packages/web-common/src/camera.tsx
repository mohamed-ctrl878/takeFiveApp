import { useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';

/** Continuous QR scanner: BarcodeDetector where available, jsQR otherwise. */
export function Camera({ onCode, paused, hint = 'وجّه الكاميرا إلى رمز الهاتف أو الكارت' }: { onCode: (text: string) => void; paused: boolean; hint?: string }) {
  const video = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState<string | null>(null);
  const cb = useRef(onCode);
  cb.current = onCode;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  useEffect(() => {
    let stream: MediaStream | undefined;
    let raf = 0;
    let stopped = false;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    const Detector = (window as any).BarcodeDetector;
    const detector = Detector ? new Detector({ formats: ['qr_code'] }) : null;
    let last = '';
    let lastAt = 0;

    const loop = async () => {
      if (stopped) return;
      const v = video.current;
      if (v && v.readyState >= 2 && !pausedRef.current) {
        let text: string | null = null;
        try {
          if (detector) {
            const codes = await detector.detect(v);
            text = codes[0]?.rawValue ?? null;
          } else {
            const w = 480, h = Math.round((v.videoHeight / v.videoWidth) * 480) || 480;
            canvas.width = w; canvas.height = h;
            ctx.drawImage(v, 0, 0, w, h);
            text = jsQR(ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'dontInvert' })?.data ?? null;
          }
        } catch { /* frame not ready */ }
        if (text && (text !== last || Date.now() - lastAt > 3000)) {
          last = text; lastAt = Date.now();
          navigator.vibrate?.(60);
          cb.current(text);
        }
      }
      raf = requestAnimationFrame(() => void loop());
    };

    navigator.mediaDevices?.getUserMedia({ video: { facingMode: 'environment' }, audio: false })
      .then((s) => {
        stream = s;
        if (video.current) { video.current.srcObject = s; video.current.play().catch(() => undefined); }
        void loop();
      })
      .catch(() => setError('تعذّر فتح الكاميرا. اسمح بالوصول إلى الكاميرا، أو أدخل الرمز يدوياً.'));
    return () => { stopped = true; cancelAnimationFrame(raf); stream?.getTracks().forEach((t) => t.stop()); };
  }, []);

  return (
    <div>
      <div className="camera"><video ref={video} playsInline muted /><div className="frame" />{!paused && !error && <div className="scanline" />}<div className="hint">{paused ? 'جارٍ التحقق…' : hint}</div></div>
      {error && <div className="alert warn">{error}</div>}
    </div>
  );
}
