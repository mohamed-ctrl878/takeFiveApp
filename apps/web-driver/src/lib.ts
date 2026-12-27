import { createApi, idbKv, type MemberType } from '@tf/web-common';
import { generateDeviceKeyPair, signBytes, createQr, parseQr } from '@tf/qr-protocol';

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

export interface ShownQr { text: string; nonce: string; ts: number }
const QR_KEY = 'tf.driver.qr';

/** Seconds the code still has; 0 when over, or when the clock was corrected and its date is now wrong. */
export const qrLeft = (q: ShownQr, windowSec: number) => {
  const age = nowSec() - q.ts;
  return age < -60 ? 0 : Math.max(0, windowSec - age);
};

/** The code stays the same (also after closing the app) until it is scanned or its time is over. */
export async function currentQr(key: DeviceKey, windowSec: number, fresh = false): Promise<ShownQr> {
  if (!fresh) {
    try {
      const text = localStorage.getItem(QR_KEY)!;
      const { payload: p } = parseQr(text);
      const q = { text, nonce: p.n, ts: p.ts };
      if (p.mid === key.userId && p.kid === key.kid && qrLeft(q, windowSec) > 0) return q;
    } catch { /* none yet */ }
  }
  const text = await createQr(key.privateKey, { memberId: key.userId, kid: key.kid, nowSec: nowSec() });
  localStorage.setItem(QR_KEY, text);
  const { payload: p } = parseQr(text);
  return { text, nonce: p.n, ts: p.ts };
}

export async function signText(key: DeviceKey, text: string) {
  return signBytes(key.privateKey, new Uint8Array(new TextEncoder().encode(text)));
}

export interface Me {
  id: string; name: string; phone: string; status: string; member_type: MemberType | null; plate: string | null;
  verification_status: 'pending' | 'approved' | 'rejected' | 'suspended' | null; reject_reason: string | null;
  rest_name: string;
  /** Life of a QR nobody scanned, in seconds. */
  qr_window_sec: number;
  devices: { id: string; kid: string; status: 'pending' | 'active' | 'revoked' }[];
  /** What the administration lets the app show (seeing only; nothing is withheld from the driver). */
  view: { points: boolean; cash: boolean; food: boolean; rank: boolean; rankList: boolean };
}

