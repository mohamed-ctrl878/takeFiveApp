import { useState } from 'react';
import { Gift, UtensilsCrossed } from 'lucide-react';
import { ActionButton, ErrorBox, fmtMoney, fmtNum, ic, Spinner, toMinor, useLive, useLoad } from '@tf/web-common';
import { api, isOwner, latinNumber } from '../lib';

const TYPE_AR: Record<string, string> = { driver: '', security: 'أمن', photographer: 'مصور', trip_leader: 'قائد رحلة' };
const pounds = (minor: number) => String(minor / 100);

/**
 * A branch's own reward amounts and visit meal. An empty box follows the shared table («المركبات والأسعار»);
 * the owner changes them, a branch manager sees their own branch.
 */
export function BranchRewards({ branchId }: { branchId: string }) {
  const r = useLoad(() => api.get<any>(`/v1/admin/branches/${branchId}/rewards`), [branchId]);
  const food = useLoad(() => api.get<any>('/v1/admin/food'));
  useLive(api.live, ['config'], () => Promise.all([r.reload(), food.reload()]));
  const [edit, setEdit] = useState<Record<string, string>>({});
  const [meal, setMeal] = useState<{ vc: string; qty: Record<string, string> } | null>(null);
  const [error, setError] = useState<unknown>();
  const owner = isOwner();
  if (!r.data) return r.error ? <ErrorBox error={r.error} /> : <Spinner />;
  const kinds: any[] = (food.data?.kinds ?? []).filter((k: any) => k.active);
  const kindName = (id: string) => kinds.find((k) => k.id === id)?.name_ar ?? '';
  const mealText = (items: { food_kind_id: string; qty: number }[]) => (items.length ? items.map((i) => `${kindName(i.food_kind_id)} ${fmtNum(i.qty)}`).join('، ') : 'بلا وجبة');
  const val = (k: string, own: number | null, money = false) => edit[k] ?? (own == null ? '' : money ? pounds(own) : String(own));
  const run = async (fn: () => Promise<unknown>) => { setError(undefined); try { await fn(); setEdit({}); await r.reload(); } catch (e) { setError(e); throw e; } };
  const num = (t: string) => latinNumber(t.trim());

  return (
    <div className="stack" data-testid="branch-rewards">
      <div className="row" style={{ gap: 6 }}><Gift {...ic} /><b>المكافآت ووجبة الزيارة في {r.data.name_ar}</b></div>
      <p className="muted small" style={{ margin: 0 }}>الخانة الفارغة تتبع الجدول العام (المكتوب باهتاً). امسح الرقم واحفظ ليعود الفرع للعام.</p>
      <ErrorBox error={error} />
      <div className="table-wrap"><table>
        <thead><tr><th>المركبة / النوع</th><th className="num">النقاط</th><th className="num">أقصى زيادة نقاط</th><th>وجبة الزيارة</th><th /></tr></thead>
        <tbody>{r.data.vehicles.map((v: any) => {
          const pk = `p:${v.id}`, ek = `e:${v.id}`;
          const changed = edit[pk] !== undefined || edit[ek] !== undefined;
          return (
            <tr key={v.id} className={v.active ? undefined : 'off'}>
              <td><b>{v.name_ar}</b>{TYPE_AR[v.member_type] && <div className="muted small">مرافق: {TYPE_AR[v.member_type]}</div>}</td>
              <td className="num"><input inputMode="numeric" style={{ width: 90 }} disabled={!owner} aria-label={`نقاط ${v.name_ar}`} placeholder={fmtNum(v.reward_points)}
                value={val(pk, v.own_points)} onChange={(e) => setEdit({ ...edit, [pk]: e.target.value })} /></td>
              <td className="num"><input inputMode="numeric" style={{ width: 90 }} disabled={!owner || (val(pk, v.own_points) === '')} aria-label={`زيادة نقاط ${v.name_ar}`} placeholder={fmtNum(v.extra_points_max ?? 0)}
                value={val(ek, v.own_extra)} onChange={(e) => setEdit({ ...edit, [ek]: e.target.value })} /></td>
              <td className="small">
                {v.own_meal ? <><b>{mealText(v.own_meal)}</b><div className="muted">خاصة بالفرع (العامة: {mealText(v.meal)})</div></> : <span className="muted">{mealText(v.meal)} (عامة)</span>}
                {meal?.vc === v.id && (
                  <div className="stack" style={{ gap: 6, marginTop: 6 }} data-testid="branch-meal">
                    <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                      {kinds.map((k) => <label key={k.id} className="row" style={{ gap: 4 }}>{k.name_ar}
                        <input inputMode="numeric" style={{ width: 56 }} aria-label={`عدد ${k.name_ar}`} value={meal!.qty[k.id] ?? ''} onChange={(e) => setMeal({ vc: v.id, qty: { ...meal!.qty, [k.id]: e.target.value } })} /></label>)}
                    </div>
                    <div className="row">
                      <ActionButton className="btn small" done="تم حفظ وجبة الفرع" onClick={() => run(async () => {
                        const items = Object.entries(meal!.qty).map(([id, q]) => ({ food_kind_id: id, qty: Number(num(q)) })).filter((i) => i.qty > 0);
                        await api.put(`/v1/admin/branches/${branchId}/vehicles/${v.id}/meal`, { items }); setMeal(null);
                      })}>حفظ الوجبة</ActionButton>
                      {v.own_meal && <ActionButton className="btn small ghost" done="عادت للوجبة العامة" onClick={() => run(async () => {
                        await api.put(`/v1/admin/branches/${branchId}/vehicles/${v.id}/meal`, { items: null }); setMeal(null);
                      })}>رجوع للعامة</ActionButton>}
                      <button type="button" className="btn small ghost" onClick={() => setMeal(null)}>إلغاء</button>
                    </div>
                  </div>
                )}
              </td>
              <td><div className="row" style={{ flexWrap: 'nowrap' }}>
                {owner && changed && <ActionButton className="btn small" done="تم الحفظ" onClick={() => run(() => {
                  const p = num(val(pk, v.own_points)); const e = num(val(ek, v.own_extra));
                  return api.put(`/v1/admin/branches/${branchId}/vehicles/${v.id}`, { reward_points: p === '' ? null : Number(p), extra_points_max: p === '' || e === '' ? null : Number(e) });
                })}>حفظ</ActionButton>}
                {owner && meal?.vc !== v.id && <button type="button" className="btn small ghost" onClick={() => setMeal({ vc: v.id,
                  qty: Object.fromEntries((v.own_meal ?? v.meal).map((i: any) => [i.food_kind_id, String(i.qty)])) })}><UtensilsCrossed {...ic} />الوجبة</button>}
              </div></td>
            </tr>
          );
        })}</tbody>
      </table></div>

      {r.data.rates.length > 0 && <div className="table-wrap"><table>
        <thead><tr><th>نقدي الرحلة</th><th>جنسية الركاب</th><th className="num">المبلغ (ج.م)</th><th className="num">أقصى زيادة (ج.م)</th><th /></tr></thead>
        <tbody>{r.data.rates.map((t: any) => {
          const key = `${t.vehicle_class_id}:${t.nationality_id}`, ck = `c:${key}`, xk = `x:${key}`;
          const changed = edit[ck] !== undefined || edit[xk] !== undefined;
          return (
            <tr key={key} className={t.active ? undefined : 'off'}>
              <td>{t.vehicle}</td><td>{t.nationality}</td>
              <td className="num"><input inputMode="decimal" style={{ width: 100 }} disabled={!owner} aria-label={`نقدي ${t.vehicle} ${t.nationality}`} placeholder={fmtMoney(Number(t.cash_minor))}
                value={val(ck, t.own_cash == null ? null : Number(t.own_cash), true)} onChange={(e) => setEdit({ ...edit, [ck]: e.target.value })} /></td>
              <td className="num"><input inputMode="decimal" style={{ width: 100 }} disabled={!owner || val(ck, t.own_cash == null ? null : Number(t.own_cash), true) === ''} aria-label={`زيادة نقدي ${t.vehicle} ${t.nationality}`}
                placeholder={fmtMoney(Number(t.extra_cash_max_minor ?? 0))} value={val(xk, t.own_extra == null ? null : Number(t.own_extra), true)} onChange={(e) => setEdit({ ...edit, [xk]: e.target.value })} /></td>
              <td>{owner && changed && <ActionButton className="btn small" done="تم الحفظ" onClick={() => run(() => {
                const cash = num(val(ck, t.own_cash == null ? null : Number(t.own_cash), true)); const x = num(val(xk, t.own_extra == null ? null : Number(t.own_extra), true));
                return api.put(`/v1/admin/branches/${branchId}/trip-rates`, { vehicle_class_id: t.vehicle_class_id, nationality_id: t.nationality_id,
                  cash_minor: cash === '' ? null : toMinor(cash), extra_cash_max_minor: cash === '' || x === '' ? null : toMinor(x) });
              })}>حفظ</ActionButton>}</td>
            </tr>
          );
        })}</tbody>
      </table></div>}
    </div>
  );
}
