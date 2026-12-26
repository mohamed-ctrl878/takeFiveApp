import { useState } from 'react';
import { Banknote, Car, Flag, Pencil, Users, UtensilsCrossed } from 'lucide-react';
import { ActionButton, Empty, ErrorBox, Field, fmtMoney, fmtPoints, ic, Notice, PageHead, Spinner, toast, toMinor, useLive, useLoad } from '@tf/web-common';
import { api, latinNumber } from '../lib';

type StepProps = { rows: any[]; onSaved: () => Promise<unknown> };

const digits = (s: string) => latinNumber(s).replace(/\D/g, '');
const onOff = (active: boolean) => <span className={`badge ${active ? 's-active' : 's-suspended'}`}>{active ? 'مفعّل' : 'موقوف'}</span>;
const scrollTo = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth' });

/** Three separate steps: vehicles (points) → nationalities → the trip price of each vehicle + nationality. */
export function Vehicles() {
  const classes = useLoad(() => api.get('/v1/admin/vehicle-classes'));
  const nationalities = useLoad(() => api.get('/v1/admin/nationalities'));
  const rates = useLoad(() => api.get('/v1/admin/vehicle-rates'));
  const food = useLoad(() => api.get<FoodSetup>('/v1/admin/food'));
  const reload = () => Promise.all([classes.reload(), nationalities.reload(), rates.reload(), food.reload()]);
  useLive(api.live, ['config'], reload);
  if (!classes.data || !nationalities.data || !rates.data) {
    const error = classes.error ?? nationalities.error ?? rates.error;
    return error ? <ErrorBox error={error} /> : <Spinner />;
  }
  const vehicles = classes.data.filter((v: any) => v.member_type === 'driver');
  const companions = classes.data.filter((v: any) => v.member_type !== 'driver' && v.member_type !== 'worker'); // a place worker gets no points
  const anyPrice = rates.data.some((r: any) => r.active && r.vehicle_active && r.nationality_active);
  return (
    <div className="stack">
      <PageHead title="المركبات والجنسيات" sub="ما يختار منه موظف الإكرامية عند كل زيارة. التغيير يسري على الزيارات الجديدة فقط." />
      {vehicles.length > 0 && !anyPrice && (
        <Notice kind="warn">لا توجد أسعار رحلات مفعّلة، فلن يتمكن موظف الإكرامية من منح مبلغ مالي لسائق معه ركاب. أضف الجنسيات ثم حدّد الأسعار.</Notice>
      )}
      <VehicleTypes rows={vehicles} onSaved={reload} />
      <Nationalities rows={nationalities.data} onSaved={reload} />
      <TripPrices rows={rates.data} vehicles={vehicles} nationalities={nationalities.data} onSaved={reload} />
      {companions.length > 0 && <CompanionPoints rows={companions} onSaved={reload} />}
      {food.data && <FoodAllowances rows={classes.data.filter((v: any) => v.active)} setup={food.data} onSaved={reload} />}
    </div>
  );
}

function VehicleTypes({ rows, onSaved }: StepProps) {
  const empty = { id: '', code: '', name_ar: '', reward_points: '', active: true };
  const [f, setF] = useState(empty);
  const [error, setError] = useState<unknown>();
  const save = async () => {
    setError(undefined);
    const body = { code: f.code, name_ar: f.name_ar, reward_points: Number(f.reward_points), active: f.active };
    try {
      if (f.id) await api.patch(`/v1/admin/vehicle-classes/${f.id}`, body); else await api.post('/v1/admin/vehicle-classes', body);
      toast(f.id ? 'تم حفظ المركبة' : 'تمت إضافة المركبة'); setF(empty); await onSaved();
    } catch (e) { setError(e); }
  };
  return (
    <div className="card" id="step-vehicles">
      <div className="card-head"><h2><Car {...ic} />١. المركبات</h2><span className="chip">نقاط</span></div>
      <p className="muted small">النقاط تُمنح للسائق في كل زيارة، سواء كان وحده أو معه ركاب.</p>
      <div className="toolbar">
        <Field label="الرمز"><input className="ltr" value={f.code} onChange={(e) => setF({ ...f, code: e.target.value.toUpperCase() })} placeholder="MINIBUS" /></Field>
        <Field label="نوع المركبة"><input value={f.name_ar} onChange={(e) => setF({ ...f, name_ar: e.target.value })} placeholder="ميكروباص" /></Field>
        <Field label="النقاط"><input inputMode="numeric" value={f.reward_points} onChange={(e) => setF({ ...f, reward_points: digits(e.target.value) })} /></Field>
        <label className="check"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /> مفعّلة</label>
        <ActionButton disabled={!f.code || !f.name_ar || f.reward_points === ''} onClick={save}>{f.id ? 'حفظ التعديل' : 'إضافة مركبة'}</ActionButton>
        {f.id && <button className="btn ghost" onClick={() => setF(empty)}>إلغاء</button>}
      </div>
      <ErrorBox error={error} />
      {!rows.length ? <Empty icon={<Car {...ic} />}>أضف أول مركبة</Empty> : (
        <div className="table-wrap"><table>
          <thead><tr><th>الرمز</th><th>المركبة</th><th>النقاط</th><th>الحالة</th><th /></tr></thead>
          <tbody>{rows.map((v) => (
            <tr key={v.id} className={v.active ? undefined : 'off'}>
              <td className="ltr">{v.code}</td><td>{v.name_ar}</td><td>{fmtPoints(v.reward_points)}</td><td>{onOff(v.active)}</td>
              <td><button className="btn small ghost" onClick={() => { setError(undefined); setF({ id: v.id, code: v.code, name_ar: v.name_ar, reward_points: String(v.reward_points), active: v.active }); scrollTo('step-vehicles'); }}><Pencil {...ic} />تعديل</button></td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </div>
  );
}

function Nationalities({ rows, onSaved }: StepProps) {
  const empty = { id: '', name_ar: '' };
  const [f, setF] = useState(empty);
  const [error, setError] = useState<unknown>();
  const save = async () => {
    setError(undefined);
    try {
      if (f.id) await api.patch(`/v1/admin/nationalities/${f.id}`, { name_ar: f.name_ar }); else await api.post('/v1/admin/nationalities', { name_ar: f.name_ar });
      toast(f.id ? 'تم حفظ الجنسية' : 'تمت إضافة الجنسية'); setF(empty); await onSaved();
    } catch (e) { setError(e); }
  };
  return (
    <div className="card" id="step-nationalities">
      <div className="card-head"><h2><Flag {...ic} />٢. الجنسيات</h2></div>
      <p className="muted small">جنسيات الركاب. إيقاف جنسية يخفيها عن موظف الإكرامية مع كل أسعارها.</p>
      <div className="toolbar">
        <Field label="الجنسية"><input value={f.name_ar} onChange={(e) => setF({ ...f, name_ar: e.target.value })} placeholder="روسي" /></Field>
        <ActionButton disabled={f.name_ar.trim().length < 2} onClick={save}>{f.id ? 'حفظ التعديل' : 'إضافة جنسية'}</ActionButton>
        {f.id && <button className="btn ghost" onClick={() => setF(empty)}>إلغاء</button>}
      </div>
      <ErrorBox error={error} />
      {!rows.length ? <Empty icon={<Flag {...ic} />}>أضف أول جنسية</Empty> : (
        <div className="table-wrap"><table>
          <thead><tr><th>الجنسية</th><th>الحالة</th><th /></tr></thead>
          <tbody>{rows.map((n) => (
            <tr key={n.id} className={n.active ? undefined : 'off'}>
              <td>{n.name_ar}</td><td>{onOff(n.active)}</td>
              <td><div className="row">
                <button className="btn small ghost" onClick={() => { setError(undefined); setF({ id: n.id, name_ar: n.name_ar }); scrollTo('step-nationalities'); }}><Pencil {...ic} />تعديل</button>
                <ActionButton className="btn small ghost" done={n.active ? 'تم إيقاف الجنسية' : 'تم تفعيل الجنسية'}
                  onClick={async () => { await api.patch(`/v1/admin/nationalities/${n.id}`, { active: !n.active }); await onSaved(); }}>{n.active ? 'إيقاف' : 'تفعيل'}</ActionButton>
              </div></td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </div>
  );
}

function TripPrices({ rows, vehicles, nationalities, onSaved }: StepProps & { vehicles: any[]; nationalities: any[] }) {
  const empty = { id: '', vehicle_class_id: '', nationality_id: '', cash: '' };
  const [f, setF] = useState(empty);
  const [error, setError] = useState<unknown>();
  const valid = /^\d{1,6}(\.\d{1,2})?$/.test(f.cash) && Number(f.cash) > 0;
  const save = async () => {
    setError(undefined);
    const cash_minor = toMinor(f.cash);
    try {
      if (f.id) await api.patch(`/v1/admin/vehicle-rates/${f.id}`, { cash_minor });
      else await api.post('/v1/admin/vehicle-rates', { vehicle_class_id: f.vehicle_class_id, nationality_id: f.nationality_id, cash_minor });
      toast(f.id ? 'تم حفظ السعر' : 'تمت إضافة السعر');
      setF({ ...empty, vehicle_class_id: f.id ? '' : f.vehicle_class_id }); // keep the vehicle: the next nationality usually follows
      await onSaved();
    } catch (e) { setError(e); }
  };
  // Adding: only active choices, and only nationalities not priced yet for the chosen vehicle.
  const priced = new Set(rows.filter((r) => r.vehicle_class_id === f.vehicle_class_id).map((r) => r.nationality_id));
  const vehicleChoices = vehicles.filter((v) => v.active || v.id === f.vehicle_class_id);
  const nationalityChoices = nationalities.filter((n) => (f.id ? n.id === f.nationality_id : n.active && !priced.has(n.id)));
  return (
    <div className="card" id="step-prices">
      <div className="card-head"><h2><Banknote {...ic} />٣. أسعار الرحلات</h2><span className="chip">مركبة + جنسية = مبلغ</span></div>
      <p className="muted small">المبلغ الذي يحصل عليه السائق عن الرحلة كلها (وليس لكل راكب) إذا كان معه ركاب، بالإضافة إلى نقاط المركبة.</p>
      {!vehicles.length || !nationalities.length ? <Notice>أضف مركبة وجنسية أولاً من الخطوتين السابقتين.</Notice> : (
        <div className="toolbar">
          <Field label="المركبة"><select value={f.vehicle_class_id} disabled={!!f.id} onChange={(e) => setF({ ...f, vehicle_class_id: e.target.value, nationality_id: '' })}>
            <option value="">اختر المركبة</option>{vehicleChoices.map((v) => <option key={v.id} value={v.id}>{v.name_ar}</option>)}
          </select></Field>
          <Field label="الجنسية"><select value={f.nationality_id} disabled={!!f.id || !f.vehicle_class_id} onChange={(e) => setF({ ...f, nationality_id: e.target.value })}>
            <option value="">{f.vehicle_class_id && !nationalityChoices.length ? 'كل الجنسيات لها سعر' : 'اختر الجنسية'}</option>
            {nationalityChoices.map((n) => <option key={n.id} value={n.id}>{n.name_ar}</option>)}
          </select></Field>
          <Field label="المبلغ للرحلة (ج.م)"><input inputMode="decimal" value={f.cash} onChange={(e) => setF({ ...f, cash: latinNumber(e.target.value) })} /></Field>
          <ActionButton disabled={!f.vehicle_class_id || !f.nationality_id || !valid} onClick={save}>{f.id ? 'حفظ التعديل' : 'إضافة السعر'}</ActionButton>
          {f.id && <button className="btn ghost" onClick={() => setF(empty)}>إلغاء</button>}
        </div>
      )}
      <ErrorBox error={error} />
      {rows.length > 0 && (
        <div className="table-wrap"><table>
          <thead><tr><th>المركبة</th><th>الجنسية</th><th>المبلغ للرحلة</th><th>مع النقاط</th><th>الحالة</th><th /></tr></thead>
          <tbody>{rows.map((r) => {
            const hidden = !r.vehicle_active ? 'المركبة موقوفة' : !r.nationality_active ? 'الجنسية موقوفة' : '';
            return (
              <tr key={r.id} className={r.active && !hidden ? undefined : 'off'}>
                <td>{r.vehicle}</td><td>{r.nationality}</td><td><b>{fmtMoney(r.cash_minor)}</b></td><td>{fmtPoints(r.reward_points)}</td>
                <td>{onOff(r.active)}{hidden && <div className="muted small">{hidden}</div>}</td>
                <td><div className="row">
                  <button className="btn small ghost" onClick={() => {
                    setError(undefined); scrollTo('step-prices');
                    setF({ id: r.id, vehicle_class_id: r.vehicle_class_id, nationality_id: r.nationality_id, cash: String(r.cash_minor / 100) });
                  }}><Pencil {...ic} />تعديل</button>
                  <ActionButton className="btn small ghost" done={r.active ? 'تم إيقاف السعر' : 'تم تفعيل السعر'}
                    onClick={async () => { await api.patch(`/v1/admin/vehicle-rates/${r.id}`, { active: !r.active }); await onSaved(); }}>{r.active ? 'إيقاف' : 'تفعيل'}</ActionButton>
                </div></td>
              </tr>
            );
          })}</tbody>
        </table></div>
      )}
    </div>
  );
}

/** One fixed row per companion type: food points per visit, never cash. */
function CompanionPoints({ rows, onSaved }: StepProps) {
  const [edit, setEdit] = useState<Record<string, string>>({});
  const value = (r: any) => edit[r.id] ?? String(r.reward_points);
  return (
    <div className="card">
      <div className="card-head"><h2><Users {...ic} />نقاط المرافقين</h2><span className="chip">نقاط فقط، بدون نقدي</span></div>
      <p className="muted small">النقاط التي يحصل عليها كل مرافق في كل زيارة عند مسح رمزه، بنفس فترة الانتظار المطبقة على السائق.</p>
      {rows.some((r) => !r.reward_points) && <Notice kind="warn">الأنواع التي قيمتها صفر لن تحصل على نقاط حتى تحددها.</Notice>}
      <div className="toolbar">
        {rows.map((r) => (
          <div key={r.id} className="row" style={{ alignItems: 'flex-end', gap: '.4rem' }}>
            <Field label={r.name_ar}><input inputMode="numeric" value={value(r)} style={{ width: 110 }}
              onChange={(e) => setEdit({ ...edit, [r.id]: digits(e.target.value) })} /></Field>
            <ActionButton disabled={value(r) === '' || Number(value(r)) === r.reward_points} done="تم حفظ النقاط" onClick={async () => {
              await api.patch(`/v1/admin/vehicle-classes/${r.id}`, { reward_points: Number(value(r)) });
              await onSaved();
            }}>حفظ</ActionButton>
          </div>
        ))}
      </div>
    </div>
  );
}

export interface FoodSetup {
  kinds: { id: string; code: string; name_ar: string; sort: number; extra_max: number; active: boolean }[];
  allowances: { vehicle_class_id: string; food_kind_id: string; qty: number }[];
}

/** What each visit gives to eat and drink, per vehicle (drivers) or companion type. Handed out by the kitchen after a scan. */
function FoodAllowances({ rows, setup, onSaved }: StepProps & { setup: FoodSetup }) {
  const kinds = setup.kinds.filter((k) => k.active);
  const [edit, setEdit] = useState<Record<string, string>>({});
  const saved = (v: string, k: string) => String(setup.allowances.find((a) => a.vehicle_class_id === v && a.food_kind_id === k)?.qty ?? 0);
  const value = (v: string, k: string) => edit[`${v}:${k}`] ?? saved(v, k);
  const changed = (v: string) => kinds.some((k) => value(v, k.id) !== saved(v, k.id));
  return (
    <div className="card" id="step-food">
      <div className="card-head"><h2><UtensilsCrossed {...ic} />٤. وجبة كل زيارة</h2><span className="chip">رصيد طعام</span></div>
      <p className="muted small">عدد ما يحصل عليه كل شخص عند تسجيل وصوله، ويستلمه من المطبخ بمسح رمزه. ينتهي بعد المدة المحددة في الإعدادات. اكتب 0 لعدم الإعطاء.
        العامل في المكان لا يُسجَّل له وصول: صفّه هو <b>حصته كل يوم</b>، وتتجدد في الساعة المحددة في «الحدود».</p>
      {!kinds.length ? <Notice>أضف بنود الطعام أولاً (ساندويتش، مياه، مشروب ساخن) من «الأصناف والأسعار».</Notice> : (
        <div className="table-wrap"><table>
          <thead><tr><th>المركبة / النوع</th>{kinds.map((k) => <th key={k.id}>{k.name_ar}</th>)}<th /></tr></thead>
          <tbody>{rows.map((v) => (
            <tr key={v.id}>
              <td>{v.name_ar}{v.member_type !== 'driver' && <div className="muted small">{v.member_type === 'worker' ? 'حصة يومية' : 'مرافق'}</div>}</td>
              {kinds.map((k) => (
                <td key={k.id}><input inputMode="numeric" aria-label={`${k.name_ar} لـ ${v.name_ar}`} style={{ width: 64 }} value={value(v.id, k.id)}
                  onChange={(e) => setEdit({ ...edit, [`${v.id}:${k.id}`]: digits(e.target.value).slice(0, 2) })} /></td>
              ))}
              <td><ActionButton className="btn small" disabled={!changed(v.id)} done="تم حفظ الوجبة" onClick={async () => {
                await api.put(`/v1/admin/vehicle-classes/${v.id}/food`, {
                  items: kinds.map((k) => ({ food_kind_id: k.id, qty: Number(value(v.id, k.id) || 0) })),
                });
                setEdit(Object.fromEntries(Object.entries(edit).filter(([key]) => !key.startsWith(`${v.id}:`))));
                await onSaved();
              }}>حفظ</ActionButton></td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </div>
  );
}
