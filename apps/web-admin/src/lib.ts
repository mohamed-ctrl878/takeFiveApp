import { createApi } from '@tf/web-common';

export const api = createApi({ storageKey: 'tf.admin.tokens' });

/** branch_id: a branch manager's own branch; null = all branches (owner, untied admins). */
export interface AdminUser { id: string; name: string; role: 'owner' | 'admin'; branch_id?: string | null; branch_name?: string | null }
const KEY = 'tf.admin.user';
export const currentUser = {
  get: (): AdminUser | null => JSON.parse(localStorage.getItem(KEY) ?? 'null'),
  set: (u: AdminUser) => localStorage.setItem(KEY, JSON.stringify(u)),
  clear: () => localStorage.removeItem(KEY),
};
export const isOwner = () => currentUser.get()?.role === 'owner';
/** The admin's branch when tied to one (a branch manager), else null. */
export const myBranch = () => (currentUser.get()?.role === 'owner' ? null : currentUser.get()?.branch_id ?? null);
export interface Branch { id: string; name_ar: string; address: string | null; phone: string | null; active: boolean; main: boolean; cashiers: number; admins: number; devices: number }
/** Re-reads the signed-in admin (their branch may have changed) and keeps it with the session. */
export async function refreshMe() {
  const cur = currentUser.get();
  if (!cur) return;
  const me = await api.get<AdminUser>('/v1/admin/me');
  currentUser.set({ ...cur, ...me });
}

export { latinNumber } from '@tf/web-common';
