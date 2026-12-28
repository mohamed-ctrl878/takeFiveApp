import { useEffect, useState } from 'react';
import { Settings2 } from 'lucide-react';
import { ActionButton, ErrorBox, Field, fmtNum, ic, Spinner, toMinor, useLoad } from '@tf/web-common';
import { api, isOwner, latinNumber } from '../lib';

type Unit = 'min' | 'h' | 'pct' | 'money' | 'count';
/** What a branch may set for itself. Left empty = the shared value from «الإعدادات» and «الحدود». */
const ROWS: { path: string; label: string; unit: Unit }[] = [
  { path: 'cooldownMinutes', label: 'فترة الانتظار بين مكافأتين', unit: 'min' },
  { path: 'scannerDailyGrantCap', label: 'حد المكافآت اليومي لكل كاشير', unit: 'count' },
  { path: 'scannerDailyCashCapMinor', label: 'حد النقدي اليومي لكل كاشير', unit: 'money' },
  { path: 'rewardOverrideMaxPct', label: 'أقصى تعديل يدوي لقيمة المكافأة', unit: 'pct' },
  { path: 'gateDailyExtraCap.points', label: 'زيادة البوابة اليومية بدون موافقة (نقاط)', unit: 'count' },
  { path: 'gateDailyExtraCap.cashMinor', label: 'زيادة البوابة اليومية بدون موافقة (مال)', unit: 'money' },
  { path: 'grantNoApproval.points', label: 'إضافة يدوية تُعتمد فوراً حتى (نقاط)', unit: 'count' },
  { path: 'grantNoApproval.cashMinor', label: 'إضافة يدوية تُعتمد فوراً حتى (مال)', unit: 'money' },
  { path: 'gateDeductNoApproval.points', label: 'خصم البوابة اليومي بدون موافقة (نقاط)', unit: 'count' },
  { path: 'gateDeductNoApproval.cashMinor', label: 'خصم البوابة اليومي بدون موافقة (مال)', unit: 'money' },
  { path: 'foodValidHours', label: 'صلاحية وجبة الزيارة', unit: 'h' },
  { path: 'kitchenDailyExtraCap', label: 'أقصى زيادة طعام يومياً لكل كاشير مطبخ', unit: 'count' },
  { path: 'manualIdentify.dailyCap', label: 'التعرف بالهاتف يومياً لكل كاشير بدون موافقة', unit: 'count' },
  { path: 'offline.maxGrantsPerDevice', label: 'أقصى مكافآت بدون إنترنت لكل جهاز', unit: 'count' },
  { path: 'offline.maxCashPerDeviceMinor', label: 'أقصى نقدي بدون إنترنت لكل جهاز', unit: 'money' },
];
const UNIT: Record<Unit, string> = { min: 'دقيقة', h: 'ساعة', pct: '٪', money: 'ج.م', count: '' };

const get = (o: any, path: string) => path.split('.').reduce((x, k) => (x == null ? undefined : x[k]), o);
const show = (v: number, unit: Unit) => (unit === 'money' ? String(v / 100) : String(v));
const shownShared = (v: number, unit: Unit) => (unit === 'money' ? `${fmtNum(v / 100)} ج.م` : `${fmtNum(v)}${UNIT[unit] ? ` ${UNIT[unit]}` : ''}`);

/** One branch's own values on top of the shared settings. Only the owner changes them; a branch manager sees them. */
export function BranchSettings({ branchId, name }: { branchId: string; name: string }) {
  const r = useLoad(() => api.get<any>(`/v1/admin/branches/${branchId}/settings`), [branchId]);
  const [form, setForm] = useState<Record<string, string>>({});
  const [error, setError] = useState<unknown>();
  const owner = isOwner();

  useEffect(() => {
    if (!r.data) return;
    setForm(Object.fromEntries(ROWS.flatMap((x) => {
      const v = get(r.data.own, x.path);
      return v == null ? [] : [[x.path, show(v, x.unit)]];
    })));
  }, [r.data]);

  if (!r.data) return r.error ? <ErrorBox error={r.error} /> : <Spinner />;
  const bad = ROWS.filter((x) => (form[x.path] ?? '').trim() !== '' && !/^\d+(\.\d{1,2})?$/.test(latinNumber(form[x.path]!.trim())));

  const save = async () => {
    setError(undefined);
    const settings: Record<string, any> = {};
    for (const x of ROWS) {
      const t = latinNumber((form[x.path] ?? '').trim());
      if (!t) continue;
      const v = x.unit === 'money' ? toMinor(t) : Math.round(Number(t));
      const [a, b] = x.path.split('.');
      if (b) settings[a!] = { ...(settings[a!] ?? {}), [b]: v }; else settings[a!] = v;
    }
    try { await api.put(`/v1/admin/branches/${branchId}/settings`, { settings }); await r.reload(); } catch (e) { setError(e); throw e; }
  };

  return (
    <div className="stack" data-testid="branch-settings">
      <div className="row" style={{ gap: 6 }}><Settings2 {...ic} /><b>إعدادات {name}</b></div>
      <p className="muted small" style={{ margin: 0 }}>اترك الخانة فارغة ليتبع الفرع الإعدادات العامة (المكتوبة باهتة). ما تكتبه هنا يخص هذا الفرع فقط.</p>
      <div className="grid-2" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '.6rem' }}>
        {ROWS.map((x) => (
          <Field key={x.path} label={`${x.label}${UNIT[x.unit] ? ` (${UNIT[x.unit]})` : ''}`}>
            <input inputMode="decimal" disabled={!owner} aria-label={x.label} value={form[x.path] ?? ''} placeholder={`عام: ${shownShared(get(r.data.shared, x.path), x.unit)}`}
              onChange={(e) => setForm({ ...form, [x.path]: e.target.value })} />
          </Field>
        ))}
      </div>
      {bad.length > 0 && <p className="inline-error">اكتب رقماً صحيحاً في: {bad.map((x) => x.label).join('، ')}</p>}
      <ErrorBox error={error} />
      {owner && <ActionButton disabled={bad.length > 0} done="تم حفظ إعدادات الفرع" onClick={save}>حفظ إعدادات الفرع</ActionButton>}
    </div>
  );
}
