import { createApi } from '@tf/web-common';

/** 15 s: past that, a sale or a reward is saved on the device and uploaded later (same id, so it counts once). */
export const api = createApi({ storageKey: 'tf.scanner.tokens', timeoutMs: 15_000 });

/** Device credentials issued by the admin console (doc 05 §2: staff login is device-bound). */
export interface DeviceCreds { device_id: string; device_secret: string }
const CREDS = 'tf.scanner.device';
const USER = 'tf.scanner.user';

export const device = {
  get: (): DeviceCreds | null => JSON.parse(localStorage.getItem(CREDS) ?? 'null'),
  set: (c: DeviceCreds) => localStorage.setItem(CREDS, JSON.stringify(c)),
  clear: () => localStorage.removeItem(CREDS),
};

/** 'kitchen' was the single kitchen counter before food and drinks were split: a session saved then still means a kitchen counter. */
export interface StaffUser { id: string; name: string; station?: 'gate' | 'food' | 'drinks' | 'kitchen' }
export const isKitchen = (s?: string) => !!s && s !== 'gate';
export const STATION_AR: Record<string, string> = { gate: 'موظف الإكرامية', food: 'كاشير الطعام', drinks: 'كاشير المشروبات', kitchen: 'كاشير المطبخ' };
export const staff = {
  get: (): StaffUser | null => JSON.parse(localStorage.getItem(USER) ?? 'null'),
  set: (u: StaffUser) => localStorage.setItem(USER, JSON.stringify(u)),
  clear: () => localStorage.removeItem(USER),
};
