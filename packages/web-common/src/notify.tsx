import { useEffect, useState, useSyncExternalStore } from 'react';
import { BellRing, Volume2, VolumeX } from 'lucide-react';
import type { Api } from './api.js';
import { ActionButton, ic, Notice, toast } from './components.js';
import { useRealtime } from './live.js';

// ───────── Sound inside the app ─────────
// A short chime made on the fly (no sound file). Browsers allow sound only after the person has touched the page
// once, so the audio is unlocked on the first tap or key press.

type Tone = 'alert' | 'urgent' | 'success';
const NOTES: Record<Tone, number[]> = { alert: [880, 1175], urgent: [988, 1319, 988, 1319], success: [660, 990] };
const MUTE_KEY = 'tf.sound';
let ctx: AudioContext | null = null;
const muteListeners = new Set<() => void>();

const audio = () => {
  if (!ctx) {
    const C = window.AudioContext ?? (window as any).webkitAudioContext;
    if (!C) return null;
    ctx = new C();
  }
  return ctx;
};
if (typeof document !== 'undefined') {
  const unlock = () => { const a = audio(); if (a && a.state !== 'running') void a.resume().catch(() => undefined); };
  document.addEventListener('pointerdown', unlock, { capture: true });
  document.addEventListener('keydown', unlock, { capture: true });
}

export const soundOn = () => typeof localStorage === 'undefined' || localStorage.getItem(MUTE_KEY) !== 'off';
export function setSoundOn(on: boolean) {
  if (on) localStorage.removeItem(MUTE_KEY); else localStorage.setItem(MUTE_KEY, 'off');
  muteListeners.forEach((l) => l());
}
export function useSoundOn() {
  return useSyncExternalStore((l) => { muteListeners.add(l); return () => { muteListeners.delete(l); }; }, soundOn);
}

/** Plays a chime (unless muted) and vibrates on phones that support it. */
export function playSound(tone: Tone = 'alert', force = false) {
  if (!force && !soundOn()) return;
  if (tone !== 'success') navigator.vibrate?.(tone === 'urgent' ? [300, 120, 300, 120, 300] : [200, 100, 200]);
  const a = audio();
  if (!a) return;
  if (a.state !== 'running') void a.resume().catch(() => undefined);
  const t0 = a.currentTime + 0.02;
  NOTES[tone].forEach((f, i) => {
    const o = a.createOscillator();
    const g = a.createGain();
    o.type = 'sine';
    o.frequency.value = f;
    const s = t0 + i * 0.16;
    g.gain.setValueAtTime(0.0001, s);
    g.gain.exponentialRampToValueAtTime(0.35, s + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, s + 0.32);
    o.connect(g).connect(a.destination);
    o.start(s);
    o.stop(s + 0.34);
  });
}

// ───────── New notifications while the app is open ─────────

interface Note { id: string; kind: string; title: string; body: string }
const URGENT = /\.pending$|^alerts\.new$|^flagged\.new$/;

/**
 * When a notification for this person arrives over the live connection: chime (urgent kinds louder) and,
 * unless `toastFor` says no, show it. When the app is in the background the system notification does it instead.
 */
export function useNotifySound(api: Api, opts: { toastFor?: (kind: string) => boolean } = {}) {
  useRealtime(api.live, {
    live: async (d: { topic: string; id?: string; op?: string }) => {
      if (d.topic !== 'notifications' || d.op !== 'new' || !d.id || document.hidden) return;
      const n = await api.get<Note>(`/v1/me/notifications/${d.id}`).catch(() => null);
      if (!n) return;
      playSound(URGENT.test(n.kind) ? 'urgent' : 'alert');
      if (opts.toastFor?.(n.kind) ?? true) toast(n.body ? `${n.title}: ${n.body}` : n.title, 'info');
    },
  });
}

// ───────── System notifications (Web Push) on this device ─────────

export const pushSupported = () => typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent);
const installed = () => window.matchMedia?.('(display-mode: standalone)').matches || (navigator as any).standalone === true;

function b64urlToBytes(s: string): Uint8Array<ArrayBuffer> {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  const out = new Uint8Array(new ArrayBuffer(b.length));
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out;
}

/** 'on' | 'off' | 'denied' | 'unsupported' | 'unavailable' (no service worker, e.g. in development). */
export async function pushState(): Promise<string> {
  if (!pushSupported()) return 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  const reg = await navigator.serviceWorker.getRegistration();
  if (!reg) return 'unavailable';
  return (await reg.pushManager.getSubscription()) ? 'on' : 'off';
}

export async function enablePush(api: Api): Promise<void> {
  const { public_key } = await api.get<{ public_key: string | null }>('/v1/me/push/key');
  if (!public_key) throw new Error('إشعارات الهاتف غير مفعّلة على السيرفر بعد');
  if ((await Notification.requestPermission()) !== 'granted') throw new Error('لم يتم السماح بالإشعارات من إعدادات المتصفح');
  const reg = await navigator.serviceWorker.ready;
  const sub = (await reg.pushManager.getSubscription())
    ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64urlToBytes(public_key) }));
  const j = sub.toJSON();
  await api.post('/v1/me/push/subscribe', { endpoint: j.endpoint, keys: j.keys });
}

export async function disablePush(api: Api): Promise<void> {
  const sub = await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription();
  if (!sub) return;
  await api.post('/v1/me/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => undefined);
  await sub.unsubscribe();
}

/** Sound and device notifications in one card. `what` says what this person will be told about. */
export function NotifyPanel({ api, what }: { api: Api; what: string }) {
  const sound = useSoundOn();
  const [push, setPush] = useState('…');
  const refresh = () => pushState().then(setPush);
  useEffect(() => { void refresh(); }, []);
  const box = (on: boolean) => ({ width: 42, height: 42, borderRadius: 12, display: 'grid', placeItems: 'center', flex: 'none',
    background: on ? 'var(--ok-soft)' : 'var(--navy-soft)', color: on ? 'var(--ok)' : 'var(--navy)' }) as const;
  return (
    <div className="card stack">
      <div className="row">
        <span style={box(sound)}>{sound ? <Volume2 {...ic} /> : <VolumeX {...ic} />}</span>
        <div className="grow">
          <b>{sound ? 'صوت التنبيهات يعمل' : 'صوت التنبيهات مكتوم'}</b>
          <div className="muted small">نغمة قصيرة واهتزاز عند وصول تنبيه والتطبيق مفتوح أمامك.</div>
        </div>
        <div className="row" style={{ flexWrap: 'nowrap' }}>
          <button className="btn small ghost" onClick={() => playSound('urgent', true)}>تجربة</button>
          <button className="btn small" onClick={() => { setSoundOn(!sound); if (!sound) playSound('alert', true); }}>{sound ? 'كتم' : 'تشغيل'}</button>
        </div>
      </div>
      <div className="row">
        <span style={box(push === 'on')}><BellRing {...ic} /></span>
        <div className="grow">
          <b>{push === 'on' ? 'إشعارات هذا الجهاز مفعّلة' : 'إشعارات هذا الجهاز'}</b>
          <div className="muted small">تصلك {what} حتى والتطبيق مغلق، بصوت إشعارات الجهاز.</div>
        </div>
        {push === 'on' ? (
          <div className="row" style={{ flexWrap: 'nowrap' }}>
            <ActionButton className="btn small ghost" onClick={async () => { const r = await api.post<{ devices: number }>('/v1/me/push/test'); toast(`أُرسل إشعار تجريبي إلى ${r.devices} جهاز. أغلق التطبيق أو صغّره لتراه`, 'info'); }}>تجربة</ActionButton>
            <ActionButton className="btn small ghost" onClick={async () => { await disablePush(api); await refresh(); toast('تم إيقاف إشعارات هذا الجهاز', 'info'); }}>إيقاف</ActionButton>
          </div>
        ) : (push === 'off' || push === 'unavailable') ? (
          <ActionButton className="btn small brand" disabled={push === 'unavailable'} onClick={async () => { await enablePush(api); await refresh(); toast('تم تفعيل إشعارات هذا الجهاز'); }}>تفعيل</ActionButton>
        ) : null}
      </div>
      {push === 'unsupported' && (isIos() && !installed()
        ? <Notice>على آيفون: اضغط زر المشاركة ثم «إضافة إلى الشاشة الرئيسية»، وافتح التطبيق من أيقونته، ثم فعّل الإشعارات من هنا (يحتاج iOS 16.4 أو أحدث).</Notice>
        : <Notice>هذا المتصفح لا يدعم إشعارات الجهاز. استخدم Chrome أو Edge أو Safari حديثاً.</Notice>)}
      {push === 'unavailable' && <Notice>الإشعارات تعمل من النسخة المنشورة على السيرفر، وليس من نسخة التطوير.</Notice>}
      {push === 'denied' && <Notice kind="warn">الإشعارات محظورة لهذا التطبيق. افتح إعدادات الموقع في المتصفح (أيقونة القفل بجانب العنوان) واسمح بالإشعارات، ثم ارجع هنا.</Notice>}
      <p className="muted small" style={{ margin: 0 }}>إذا كان الجهاز على الوضع الصامت أو «عدم الإزعاج» فلن يصدر صوت.</p>
    </div>
  );
}
