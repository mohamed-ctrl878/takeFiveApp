import { createApi } from '@tf/web-common';

export const api = createApi({ storageKey: 'tf.admin.tokens' });

export interface AdminUser { id: string; name: string; role: 'owner' | 'admin' }
const KEY = 'tf.admin.user';
export const currentUser = {
  get: (): AdminUser | null => JSON.parse(localStorage.getItem(KEY) ?? 'null'),
  set: (u: AdminUser) => localStorage.setItem(KEY, JSON.stringify(u)),
  clear: () => localStorage.removeItem(KEY),
};
export const isOwner = () => currentUser.get()?.role === 'owner';

/** Arabic keyboards type ٠-٩ and ٫ */
export const latinNumber = (s: string) => s.trim().replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace('٫', '.');
