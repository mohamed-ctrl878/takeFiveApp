import { useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';
import { Camera as CameraIcon, CameraOff, Flashlight, ImageUp, ScanLine } from 'lucide-react';
import { ic } from './components.js';
import { playSound } from './notify.js';

/**
 * Every way a cashier device reads a code, at once:
 *  • the camera (BarcodeDetector where available, jsQR otherwise), with the torch where the camera has one;
 *  • a hardware reader that types like a keyboard: USB or Bluetooth scanners, and the built-in reader of rugged handhelds
 *    (keyboard / "keystroke" output). It needs no field in focus;
 *  • a photo of the code, for a device whose live camera does not open.
 * Typing or pasting the code stays with each screen's own form. The camera can be turned off on devices that use a
 * hardware reader only; the choice is kept on the device.
 */

const CAMERA_KEY = 'tf.scan.camera';
/** Keys of one scan arrive within this many ms of each other; a person types slower. */
const BURST_GAP_MS = 80;
const MIN_LEN = 6;

/**
 * The character a reader meant by a key. A reader sends key positions, so on an Arabic keyboard layout `key` is an Arabic
 * letter: the position (`code`) gives the Latin character back. Codes are base64url with dots, so letters, digits, - _ . are enough.
 */
export function readerChar(e: Pick<KeyboardEvent, 'key' | 'code' | 'shiftKey'> & { caps?: boolean }): string | null {
  if (e.key.length === 1 && e.key.charCodeAt(0) >= 0x20 && e.key.charCodeAt(0) < 0x7f) return e.key;
  const m = /^Key([A-Z])$/.exec(e.code);
  if (m) { const l = m[1]!; return (e.shiftKey !== !!e.caps) ? l : l.toLowerCase(); }
  const d = /^(?:Digit|Numpad)([0-9])$/.exec(e.code);
  if (d) return d[1]!;
  const map: Record<string, [string, string]> = {
    Minus: ['-', '_'], NumpadSubtract: ['-', '-'], Period: ['.', '>'], NumpadDecimal: ['.', '.'], Equal: ['=', '+'], NumpadAdd: ['+', '+'],
    Slash: ['/', '?'], NumpadDivide: ['/', '/'], Semicolon: [';', ':'], Comma: [',', '<'], Space: [' ', ' '],
  };
  const p = map[e.code];
  return p ? p[e.shiftKey ? 1 : 0] : null;
}

const editable = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  return !!el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));
};

/** Codes from a reader that types like a keyboard: a fast burst of keys ended by Enter or Tab, outside any field. */
export function useHardwareReader(onCode: (text: string) => void, paused: boolean) {
  const cb = useRef(onCode);
  cb.current = onCode;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    let buf = '';
    let lastAt = 0;
    const onKey = (e: KeyboardEvent) => {
      if (editable(e.target) || e.ctrlKey || e.altKey || e.metaKey) return;
      const now = performance.now();
      if (now - lastAt > BURST_GAP_MS) buf = '';
      lastAt = now;
      if (e.key === 'Enter' || e.key === 'Tab') {
        if (buf.length >= MIN_LEN) {
          e.preventDefault();
          const text = buf;
          buf = '';
          setSeen(true);
          if (!pausedRef.current) { playSound('success'); navigator.vibrate?.(60); cb.current(text); }
        }
        buf = '';
        return;
      }
      const ch = readerChar({ key: e.key, code: e.code, shiftKey: e.shiftKey, caps: e.getModifierState?.('CapsLock') });
      if (ch === null) return; // Shift and other modifiers come between the characters
      if (buf.length) e.preventDefault(); // the burst is a scan: keep it from typing into the page
      buf += ch;
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  return seen;
}

/** The first QR code in a still image, or null. */
export async function decodeImage(file: Blob): Promise<string | null> {
  const bmp = await createImageBitmap(file);
  try {
    const Detector = (window as any).BarcodeDetector;
    if (Detector) {
      const codes = await new Detector({ formats: ['qr_code'] }).detect(bmp).catch(() => []);
      if (codes[0]?.rawValue) return codes[0].rawValue;
    }
    const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    ctx.drawImage(bmp, 0, 0, w, h);
    return jsQR(ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'attemptBoth' })?.data ?? null;
  } finally { bmp.close(); }
}

const cameraWanted = () => { try { return localStorage.getItem(CAMERA_KEY) !== 'off'; } catch { return true; } };

/** The cashier's code reader: camera, hardware reader and photo together (see above). */
export function Camera({ onCode, paused, hint = 'وجّه الكاميرا إلى رمز الهاتف أو الكارت' }: { onCode: (text: string) => void; paused: boolean; hint?: string }) {
  const video = useRef<HTMLVideoElement>(null);
  const track = useRef<MediaStreamTrack | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [on, setOn] = useState(cameraWanted);
  const [torch, setTorch] = useState<null | boolean>(null); // null: this camera has no torch
  const [photoMsg, setPhotoMsg] = useState<string | null>(null);
  const cb = useRef(onCode);
  cb.current = onCode;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const reader = useHardwareReader(onCode, paused);

  useEffect(() => {
    if (!on) return;
    setError(null);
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
            const w = 640, h = Math.round((v.videoHeight / v.videoWidth) * 640) || 640;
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

    navigator.mediaDevices?.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false })
      .then((s) => {
        if (stopped) { s.getTracks().forEach((t) => t.stop()); return; }
        stream = s;
        const t = s.getVideoTracks()[0] ?? null;
        track.current = t;
        const caps = (t as any)?.getCapabilities?.() ?? {};
        setTorch(caps.torch ? false : null);
        // Keep focusing while the phone moves, where the camera allows it.
        if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
          void t!.applyConstraints({ advanced: [{ focusMode: 'continuous' } as any] }).catch(() => undefined);
        }
        if (video.current) { video.current.srcObject = s; video.current.play().catch(() => undefined); }
        void loop();
      })
      .catch(() => setError('تعذّر فتح الكاميرا. اسمح بالوصول إلى الكاميرا، أو استخدم قارئاً خارجياً أو صورة الرمز أو الإدخال اليدوي.'));
    return () => { stopped = true; cancelAnimationFrame(raf); stream?.getTracks().forEach((t) => t.stop()); track.current = null; setTorch(null); };
  }, [on]);

  const switchCamera = () => {
    const next = !on;
    try { localStorage.setItem(CAMERA_KEY, next ? 'on' : 'off'); } catch { /* private mode */ }
    setOn(next);
  };
  const switchTorch = async () => {
    if (!track.current || torch === null) return;
    try { await track.current.applyConstraints({ advanced: [{ torch: !torch } as any] }); setTorch(!torch); } catch { setTorch(null); }
  };
  const fromPhoto = async (file: File | undefined) => {
    if (!file) return;
    setPhotoMsg(null);
    try {
      const text = await decodeImage(file);
      if (!text) { setPhotoMsg('لم يُعثر على رمز في الصورة. صوّر الرمز قريباً وواضحاً.'); return; }
      if (!pausedRef.current) { navigator.vibrate?.(60); cb.current(text); }
    } catch { setPhotoMsg('تعذّرت قراءة الصورة.'); }
  };

  return (
    <div className="stack" style={{ gap: '.5rem' }}>
      {on ? (
        <div className="camera"><video ref={video} playsInline muted /><div className="frame" />{!paused && !error && <div className="scanline" />}<div className="hint">{paused ? 'جارٍ التحقق…' : hint}</div></div>
      ) : (
        <div className="card tight" data-testid="reader-ready" style={{ textAlign: 'center' }}>
          <ScanLine {...ic} />
          <div><b>{paused ? 'جارٍ التحقق…' : 'جاهز للقارئ: امسح الرمز بالقارئ الخارجي'}</b></div>
          <div className="muted small">الكاميرا متوقفة على هذا الجهاز.</div>
        </div>
      )}
      {error && on && <div className="alert warn">{error}</div>}
      {photoMsg && <div className="alert warn">{photoMsg}</div>}
      <div className="row" style={{ gap: '.4rem', flexWrap: 'wrap' }}>
        <button type="button" className="btn small ghost" onClick={switchCamera}>
          {on ? <><CameraOff {...ic} />إيقاف الكاميرا (قارئ خارجي فقط)</> : <><CameraIcon {...ic} />تشغيل الكاميرا</>}
        </button>
        {on && torch !== null && (
          <button type="button" className="btn small ghost" aria-pressed={torch} onClick={() => void switchTorch()}><Flashlight {...ic} />{torch ? 'إطفاء الكشاف' : 'الكشاف'}</button>
        )}
        <label className="btn small ghost">
          <ImageUp {...ic} />مسح من صورة
          <input type="file" accept="image/*" capture="environment" hidden onChange={(e) => { void fromPhoto(e.target.files?.[0]); e.target.value = ''; }} />
        </label>
      </div>
      <div className="muted small">{reader ? 'القارئ الخارجي متصل ويعمل.' : 'يعمل أيضاً مع قارئ خارجي (USB أو بلوتوث) أو القارئ المدمج في الجهاز، بدون أي إعداد.'}</div>
    </div>
  );
}
