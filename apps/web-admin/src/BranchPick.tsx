import { Field, useLive, useLoad } from '@tf/web-common';
import { api, type Branch } from './lib';

/** The open branches, once per page and when they change. */
export function useBranches() {
  const b = useLoad(() => api.get<Branch[]>('/v1/admin/branches'));
  useLive(api.live, ['branches'], b.reload);
  return (b.data ?? []).filter((x) => x.active);
}

/**
 * Where something given by the administration can be used: none ticked = every branch.
 * Shown only when there is more than one branch.
 */
export function BranchPick({ value, onChange, label = 'يُستخدم في', hint }: {
  value: string[]; onChange: (ids: string[]) => void; label?: string; hint?: string;
}) {
  const branches = useBranches();
  if (branches.length < 2) return null;
  const toggle = (id: string, on: boolean) => onChange(on ? [...value, id] : value.filter((x) => x !== id));
  return (
    <Field label={label} hint={hint ?? 'بدون اختيار = كل الفروع. يبقى للشخص نفسه، ويُصرف في الفروع المختارة فقط.'}>
      <div className="row" style={{ flexWrap: 'wrap', gap: 10 }} data-testid="branch-pick">
        {branches.map((b) => (
          <label key={b.id} className="check"><input type="checkbox" checked={value.includes(b.id)} onChange={(e) => toggle(b.id, e.target.checked)} /> {b.name_ar}</label>
        ))}
      </div>
    </Field>
  );
}

/** «كل الفروع» or the names, for a summary line. */
export const whereText = (names?: string[] | null) => (names?.length ? names.join('، ') : 'كل الفروع');
