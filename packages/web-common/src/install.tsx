import { useEffect, useState, useSyncExternalStore } from 'react';
import { Download, Share, X } from 'lucide-react';
import { ic } from './components.js';

/**
 * "Install the app" banner. Android/desktop Chrome: uses the beforeinstallprompt event (captured at import time,
 * because it can fire before React mounts). iOS Safari has no prompt: show Share → Add to Home Screen.
 */
type BIP = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }> };
let deferred: BIP | null = null;
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());
if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferred = e as BIP; emit(); });
  window.addEventListener('appinstalled', () => { deferred = null; emit(); });
}

const DISMISS_KEY = 'tf.install.dismissed';
const isStandalone = () => window.matchMedia?.('(display-mode: standalone)').matches || (navigator as any).standalone === true;
const isIos = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

export function InstallBanner() {
  const prompt = useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => deferred);
  const [hidden, setHidden] = useState(() => Number(localStorage.getItem(DISMISS_KEY) ?? 0) > Date.now());
  const [standalone, setStandalone] = useState(isStandalone);
  useEffect(() => {
    const m = window.matchMedia?.('(display-mode: standalone)');
    const on = () => setStandalone(isStandalone());
    m?.addEventListener?.('change', on);
    return () => m?.removeEventListener?.('change', on);
  }, []);
  if (standalone || hidden) return null;
  const ios = isIos() && !prompt;
  if (!prompt && !ios) return null;
  const dismiss = () => { localStorage.setItem(DISMISS_KEY, String(Date.now() + 7 * 864e5)); setHidden(true); };
  return (
    <div className="install-banner" role="dialog" aria-label="تثبيت التطبيق">
      <img src="/pwa-192.png" alt="" width={44} height={44} />
      <div className="grow">
        <b>ثبّت التطبيق على هاتفك</b>
        {ios
          ? <div className="small">اضغط زر المشاركة <Share {...ic} style={{ verticalAlign: 'middle', width: 16, height: 16 }} /> ثم «إضافة إلى الشاشة الرئيسية».</div>
          : <div className="small">يفتح أسرع ويعمل حتى عند ضعف الإنترنت.</div>}
      </div>
      {!ios && <button className="btn brand small" onClick={async () => { await prompt!.prompt(); await prompt!.userChoice; deferred = null; emit(); }}><Download {...ic} />تثبيت</button>}
      <button className="btn ghost small icon" aria-label="إغلاق" onClick={dismiss}><X {...ic} /></button>
    </div>
  );
}
