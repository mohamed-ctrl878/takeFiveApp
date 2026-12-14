import { createApi } from '@tf/web-common';

export const api = createApi({ storageKey: 'tf.scanner.tokens' });

/** Device credentials issued by the admin console (doc 05 §2: staff login is device-bound). */
export interface DeviceCreds { device_id: string; device_secret: string }
const CREDS = 'tf.scanner.device';
const USER = 'tf.scanner.user';

export const device = {
  get: (): DeviceCreds | null => JSON.parse(localStorage.getItem(CREDS) ?? 'null'),
  set: (c: DeviceCreds) => localStorage.setItem(CREDS, JSON.stringify(c)),
  clear: () => localStorage.removeItem(CREDS),
};

export interface StaffUser { id: string; name: string; station?: 'gate' | 'kitchen' }
export const staff = {
  get: (): StaffUser | null => JSON.parse(localStorage.getItem(USER) ?? 'null'),
  set: (u: StaffUser) => localStorage.setItem(USER, JSON.stringify(u)),
  clear: () => localStorage.removeItem(USER),
};
