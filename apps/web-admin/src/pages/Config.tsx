import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  Banknote, CheckCircle2, Eye, ChefHat, CircleUserRound, KeyRound, MonitorSmartphone, Package, Pencil, Plus, ShieldCheck, UserPlus, Users, UtensilsCrossed,
} from 'lucide-react';
import { ActionButton, askConfirm, askText, Badge, errorText, WITHDRAWAL_METHODS, Empty, ErrorBox, Field, fmtDateTime, fmtMoney, ic, Notice, PageHead, Spinner, toast, toMinor, useLive, useLoad } from '@tf/web-common';
import { BranchPick, whereText } from '../BranchPick';
import { StagingReset } from './StagingReset';
import { api, isOwner, myBranch, type Branch } from '../lib';

const pounds = (minor: number | null | undefined) => (minor == null ? '' : String(minor / 100));

interface FoodKind { id: string; code: string; name_ar: string; sort: number; extra_max: number; station: 'food' | 'drinks'; active: boolean }

/** Food kinds of the visit meal. extra_max: what a kitchen cashier may add per person per visit without asking. */
function FoodKinds({ kinds, items, onSaved }: { kinds: FoodKind[]; items: any[]; onSaved: () => Promise<unknown> }) {
  const empty = { id: '', code: '', name_ar: '', extra_max: '1', sort: '0', station: 'food', active: true };
  const [f, setF] = useState(empty);
  const [error, setError] = useState<unknown>();
  const save = async () => {
    setError(undefined);
    const body = { code: f.code, name_ar: f.name_ar, extra_max: Number(f.extra_max), sort: Number(f.sort || 0), station: f.station, active: f.active };
    try {
      if (f.id) await api.patch(`/v1/admin/food/kinds/${f.id}`, body); else await api.post('/v1/admin/food/kinds', body);
      toast(f.id ? 'تم حفظ البند' : 'تمت إضافة البند'); setF(empty); await onSaved();
    } catch (e) { setError(e); }
  };
  /** A meal option (sandwich: beans, potatoes...): the cashier picks it, the person sees only the kind. No price needed. */
  const addOption = async (k: FoodKind) => {
    const name = await askText(`اختيار جديد في «${k.name_ar}»`, { label: 'اسم الاختيار كما يراه الكاشير', body: k.station === 'drinks' ? 'مثلاً: شاي، قهوة تركي' : 'مثلاً: ساندويتش فول، ساندويتش بطاطس', confirmText: 'إضافة' });
    if (!name?.trim()) return;
    setError(undefined);
    try {
      await api.post('/v1/admin/catalog-items', { name_ar: name.trim(), category: k.station === 'drinks' ? 'مشروبات' : 'مأكولات', food_kind_id: k.id });
      toast('أُضيف الاختيار'); await onSaved();
    } catch (e) { setError(e); }
  };
  return (
    <div className="card">
      <div className="card-head"><h2><UtensilsCrossed {...ic} />بنود الوجبة</h2><span className="chip">رصيد طعام</span></div>
      <p className="muted small">البنود التي تُعطى مع كل زيارة (الكميات من «المركبات والجنسيات»). اربط كل صنف ببنده من جدول الأصناف بالأسفل، مثل: شاي وقهوة ← مشروب ساخن.
        «الزيادة المسموحة» هي ما يعطيه كاشير المطبخ فوق الوجبة لكل شخص في الزيارة بدون موافقتك، وما فوقها يصلك كطلب.</p>
      <div className="toolbar">
        <Field label="الرمز"><input className="ltr" value={f.code} onChange={(e) => setF({ ...f, code: e.target.value.toUpperCase() })} placeholder="SANDWICH" /></Field>
        <Field label="البند"><input value={f.name_ar} onChange={(e) => setF({ ...f, name_ar: e.target.value })} placeholder="ساندويتش" /></Field>
        <Field label="يصرفه"><select value={f.station} onChange={(e) => setF({ ...f, station: e.target.value })}><option value="food">كاشير الطعام</option><option value="drinks">كاشير المشروبات</option></select></Field>
        <Field label="الزيادة المسموحة"><input inputMode="numeric" style={{ width: 90 }} value={f.extra_max} onChange={(e) => setF({ ...f, extra_max: e.target.value.replace(/\D/g, '').slice(0, 2) })} /></Field>
        <Field label="الترتيب"><input inputMode="numeric" style={{ width: 70 }} value={f.sort} onChange={(e) => setF({ ...f, sort: e.target.value.replace(/\D/g, '').slice(0, 3) })} /></Field>
        <label className="check"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /> مفعّل</label>
        <ActionButton disabled={!f.code || !f.name_ar || f.extra_max === ''} onClick={save}>{f.id ? 'حفظ' : 'إضافة بند'}</ActionButton>
        {f.id && <button className="btn ghost" onClick={() => setF(empty)}>إلغاء</button>}
      </div>
      <ErrorBox error={error} />
      {kinds.length > 0 && (
        <div className="table-wrap"><table>
          <thead><tr><th>البند (يراه السائق)</th><th>الاختيارات (يراها الكاشير)</th><th>يصرفه</th><th className="num">الزيادة المسموحة</th><th>الحالة</th><th /></tr></thead>
          <tbody>{kinds.map((k) => (
            <tr key={k.id} className={k.active ? undefined : 'off'}>
              <td>{k.name_ar} <span className="muted small ltr">{k.code}</span></td>
              <td data-testid={`options-${k.code}`}>
                <div className="row" style={{ flexWrap: 'wrap', gap: 4 }}>
                  {items.filter((i) => i.food_kind_id === k.id).map((i) => <span key={i.id} className={`badge ${i.active ? 's-active' : 's-suspended'}`}>{i.name_ar}</span>)}
                  <button className="btn small ghost" onClick={() => void addOption(k)}><Plus {...ic} />اختيار</button>
                </div>
              </td>
              <td>{k.station === 'drinks' ? 'المشروبات' : 'الطعام'}</td><td className="num">{k.extra_max}</td>
              <td><span className={`badge ${k.active ? 's-active' : 's-suspended'}`}>{k.active ? 'مفعّل' : 'موقوف'}</span></td>
              <td><button className="btn small ghost" onClick={() => setF({ id: k.id, code: k.code, name_ar: k.name_ar, extra_max: String(k.extra_max), sort: String(k.sort), station: k.station, active: k.active })}><Pencil {...ic} />تعديل</button></td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </div>
  );
}

/**
 * Standard recipe of one item: what one unit takes from the counter's materials. Grams for a material counted by weight,
 * pieces for one counted by number. An item handed out from a meal kind takes only materials of that kind's counter.
 */
function Recipe({ item, station, onClose }: { item: any; station: 'food' | 'drinks' | null; onClose: () => void }) {
  const recipe = useLoad(() => api.get<any>(`/v1/admin/catalog-items/${item.id}/recipe`), [item.id]);
  const mats = useLoad(() => api.get<any[]>('/v1/admin/stock-materials'));
  const [qty, setQty] = useState<Record<string, string>>({});
  const [error, setError] = useState<unknown>();
  useEffect(() => {
    if (recipe.data) setQty(Object.fromEntries(recipe.data.lines.map((l: any) => [l.material_id, String(l.qty)])));
  }, [recipe.data]);
  const inRecipe = (id: string) => (recipe.data?.lines ?? []).some((l: any) => l.material_id === id);
  const list = (mats.data ?? []).filter((m) => (!station || m.station === station) && (m.active || inRecipe(m.id)));
  const bad = Object.values(qty).some((v) => v.trim() !== '' && !(Number(v) > 0));
  const save = async () => {
    setError(undefined);
    const lines = list.filter((m) => (qty[m.id] ?? '').trim() !== '').map((m) => ({ material_id: m.id, qty: Number(qty[m.id]) }));
    try {
      await api.put(`/v1/admin/catalog-items/${item.id}/recipe`, { lines });
      toast(`تم حفظ وصفة «${item.name_ar}»`); onClose();
    } catch (e) { setError(e); }
  };
  return (
    <div className="card" data-testid="recipe">
      <div className="card-head"><h2><ChefHat {...ic} />وصفة «{item.name_ar}»: ما تأخذه الوحدة الواحدة</h2></div>
      <p className="muted small" style={{ marginTop: 0 }}>
        اكتب الكمية في الوحدة الواحدة (كوباية، ساندويتش) واترك الخانة فارغة للخامة التي لا تدخل فيه. الخامة الموزونة بالجرام، والمعدودة بوحدتها.
        المبيعات × الوصفة = الاستهلاك المتوقع، ويُقارن بالجرد في «تقارير الكاشيرات» ← «خامات الطعام والمشروبات».
      </p>
      <ErrorBox error={recipe.error ?? mats.error ?? error} />
      {!recipe.data || !mats.data ? <Spinner /> : !list.length ? (
        <Notice>لا توجد خامات {station === 'food' ? 'للطعام' : station === 'drinks' ? 'للمشروبات' : ''}. أضفها من «تقارير الكاشيرات» ← «قائمة احتياجات الكاشير».</Notice>
      ) : (
        <div className="toolbar">
          {list.map((m) => (
            <Field key={m.id} label={`${m.name_ar}${station ? '' : m.station === 'food' ? ' (طعام)' : ' (مشروبات)'}${m.active ? '' : ' (موقوفة)'}`}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <input inputMode="decimal" style={{ width: 90 }} aria-label={`كمية ${m.name_ar}`} value={qty[m.id] ?? ''} onChange={(e) => setQty({ ...qty, [m.id]: e.target.value })} />
                <span className="muted small">{m.measure === 'weight' ? 'جم' : m.unit_ar}</span>
              </div>
            </Field>
          ))}
        </div>
      )}
      <div className="toolbar">
        <ActionButton disabled={bad || !mats.data} onClick={save}>حفظ الوصفة</ActionButton>
        <button className="btn ghost" onClick={onClose}>إغلاق</button>
      </div>
    </div>
  );
}

// ───────── Catalog (FR-12, BR-6) ─────────
export function Catalog() {
  const list = useLoad(() => api.get('/v1/admin/catalog-items'));
  const food = useLoad(() => api.get<{ kinds: FoodKind[] }>('/v1/admin/food'));
  useLive(api.live, ['config'], () => Promise.all([list.reload(), food.reload()]));
  const kinds = food.data?.kinds ?? [];
  const kindName = (id: string | null) => kinds.find((k) => k.id === id)?.name_ar;
  const empty = { id: '', name_ar: '', category: 'مشروبات', price_points: '', price_cash: '', active: true, food_kind_id: '', branch_ids: [] as string[] };
  const [f, setF] = useState(empty);
  const [recipeOf, setRecipeOf] = useState<any>(null);
  const [error, setError] = useState<unknown>();
  const save = async () => {
    setError(undefined);
    const body = {
      name_ar: f.name_ar, category: f.category, active: f.active, food_kind_id: f.food_kind_id || null,
      price_points: f.price_points ? Number(f.price_points) : null, price_cash_minor: f.price_cash ? toMinor(f.price_cash) : null,
      branch_ids: f.branch_ids,
    };
    try {
      if (f.id) await api.patch(`/v1/admin/catalog-items/${f.id}`, body); else await api.post('/v1/admin/catalog-items', body);
      toast(f.id ? 'تم حفظ الصنف' : 'تمت إضافة الصنف'); setF(empty); await list.reload();
    } catch (e) { setError(e); }
  };
  return (
    <div className="stack">
      <PageHead title="الأصناف والأسعار" sub="ما يُصرف من وجبة الزيارة، وما يمكن شراؤه بالنقاط أو بالرصيد النقدي" />
      <FoodKinds kinds={kinds} items={list.data ?? []} onSaved={() => Promise.all([food.reload(), list.reload()])} />
      <div className="card">
        <div className="card-head"><h2>{f.id ? <><Pencil {...ic} />تعديل صنف</> : <><Plus {...ic} />صنف جديد</>}</h2></div>
        <p className="muted small">الصنف الذي ليس له سعر بالنقاط لا يمكن دفعه بالنقاط (مثل السجائر). الصنف المربوط ببند وجبة بدون أي سعر هو اختيار للوجبة فقط ولا يُباع.</p>
        <div className="toolbar">
          <Field label="الاسم"><input value={f.name_ar} onChange={(e) => setF({ ...f, name_ar: e.target.value })} /></Field>
          <Field label="القسم"><input value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })} /></Field>
          <Field label="السعر بالنقاط"><input inputMode="numeric" value={f.price_points} onChange={(e) => setF({ ...f, price_points: e.target.value })} /></Field>
          <Field label="السعر نقداً (ج.م)"><input inputMode="decimal" value={f.price_cash} onChange={(e) => setF({ ...f, price_cash: e.target.value })} /></Field>
          <Field label="يُصرف من بند"><select value={f.food_kind_id} onChange={(e) => setF({ ...f, food_kind_id: e.target.value })}>
            <option value="">لا يُصرف من الوجبة</option>{kinds.filter((k) => k.active || k.id === f.food_kind_id).map((k) => <option key={k.id} value={k.id}>{k.name_ar}</option>)}
          </select></Field>
          <label className="check"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /> متاح للبيع</label>
          <ActionButton disabled={!f.name_ar || (!f.price_points && !f.price_cash && !f.food_kind_id)} onClick={save}>{f.id ? 'حفظ' : 'إضافة'}</ActionButton>
          {f.id && <button className="btn ghost" onClick={() => setF(empty)}>إلغاء</button>}
        </div>
        <BranchPick value={f.branch_ids} onChange={(branch_ids) => setF({ ...f, branch_ids })} label="يُباع في" hint="بدون اختيار = كل الفروع. الكاشير يرى أصناف فرعه فقط." />
        <ErrorBox error={error} />
      </div>
      {recipeOf && <Recipe key={recipeOf.id} item={recipeOf} station={kinds.find((k) => k.id === recipeOf.food_kind_id)?.station ?? null} onClose={() => { setRecipeOf(null); void list.reload(); }} />}
      {list.loading && !list.data ? <Spinner /> : !list.data?.length ? <Empty icon={<Package {...ic} />}>لا توجد أصناف</Empty> : (
        <div className="table-wrap"><table>
          <thead><tr><th>الصنف</th><th>القسم</th><th>من الوجبة</th><th className="num">نقاط</th><th className="num">نقدي</th><th>الوصفة</th><th>الحالة</th><th /></tr></thead>
          <tbody>{list.data.map((i: any) => (
            <tr key={i.id} className={i.active ? undefined : 'off'}>
              <td>{i.name_ar}{i.branch_names?.length > 0 && <div className="muted small">في: {whereText(i.branch_names)}</div>}</td><td>{i.category}</td><td>{kindName(i.food_kind_id) ?? '—'}</td><td className="num">{i.price_points ?? '—'}</td><td className="num">{i.price_cash_minor ? fmtMoney(i.price_cash_minor) : '—'}</td>
              <td>{i.recipe_count ? `${i.recipe_count} ${i.recipe_count === 1 ? 'خامة' : 'خامات'}` : <span className="muted small">بلا وصفة</span>}</td>
              <td><span className={`badge ${i.active ? 's-active' : 's-suspended'}`}>{!i.active ? 'موقوف' : i.price_points == null && i.price_cash_minor == null ? 'اختيار وجبة فقط' : 'متاح'}</span></td>
              <td><button className="btn small ghost" onClick={() => { setF({ id: i.id, name_ar: i.name_ar, category: i.category, price_points: i.price_points ? String(i.price_points) : '', price_cash: pounds(i.price_cash_minor), active: i.active, food_kind_id: i.food_kind_id ?? '', branch_ids: i.branch_ids ?? [] }); window.scrollTo({ top: 0, behavior: 'smooth' }); }}><Pencil {...ic} />تعديل</button>
                <button className="btn small ghost" data-testid={`recipe-${i.name_ar}`} onClick={() => { setRecipeOf(i); window.scrollTo({ top: 0, behavior: 'smooth' }); }}><ChefHat {...ic} />الوصفة</button></td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </div>
  );
}

// ───────── Staff and scanner devices (FR-4) ─────────
export const STATION_AR: Record<string, string> = { gate: 'موظف الإكرامية', food: 'كاشير الطعام', drinks: 'كاشير المشروبات', kitchen: 'كاشير المطبخ' };
export const ROLE_AR: Record<string, string> = { owner: 'المالك', admin: 'مدير', scanner: 'كاشير' };

export function Staff() {
  const staff = useLoad(() => api.get('/v1/admin/staff'));
  const devices = useLoad(() => api.get('/v1/admin/scanner-devices'));
  const branchList = useLoad(() => api.get<Branch[]>('/v1/admin/branches'));
  useLive(api.live, ['staff', 'branches'], () => Promise.all([staff.reload(), devices.reload(), branchList.reload()]));
  // A branch manager works in their own branch only; the owner and untied admins pick one.
  const mine = myBranch();
  const open = (branchList.data ?? []).filter((b) => b.active);
  const defaultBranch = mine ?? open.find((b) => b.main)?.id ?? open[0]?.id ?? '';
  const pickBranch = !mine && (branchList.data?.length ?? 0) > 1;
  const blankStaff = { name: '', role: 'scanner', station: 'gate', phone: '', email: '', password: '', branch_id: '' };
  const [s, setS] = useState(blankStaff);
  const [d, setD] = useState({ name: '', staff_ids: [] as string[], branch_id: '' });
  const [created, setCreated] = useState<{ id: string; device_secret: string; name: string } | null>(null);
  const [error, setError] = useState<unknown>();
  const staffBranch = s.branch_id || (s.role === 'admin' ? '' : defaultBranch);
  const deviceBranch = d.branch_id || defaultBranch;
  const scanners = (staff.data ?? []).filter((u: any) => u.role === 'scanner' && u.status === 'active' && (!deviceBranch || u.branch_id === deviceBranch));
  const branchName = (id?: string | null) => (branchList.data ?? []).find((b) => b.id === id)?.name_ar;

  return (
    <div className="stack">
      <PageHead title="الموظفون والأجهزة" sub="يدخل الكاشير على تطبيقه فقط من جهاز مربوط ومسموح له به" />
      <div className="grid-2">
        <div className="card">
          <div className="card-head"><h2><UserPlus {...ic} />موظف جديد</h2></div>
          <Field label="الاسم"><input value={s.name} onChange={(e) => setS({ ...s, name: e.target.value })} /></Field>
          <Field label="الدور"><select value={s.role === 'admin' ? 'admin' : s.station} onChange={(e) => setS({ ...s, ...(e.target.value === 'admin' ? { role: 'admin', station: 'gate' } : { role: 'scanner', station: e.target.value }) })}>
            <option value="gate">موظف الإكرامية (مسح ومكافآت وسحوبات)</option><option value="food">كاشير الطعام (يصرف الساندويتش وما شابه)</option><option value="drinks">كاشير المشروبات (يصرف المياه والمشروبات)</option>{isOwner() && <option value="admin">مدير (لوحة الإدارة)</option>}
          </select></Field>
          {pickBranch && (s.role === 'scanner' ? (
            <Field label="الفرع"><select value={staffBranch} onChange={(e) => setS({ ...s, branch_id: e.target.value })}>
              {open.map((b) => <option key={b.id} value={b.id}>{b.name_ar}</option>)}
            </select></Field>
          ) : (
            <Field label="الفرع" hint="مدير لفرع واحد يرى فرعه فقط"><select value={s.branch_id} onChange={(e) => setS({ ...s, branch_id: e.target.value })}>
              <option value="">كل الفروع</option>{open.map((b) => <option key={b.id} value={b.id}>مدير {b.name_ar}</option>)}
            </select></Field>
          ))}
          <Field label="الهاتف"><input type="tel" value={s.phone} onChange={(e) => setS({ ...s, phone: e.target.value })} /></Field>
          {s.role === 'admin' && <Field label="البريد الإلكتروني"><input type="email" value={s.email} onChange={(e) => setS({ ...s, email: e.target.value })} /></Field>}
          <Field label="كلمة المرور" hint="8 أحرف على الأقل"><input type="password" value={s.password} onChange={(e) => setS({ ...s, password: e.target.value })} /></Field>
          <ActionButton disabled={!s.name || s.password.length < 8 || (!s.phone && !s.email)} done="تمت إضافة الموظف" onClick={async () => {
            setError(undefined);
            try {
              await api.post('/v1/admin/staff', { name: s.name, role: s.role, ...(s.role === 'scanner' ? { station: s.station } : {}), password: s.password, ...(s.phone ? { phone: s.phone } : {}), ...(s.email ? { email: s.email } : {}), ...(staffBranch ? { branch_id: staffBranch } : {}) });
              setS(blankStaff); await staff.reload();
            } catch (e) { setError(e); throw e; }
          }}><Plus {...ic} />إضافة الموظف</ActionButton>
        </div>
        <div className="card">
          <div className="card-head"><h2><MonitorSmartphone {...ic} />جهاز كاشير جديد</h2></div>
          {created ? <Pairing created={created} onDone={() => setCreated(null)} /> : (
            <>
              <Field label="اسم الجهاز"><input value={d.name} onChange={(e) => setD({ ...d, name: e.target.value })} placeholder="مثال: كاشير المطعم" /></Field>
              {pickBranch && <Field label="فرع الجهاز" hint="يدخل عليه كاشيرات هذا الفرع فقط"><select value={deviceBranch} onChange={(e) => setD({ ...d, branch_id: e.target.value, staff_ids: [] })}>
                {open.map((b) => <option key={b.id} value={b.id}>{b.name_ar}</option>)}
              </select></Field>}
              <div className="field">
                <span className="field-label">الموظفون المسموح لهم</span>
                {!scanners.length ? <span className="muted small">{pickBranch ? 'لا يوجد كاشير في هذا الفرع بعد' : 'أضف موظف كاشير أولاً'}</span> : scanners.map((u: any) => (
                  <label key={u.id} className="check"><input type="checkbox" checked={d.staff_ids.includes(u.id)}
                    onChange={(e) => setD({ ...d, staff_ids: e.target.checked ? [...d.staff_ids, u.id] : d.staff_ids.filter((x) => x !== u.id) })} /> {u.name}</label>
                ))}
              </div>
              <ActionButton disabled={!d.name} onClick={async () => {
                setError(undefined);
                try { const r = await api.post('/v1/admin/scanner-devices', { name: d.name, staff_ids: d.staff_ids, ...(deviceBranch ? { branch_id: deviceBranch } : {}) }); setCreated(r); setD({ name: '', staff_ids: [], branch_id: '' }); await devices.reload(); await staff.reload(); } catch (e) { setError(e); throw e; }
              }}><Plus {...ic} />إنشاء الجهاز ورمز الربط</ActionButton>
            </>
          )}
        </div>
      </div>
      <ErrorBox error={error} />
      <div className="card">
        <div className="card-head"><h2><Users {...ic} />الموظفون</h2></div>
        {staff.loading && !staff.data ? <Spinner /> : (
          <div className="table-wrap"><table>
            <thead><tr><th>الاسم</th><th>الدور</th><th>الفرع</th><th>الدخول</th><th>الأجهزة</th><th>الحالة</th><th /></tr></thead>
            <tbody>{staff.data?.map((u: any) => (
              <tr key={u.id}>
                <td><div className="row" style={{ flexWrap: 'nowrap' }}><CircleUserRound {...ic} color="var(--muted)" /><b>{u.name}</b></div></td>
                <td><span className={`chip ${u.role === 'owner' ? 'red' : ''}`}>{u.role === 'scanner' ? STATION_AR[u.station] : ROLE_AR[u.role]}</span></td>
                <td>{u.branch_name ?? (u.role === 'scanner' ? '—' : 'كل الفروع')}</td>
                <td className="ltr">{u.email ?? u.phone}</td><td>{u.devices.map((x: any) => x.name).join('، ') || '—'}</td><td><Badge status={u.status} /></td>
                <td>{u.role !== 'owner' && (u.role === 'scanner' || isOwner()) && <div className="row" style={{ flexWrap: 'nowrap' }}>
                  <ActionButton className={`btn small ${u.status === 'active' ? 'danger' : 'secondary'}`}
                    confirm={u.status === 'active' ? `إيقاف ${u.name}؟` : undefined} confirmBody="ستُلغى جلساته الحالية ولن يتمكن من الدخول حتى إعادة التفعيل."
                    done={u.status === 'active' ? 'تم إيقاف الموظف' : 'تم تفعيل الموظف'}
                    onClick={async () => { await api.patch(`/v1/admin/staff/${u.id}`, { status: u.status === 'active' ? 'suspended' : 'active' }); await staff.reload(); }}>
                    {u.status === 'active' ? 'إيقاف' : 'تفعيل'}</ActionButton>
                  {u.role === 'scanner' && <select value={u.station} aria-label={`عمل ${u.name}`} onChange={async (e) => {
                    const to = e.target.value;
                    if (!(await askConfirm(`تحويل ${u.name} إلى «${STATION_AR[to]}»؟`, { body: 'تتغير صلاحياته وشاشات تطبيقه فوراً، بدون تسجيل خروج.' }))) return;
                    try { await api.patch(`/v1/admin/staff/${u.id}`, { station: to }); toast(`أصبح ${u.name} «${STATION_AR[to]}»`); } catch (err) { toast(errorText(err), 'error'); }
                    await staff.reload();
                  }}>{['gate', 'food', 'drinks'].map((s) => <option key={s} value={s}>{STATION_AR[s]}</option>)}</select>}
                  {pickBranch && (u.role === 'scanner' || (u.role === 'admin' && isOwner())) && <select value={u.branch_id ?? ''} aria-label={`فرع ${u.name}`} onChange={async (e) => {
                    const to = e.target.value || null;
                    const where = to ? branchName(to) : 'كل الفروع';
                    const body = u.role === 'scanner' ? 'تُفك أجهزة فرعه القديم عنه ويحتاج جهازاً في الفرع الجديد. ما سجله من قبل يبقى لفرعه القديم.' : to ? 'يرى ويقرر في هذا الفرع فقط.' : 'يرى كل الفروع.';
                    if (!(await askConfirm(`نقل ${u.name} إلى «${where}»؟`, { body }))) return;
                    try { await api.patch(`/v1/admin/staff/${u.id}`, { branch_id: to }); toast(`أصبح ${u.name} في «${where}»`); } catch (err) { toast(errorText(err), 'error'); }
                    await staff.reload(); await devices.reload();
                  }}>{u.role === 'admin' && <option value="">كل الفروع</option>}{open.map((b) => <option key={b.id} value={b.id}>{b.name_ar}</option>)}</select>}
                  <ActionButton className="btn small ghost" onClick={async () => {
                    const p = await askText(`كلمة مرور جديدة لـ ${u.name}`, { label: 'كلمة المرور الجديدة', type: 'password', minLength: 8, body: 'ستُلغى جلساته الحالية ويدخل بكلمة المرور الجديدة.' });
                    if (p) { await api.patch(`/v1/admin/staff/${u.id}`, { password: p }); toast('تم تغيير كلمة المرور'); }
                  }}><KeyRound {...ic} />كلمة المرور</ActionButton>
                </div>}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </div>
      <div className="card">
        <div className="card-head"><h2><MonitorSmartphone {...ic} />أجهزة الكاشير</h2></div>
        {devices.loading && !devices.data ? <Spinner /> : !devices.data?.length ? <Empty icon={<MonitorSmartphone {...ic} />}>لا توجد أجهزة</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>الجهاز</th><th>الفرع</th><th>الموظفون</th><th>آخر ظهور</th><th>آخر مزامنة</th><th>الحالة</th><th /></tr></thead>
            <tbody>{devices.data.map((x: any) => (
              <tr key={x.id}>
                <td><b>{x.name}</b></td><td>{x.branch_name}</td><td>{x.staff.map((u: any) => u.name).join('، ') || '—'}</td>
                <td>{x.last_seen_at ? fmtDateTime(x.last_seen_at) : '—'}</td><td>{x.last_sync_at ? fmtDateTime(x.last_sync_at) : '—'}</td><td><Badge status={x.status} /></td>
                <td>{x.status === 'active' && <ActionButton className="btn small danger" confirm={`إلغاء الجهاز «${x.name}»؟`} confirmBody="استخدم هذا عند فقد الجهاز أو سرقته. أي عمليات منه بعد الإلغاء سترفض."
                  done="تم إلغاء الجهاز" onClick={async () => { await api.post(`/v1/admin/scanner-devices/${x.id}/revoke`); await devices.reload(); }}>إلغاء الجهاز</ActionButton>}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </div>
    </div>
  );
}

/** Shows the one-time pairing QR (tf-device:v1:<id>:<secret>) for the scanner app to scan. */
function Pairing({ created, onDone }: { created: { id: string; device_secret: string; name: string }; onDone: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [manual, setManual] = useState(false);
  useEffect(() => {
    if (canvas.current) void QRCode.toCanvas(canvas.current, `tf-device:v1:${created.id}:${created.device_secret}`, { margin: 1, scale: 6, color: { dark: '#141b5e', light: '#ffffff' } });
  }, [created]);
  return (
    <div className="stack center">
      <Notice kind="ok">تم إنشاء «{created.name}». افتح تطبيق الكاشير على الجهاز واختر «مسح رمز الربط».</Notice>
      <div className="qr-frame" style={{ display: 'inline-block', margin: '0 auto' }}><canvas ref={canvas} /></div>
      <p className="muted small">يظهر هذا الرمز مرة واحدة فقط ولا يمكن استرجاعه. إذا فُقد، ألغِ الجهاز وأنشئ واحداً جديداً.</p>
      {manual ? (
        <div style={{ textAlign: 'start' }}>
          <div className="small muted">معرّف الجهاز</div><div className="secret">{created.id}</div>
          <div className="small muted" style={{ marginTop: '.5rem' }}>الرمز السري</div><div className="secret">{created.device_secret}</div>
        </div>
      ) : <button className="btn ghost small" onClick={() => setManual(true)}><KeyRound {...ic} />عرض البيانات للإدخال اليدوي</button>}
      <button className="btn block" onClick={onDone}><CheckCircle2 {...ic} />تم الربط</button>
    </div>
  );
}

// ───────── Settings ─────────
type Num = { key: string; label: string; unit?: 'min' | 'sec' | 'sec60' | 'h' | 'pct' | 'money' | 'count'; offline?: boolean };
export const FIELDS: Num[] = [
  { key: 'cooldownMinutes', label: 'فترة الانتظار بين مكافأتين', unit: 'min' },
  { key: 'scannerDailyGrantCap', label: 'حد المكافآت اليومي لكل ماسح', unit: 'count' },
  { key: 'scannerDailyCashCapMinor', label: 'حد النقدي اليومي لكل ماسح', unit: 'money' },
  { key: 'rewardOverrideMaxPct', label: 'أقصى تعديل يدوي لقيمة المكافأة', unit: 'pct' },
  { key: 'minWithdrawalMinor', label: 'الحد الأدنى للسحب', unit: 'money' },
  { key: 'newDestinationCooldownHours', label: 'فترة الأمان لوجهة سحب جديدة', unit: 'h' },
  { key: 'orderConfirmTimeoutSec', label: 'مهلة تأكيد السائق للطلب', unit: 'sec' },
  { key: 'qrWindowSec', label: 'صلاحية رمز QR إذا لم يُمسح', unit: 'sec60' },
  { key: 'foodValidHours', label: 'صلاحية وجبة الزيارة', unit: 'h' },
  { key: 'kitchenDailyExtraCap', label: 'أقصى زيادة طعام يومياً لكل كاشير مطبخ', unit: 'count' },
  { key: 'maxOfflineHours', label: 'أقصى مدة عمل بدون إنترنت', unit: 'h', offline: true },
  { key: 'maxGrantsPerDevice', label: 'أقصى مكافآت بدون إنترنت لكل جهاز', unit: 'count', offline: true },
  { key: 'maxCashPerDeviceMinor', label: 'أقصى نقدي بدون إنترنت لكل جهاز', unit: 'money', offline: true },
  { key: 'purchaseCapPointsPerDriver', label: 'أقصى مشتريات بالنقاط بدون إنترنت لكل سائق', unit: 'count', offline: true },
  { key: 'purchaseCapCashMinorPerDriver', label: 'أقصى مشتريات نقدية بدون إنترنت لكل سائق', unit: 'money', offline: true },
];
export const UNIT: Record<string, string> = { min: 'دقيقة', sec: 'ثانية', sec60: 'دقيقة', h: 'ساعة', pct: '٪', money: 'ج.م', count: '' };

export function Settings() {
  const r = useLoad(() => api.get('/v1/admin/settings'));
  const [form, setForm] = useState<Record<string, string>>({});
  const [flags, setFlags] = useState({ requirePlatePhotoForCash: false, cashPurchasesEnabled: false, pointsSpendingEnabled: false });
  const [name, setName] = useState('');
  const [error, setError] = useState<unknown>();
  const owner = isOwner();

  useEffect(() => {
    if (!r.data) return;
    const s = r.data.settings;
    setName(r.data.name);
    setForm(Object.fromEntries(FIELDS.map((f) => {
      const v = f.offline ? s.offline[f.key] : s[f.key];
      return [f.key, String(f.unit === 'money' ? v / 100 : f.unit === 'sec60' ? Math.round(v / 60) : v)];
    })));
    setFlags({ requirePlatePhotoForCash: s.requirePlatePhotoForCash, cashPurchasesEnabled: s.offline.cashPurchasesEnabled, pointsSpendingEnabled: s.pointsSpendingEnabled });
  }, [r.data]);

  const save = async () => {
    setError(undefined);
    const settings: any = { requirePlatePhotoForCash: flags.requirePlatePhotoForCash, pointsSpendingEnabled: flags.pointsSpendingEnabled, offline: { cashPurchasesEnabled: flags.cashPurchasesEnabled } };
    for (const f of FIELDS) {
      const v = f.unit === 'money' ? toMinor(form[f.key] ?? '0') : Math.round(Number(form[f.key]) * (f.unit === 'sec60' ? 60 : 1));
      if (f.offline) settings.offline[f.key] = v; else settings[f.key] = v;
    }
    try { await api.patch('/v1/admin/settings', { name, settings }); toast('تم حفظ الإعدادات'); await r.reload(); } catch (e) { setError(e); }
  };

  if (r.loading && !r.data) return <Spinner />;
  return (
    <div className="stack">
      <PageHead title="الإعدادات" sub="قواعد المكافآت والحدود والعمل بدون إنترنت" />
      {!owner && <Notice>التعديل متاح للمالك فقط.</Notice>}
      <div className="card">
        <Field label="اسم الاستراحة"><input value={name} disabled={!owner} onChange={(e) => setName(e.target.value)} /></Field>
        <div className="grid-2">
          {FIELDS.map((f) => (
            <Field key={f.key} label={`${f.label}${UNIT[f.unit ?? ''] ? ` (${UNIT[f.unit ?? '']})` : ''}`}>
              <input inputMode="decimal" disabled={!owner} value={form[f.key] ?? ''} onChange={(e) => setForm({ ...form, [f.key]: e.target.value })} />
            </Field>
          ))}
        </div>
        <label className="check"><input type="checkbox" disabled={!owner} checked={flags.requirePlatePhotoForCash} onChange={(e) => setFlags({ ...flags, requirePlatePhotoForCash: e.target.checked })} /> طلب صورة اللوحة عند منح النقدي</label>
        <label className="check"><input type="checkbox" disabled={!owner} checked={flags.pointsSpendingEnabled} onChange={(e) => setFlags({ ...flags, pointsSpendingEnabled: e.target.checked })} /> الشراء بالنقاط (عند الإيقاف تُجمع النقاط ولا يُشترى بها، والمطبخ يصرف من وجبة الزيارة)</label>
        <label className="check"><input type="checkbox" disabled={!owner} checked={flags.cashPurchasesEnabled} onChange={(e) => setFlags({ ...flags, cashPurchasesEnabled: e.target.checked })} /> السماح بالشراء بالرصيد النقدي بدون إنترنت</label>
        <ErrorBox error={error ?? r.error} />
        {owner && <ActionButton onClick={save}>حفظ الإعدادات</ActionButton>}
      </div>
      {r.data && <PayoutMethods settings={r.data.settings} owner={owner} onSaved={r.reload} />}
      {r.data && <DriverViewCard settings={r.data.settings} owner={owner} onSaved={r.reload} />}
      {owner && (
        <div className="card">
          <div className="card-head"><h2><ShieldCheck {...ic} />مطابقة السجل المحاسبي</h2></div>
          <p className="muted small">تعمل تلقائياً كل ليلة. يمكنك تشغيلها الآن للتأكد من سلامة الأرصدة.</p>
          <Reconcile />
        </div>
      )}
      {owner && <StagingReset />}
    </div>
  );
}

const PAYOUT_ORDER = ['cash', 'instapay', 'wallet', 'bank'];
const PAYOUT_HINT: Record<string, string> = {
  cash: 'يستلم السائق المبلغ من موظف الإكرامية',
  instapay: 'تحويل إلى حساب إنستاباي السائق',
  wallet: 'فودافون كاش وغيرها من المحافظ',
  bank: 'تحويل إلى حساب بنكي',
};

/** One switch per way of paying a driver; each change is saved at once. Pending requests keep their method. */
function PayoutMethods({ settings, owner, onSaved }: { settings: any; owner: boolean; onSaved: () => unknown }) {
  const [on, setOn] = useState<Record<string, boolean>>(settings.withdrawalMethods ?? {});
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => setOn(settings.withdrawalMethods ?? {}), [settings]);
  const flip = async (k: string, v: boolean) => {
    setBusy(k); setOn({ ...on, [k]: v });
    try {
      await api.patch('/v1/admin/settings', { settings: { withdrawalMethods: { [k]: v } } });
      toast(v ? `تم تفعيل «${WITHDRAWAL_METHODS[k]}»` : `تم إيقاف «${WITHDRAWAL_METHODS[k]}»`);
      await onSaved();
    } catch (e) { setOn(settings.withdrawalMethods ?? {}); toast(errorText(e), 'error'); } finally { setBusy(null); }
  };
  const count = PAYOUT_ORDER.filter((k) => on[k] !== false).length;
  return (
    <div className="card" data-testid="payout-methods">
      <div className="card-head"><h2><Banknote {...ic} />طرق صرف المال للسائق</h2></div>
      <p className="muted small" style={{ marginTop: 0 }}>
        الطريقة المتوقفة تختفي من تطبيق السائق ومن شاشة السحب عند موظف الإكرامية. الطلبات المرسلة قبل الإيقاف تبقى ويمكن صرفها.</p>
      {!count && <Notice kind="warn">كل الطرق متوقفة: لن يستطيع أي سائق طلب سحب حتى تفعّل طريقة واحدة على الأقل.</Notice>}
      {PAYOUT_ORDER.map((k) => (
        <label key={k} className="switch">
          <span><span style={{ display: 'block' }}>{WITHDRAWAL_METHODS[k]}</span><span className="muted small" style={{ fontWeight: 400 }}>{PAYOUT_HINT[k]}</span></span>
          <span className="switch-state">{on[k] !== false ? 'مفعّلة' : 'متوقفة'}</span>
          <input type="checkbox" role="switch" aria-label={WITHDRAWAL_METHODS[k]} disabled={!owner || busy !== null} checked={on[k] !== false} onChange={(e) => void flip(k, e.target.checked)} />
          <span className="knob" />
        </label>
      ))}
    </div>
  );
}

const VIEW_PARTS: [string, string, string][] = [
  ['points', 'النقاط', 'رصيد النقاط في الصفحة الرئيسية، ومبالغها في السجل والإشعارات'],
  ['cash', 'الرصيد النقدي', 'الرصيد النقدي في الصفحة الرئيسية وصفحة السحب، ومبالغه في السجل والإشعارات. يبقى السحب متاحاً'],
  ['food', 'الطعام والشراب', 'بطاقة «وجبتك» أو «حصتك اليوم» وسجل الوجبات'],
  ['rank', 'مركزه في الترتيب', 'مركز السائق وعدد مرات وصوله مع وفد هذا الشهر'],
  ['rankList', 'قائمة الترتيب', 'قائمة العشرة الأوائل هذا الشهر'],
];

/** What the driver app shows. Seeing only: rewards, food and the ranking go on unchanged. Each change is saved at once. */
function DriverViewCard({ settings, owner, onSaved }: { settings: any; owner: boolean; onSaved: () => unknown }) {
  const [on, setOn] = useState<Record<string, boolean>>(settings.driverView ?? {});
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => setOn(settings.driverView ?? {}), [settings]);
  const flip = async (k: string, label: string, v: boolean) => {
    setBusy(k); setOn({ ...on, [k]: v });
    try {
      await api.patch('/v1/admin/settings', { settings: { driverView: { [k]: v } } });
      toast(v ? `«${label}» يظهر للسائق الآن` : `تم إخفاء «${label}» عن السائق`);
      await onSaved();
    } catch (e) { setOn(settings.driverView ?? {}); toast(errorText(e), 'error'); } finally { setBusy(null); }
  };
  return (
    <div className="card" data-testid="driver-view">
      <div className="card-head"><h2><Eye {...ic} />ما يراه السائق في تطبيقه</h2></div>
      <p className="muted small" style={{ marginTop: 0 }}>
        للرؤية فقط: الإخفاء لا يوقف المكافآت ولا الوجبات ولا الترتيب، ولا يمنع السحب أو الصرف عند الكاشير. يتغير التطبيق المفتوح فوراً.</p>
      {VIEW_PARTS.map(([k, label, hint]) => (
        <label key={k} className="switch">
          <span><span style={{ display: 'block' }}>{label}</span><span className="muted small" style={{ fontWeight: 400 }}>{hint}</span></span>
          <span className="switch-state">{on[k] !== false ? 'يظهر' : 'مخفي'}</span>
          <input type="checkbox" role="switch" aria-label={label} disabled={!owner || busy !== null} checked={on[k] !== false} onChange={(e) => void flip(k, label, e.target.checked)} />
          <span className="knob" />
        </label>
      ))}
    </div>
  );
}

function Reconcile() {
  const [res, setRes] = useState<{ ok: boolean; violations: unknown[] } | null>(null);
  return (
    <div className="stack">
      <ActionButton className="btn secondary" onClick={async () => setRes(await api.post('/v1/admin/reconcile'))}>تشغيل المطابقة</ActionButton>
      {res && (res.ok ? <Notice kind="ok">السجل سليم: كل العمليات متوازنة وكل الأرصدة مطابقة.</Notice>
        : <Notice kind="error">يوجد خلل: <pre className="ltr">{JSON.stringify(res.violations, null, 2)}</pre></Notice>)}
    </div>
  );
}
