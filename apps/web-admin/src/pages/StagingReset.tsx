import { useState } from 'react';
import { Trash2 } from 'lucide-react';
import { ActionButton, askText, ErrorBox, ic, Notice, toast, useLoad } from '@tf/web-common';
import { api } from '../lib';

type Group = 'activity' | 'drivers' | 'staff' | 'catalog' | 'rewards';
const GROUPS: { id: Group; label: string; hint: string }[] = [
  { id: 'activity', label: 'النشاط', hint: 'الزيارات والمبيعات والأرصدة والسحب والطلبات ورصيد الطعام وتقارير الورديات والهدايا والإشعارات' },
  { id: 'drivers', label: 'السائقون والمرافقون والكروت', hint: 'الحسابات وأجهزتهم والكروت المطبوعة' },
  { id: 'staff', label: 'الكاشيرات والمديرون', hint: 'كل حسابات الموظفين ما عدا المالك' },
  { id: 'catalog', label: 'الطعام والشراب', hint: 'الأصناف والأسعار وبنود الوجبة والخامات والوصفات' },
  { id: 'rewards', label: 'جداول المكافآت', hint: 'المركبات والجنسيات والمبالغ (يمسح السائقين معها)' },
];
/** Wiping people or the menu wipes what happened first; the reward tables need the drivers gone. */
const withNeeded = (s: Set<Group>) => {
  const out = new Set(s);
  if (out.has('rewards')) out.add('drivers');
  if (out.size) out.add('activity');
  return out;
};

/** Staging only (the server refuses elsewhere): wipe the test data. The owner, branches, settings and audit log stay. */
export function StagingReset() {
  const r = useLoad(() => api.get<{ enabled: boolean }>('/v1/admin/staging-reset'));
  const [picked, setPicked] = useState<Set<Group>>(new Set(['activity']));
  const [error, setError] = useState<unknown>();
  if (!r.data?.enabled) return null;
  const all = withNeeded(picked);
  const toggle = (g: Group) => { const s = new Set(picked); if (s.has(g)) s.delete(g); else s.add(g); setPicked(s); };
  const names = GROUPS.filter((g) => all.has(g.id)).map((g) => g.label).join('، ');

  return (
    <div className="card stack" data-testid="staging-reset" style={{ borderColor: 'var(--danger)' }}>
      <div className="card-head"><h2><Trash2 {...ic} />مسح بيانات التجربة</h2><span className="chip red">سيرفر التجربة فقط</span></div>
      <Notice kind="warn">يظهر هذا على سيرفر التجربة فقط، ولا يعمل أبداً على السيرفر الحقيقي. لا يمكن التراجع عن المسح. يبقى دائماً: حساب المالك، الفروع، الإعدادات، وسجل العمليات.</Notice>
      {GROUPS.map((g) => (
        <label key={g.id} className="row" style={{ alignItems: 'flex-start', gap: 8 }}>
          <input type="checkbox" checked={all.has(g.id)} disabled={g.id === 'activity' || (g.id === 'drivers' && picked.has('rewards'))}
            onChange={() => toggle(g.id)} aria-label={g.label} />
          <span><b>{g.label}</b><div className="muted small">{g.hint}</div></span>
        </label>
      ))}
      <ErrorBox error={error} />
      <ActionButton className="btn danger" onClick={async () => {
        setError(undefined);
        const typed = await askText('تأكيد المسح', { label: 'اكتب كلمة «امسح» للتأكيد', confirmText: 'مسح نهائي', body: <>سيُمسح: <b>{names}</b>. لا يمكن التراجع.</> });
        if (typed === null) return;
        try {
          const out = await api.post<{ counts: Record<string, number> }>('/v1/admin/staging-reset', { groups: [...all], confirm: typed.trim() });
          toast(`تم المسح: ${out.counts.visits} زيارة، ${out.counts.orders} عملية بيع${out.counts.drivers ? `، ${out.counts.drivers} سائق` : ''}${out.counts.staff ? `، ${out.counts.staff} موظف` : ''}`);
        } catch (e) { setError(e); }
      }}><Trash2 {...ic} />مسح ما اخترته</ActionButton>
    </div>
  );
}
