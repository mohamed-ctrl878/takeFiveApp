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

export { latinNumber } from '@tf/web-common';
