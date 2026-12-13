import { createApi, idbKv, type MemberType } from '@tf/web-common';
import { generateDeviceKeyPair, signBytes, createQr } from '@tf/qr-protocol';

export const api = createApi({ storageKey: 'tf.driver.tokens' });
const kv = idbKv('tf-driver');

export interface DeviceKey { kid: string; privateKey: CryptoKey; userId: string }

export const keystore = {
  get: () => kv.get<DeviceKey>('device'),
  /** Generates a non-extractable P-256 key; only the public JWK leaves the phone. */
  async create(userId: string) {
    const { privateKey, publicJwk } = await generateDeviceKeyPair();
    const bytes = new Uint8Array(9);
    crypto.getRandomValues(bytes);
    const kid = 'k' + [...bytes].map((b) => b.toString(36)).join('').slice(0, 15);
    await kv.set('device', { kid, privateKey, userId } satisfies DeviceKey);
    return { kid, publicJwk };
  },
  clear: () => kv.del('device'),
};

/** server_time - local_time, measured at startup; QR timestamps use corrected time (doc 05 §4.4). */
let offsetMs = Number(localStorage.getItem('tf.driver.offset') ?? 0);
export async function syncClock() {
  try {
    const t0 = Date.now();
    const r = await api.get<{ server_time: string }>('/v1/driver/server-time');
    const t1 = Date.now();
    offsetMs = Date.parse(r.server_time) - (t0 + t1) / 2;
    localStorage.setItem('tf.driver.offset', String(offsetMs));
  } catch { /* offline: keep the last known offset */ }
}
export const nowSec = () => (Date.now() + offsetMs) / 1000;

export async function makeQr(key: DeviceKey) {
  return createQr(key.privateKey, { memberId: key.userId, kid: key.kid, nowSec: nowSec() });
}

export async function signText(key: DeviceKey, text: string) {
  return signBytes(key.privateKey, new Uint8Array(new TextEncoder().encode(text)));
}

export interface Me {
  id: string; name: string; phone: string; status: string; member_type: MemberType | null; plate: string | null;
  verification_status: 'pending' | 'approved' | 'rejected' | 'suspended' | null; reject_reason: string | null;
  vehicle_class_name: string | null; rest_name: string;
  devices: { id: string; kid: string; status: 'pending' | 'active' | 'revoked' }[];
}

// ───────── Web Push ─────────
export const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

function b64urlToBytes(s: string): Uint8Array<ArrayBuffer> {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  const out = new Uint8Array(new ArrayBuffer(b.length));
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out;
}

/** 'on' | 'off' | 'denied' | 'unsupported' | 'unavailable' (server has no VAPID keys or no service worker yet). */
export async function pushState(): Promise<string> {
  if (!pushSupported()) return 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  const reg = await navigator.serviceWorker.getRegistration();
  if (!reg) return 'unavailable';
  return (await reg.pushManager.getSubscription()) ? 'on' : 'off';
}

export async function enablePush(): Promise<void> {
  const { public_key } = await api.get<{ public_key: string | null }>('/v1/driver/push/key');
  if (!public_key) throw new Error('الإشعارات غير مفعّلة على الخادم بعد');
  if ((await Notification.requestPermission()) !== 'granted') throw new Error('لم يتم السماح بالإشعارات من إعدادات المتصفح');
  const reg = await navigator.serviceWorker.ready;
  const sub = (await reg.pushManager.getSubscription())
    ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64urlToBytes(public_key) }));
  const j = sub.toJSON();
  await api.post('/v1/driver/push/subscribe', { endpoint: j.endpoint, keys: j.keys });
}

export async function disablePush(): Promise<void> {
  const sub = await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription();
  if (!sub) return;
  await api.post('/v1/driver/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => undefined);
  await sub.unsubscribe();
}
