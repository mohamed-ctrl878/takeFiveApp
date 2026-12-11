import { createApi, idbKv } from '@tf/web-common';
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
  id: string; name: string; phone: string; status: string; plate: string | null;
  verification_status: 'pending' | 'approved' | 'rejected' | 'suspended' | null; reject_reason: string | null;
  vehicle_class_name: string | null; rest_name: string;
  devices: { id: string; kid: string; status: 'pending' | 'active' | 'revoked' }[];
}
