import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  Car, CheckCircle2, CircleUserRound, KeyRound, MonitorSmartphone, Package, Pencil, Plus, ShieldCheck, UserPlus, Users,
} from 'lucide-react';
import { ActionButton, askText, Badge, Empty, ErrorBox, Field, fmtDateTime, fmtMoney, fmtPoints, ic, Notice, PageHead, Spinner, toast, toMinor, useLoad } from '@tf/web-common';
import { api, isOwner } from '../lib';

const pounds = (minor: number | null | undefined) => (minor == null ? '' : String(minor / 100));

// ───────── Catalog (FR-12, BR-6) ─────────
export function Catalog() {
  const list = useLoad(() => api.get('/v1/admin/catalog-items'));
  const empty = { id: '', name_ar: '', category: 'مشروبات', price_points: '', price_cash: '', active: true };
  const [f, setF] = useState(empty);
  const [error, setError] = useState<unknown>();
  const save = async () => {
    setError(undefined);
    const body = {
      name_ar: f.name_ar, category: f.category, active: f.active,
      price_points: f.price_points ? Number(f.price_points) : null, price_cash_minor: f.price_cash ? toMinor(f.price_cash) : null,
    };
    try {
      if (f.id) await api.patch(`/v1/admin/catalog-items/${f.id}`, body); else await api.post('/v1/admin/catalog-items', body);
      toast(f.id ? 'تم حفظ الصنف' : 'تمت إضافة الصنف'); setF(empty); await list.reload();
    } catch (e) { setError(e); }
  };
  return (
    <div className="stack">
      <PageHead title="الأصناف والأسعار" sub="ما يمكن للسائق شراؤه بالنقاط أو بالرصيد النقدي" />
      <div className="card">
        <div className="card-head"><h2>{f.id ? <><Pencil {...ic} />تعديل صنف</> : <><Plus {...ic} />صنف جديد</>}</h2></div>
        <p className="muted small">الصنف الذي ليس له سعر بالنقاط لا يمكن دفعه بالنقاط (مثل السجائر).</p>
        <div className="toolbar">
          <Field label="الاسم"><input value={f.name_ar} onChange={(e) => setF({ ...f, name_ar: e.target.value })} /></Field>
          <Field label="القسم"><input value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })} /></Field>
          <Field label="السعر بالنقاط"><input inputMode="numeric" value={f.price_points} onChange={(e) => setF({ ...f, price_points: e.target.value })} /></Field>
          <Field label="السعر نقداً (ج.م)"><input inputMode="decimal" value={f.price_cash} onChange={(e) => setF({ ...f, price_cash: e.target.value })} /></Field>
          <label className="check"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /> متاح للبيع</label>
          <ActionButton disabled={!f.name_ar || (!f.price_points && !f.price_cash)} onClick={save}>{f.id ? 'حفظ' : 'إضافة'}</ActionButton>
          {f.id && <button className="btn ghost" onClick={() => setF(empty)}>إلغاء</button>}
        </div>
        <ErrorBox error={error} />
      </div>
      {list.loading && !list.data ? <Spinner /> : !list.data?.length ? <Empty icon={<Package {...ic} />}>لا توجد أصناف</Empty> : (
        <div className="table-wrap"><table>
          <thead><tr><th>الصنف</th><th>القسم</th><th className="num">نقاط</th><th className="num">نقدي</th><th>الحالة</th><th /></tr></thead>
          <tbody>{list.data.map((i: any) => (
            <tr key={i.id} style={{ opacity: i.active ? 1 : 0.5 }}>
              <td>{i.name_ar}</td><td>{i.category}</td><td className="num">{i.price_points ?? '—'}</td><td className="num">{i.price_cash_minor ? fmtMoney(i.price_cash_minor) : '—'}</td>
              <td><span className={`badge ${i.active ? 's-active' : 's-suspended'}`}>{i.active ? 'متاح' : 'موقوف'}</span></td>
              <td><button className="btn small ghost" onClick={() => { setF({ id: i.id, name_ar: i.name_ar, category: i.category, price_points: i.price_points ? String(i.price_points) : '', price_cash: pounds(i.price_cash_minor), active: i.active }); window.scrollTo({ top: 0, behavior: 'smooth' }); }}><Pencil {...ic} />تعديل</button></td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </div>
  );
}

// ───────── Vehicle classes (BR-4) ─────────
/** One fixed row per companion type: food points per visit, never cash. */
function CompanionPoints({ rows, onSaved }: { rows: any[]; onSaved: () => Promise<unknown> }) {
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
              onChange={(e) => setEdit({ ...edit, [r.id]: e.target.value.replace(/\D/g, '') })} /></Field>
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

export function VehicleClasses() {
  const list = useLoad(() => api.get('/v1/admin/vehicle-classes'));
  const vehicles = (list.data ?? []).filter((v: any) => v.member_type === 'driver');
  const companions = (list.data ?? []).filter((v: any) => v.member_type !== 'driver');
  const empty = { id: '', code: '', name_ar: '', reward_points: '', reward_cash: '', active: true };
  const [f, setF] = useState(empty);
  const [error, setError] = useState<unknown>();
  const save = async () => {
    setError(undefined);
    const body = { code: f.code, name_ar: f.name_ar, reward_points: Number(f.reward_points), reward_cash_minor: toMinor(f.reward_cash || 0), active: f.active };
    try {
      if (f.id) await api.patch(`/v1/admin/vehicle-classes/${f.id}`, body); else await api.post('/v1/admin/vehicle-classes', body);
      toast(f.id ? 'تم حفظ الفئة' : 'تمت إضافة الفئة'); setF(empty); await list.reload();
    } catch (e) { setError(e); }
  };
  return (
    <div className="stack">
      <PageHead title="الفئات والنقاط" sub="قيمة المكافأة حسب نوع المركبة أو نوع المرافق. التغيير يسري على الزيارات الجديدة فقط." />
      <div className="card">
        <div className="card-head"><h2>{f.id ? <><Pencil {...ic} />تعديل فئة</> : <><Plus {...ic} />فئة جديدة</>}</h2></div>
        <p className="muted small">النقاط تُمنح عند حضور السائق. النقدي يُضاف فقط إذا كانت المركبة تحمل ركاباً.</p>
        <div className="toolbar">
          <Field label="الرمز"><input className="ltr" value={f.code} onChange={(e) => setF({ ...f, code: e.target.value.toUpperCase() })} placeholder="MINIBUS" /></Field>
          <Field label="الاسم"><input value={f.name_ar} onChange={(e) => setF({ ...f, name_ar: e.target.value })} placeholder="ميكروباص" /></Field>
          <Field label="نقاط الحضور"><input inputMode="numeric" value={f.reward_points} onChange={(e) => setF({ ...f, reward_points: e.target.value })} /></Field>
          <Field label="النقدي مع الركاب (ج.م)"><input inputMode="decimal" value={f.reward_cash} onChange={(e) => setF({ ...f, reward_cash: e.target.value })} /></Field>
          <label className="check"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /> مفعّلة</label>
          <ActionButton disabled={!f.code || !f.name_ar || f.reward_points === ''} onClick={save}>{f.id ? 'حفظ' : 'إضافة'}</ActionButton>
          {f.id && <button className="btn ghost" onClick={() => setF(empty)}>إلغاء</button>}
        </div>
        <ErrorBox error={error} />
      </div>
      {list.loading && !list.data ? <Spinner /> : !vehicles.length ? <Empty icon={<Car {...ic} />}>أضف فئة واحدة على الأقل قبل تسجيل السائقين</Empty> : (
        <div className="table-wrap"><table>
          <thead><tr><th>الرمز</th><th>الاسم</th><th>نقاط الحضور</th><th>النقدي مع الركاب</th><th>الحالة</th><th /></tr></thead>
          <tbody>{vehicles.map((v: any) => (
            <tr key={v.id} style={{ opacity: v.active ? 1 : 0.5 }}>
              <td className="ltr">{v.code}</td><td>{v.name_ar}</td><td>{fmtPoints(v.reward_points)}</td><td>{fmtMoney(v.reward_cash_minor)}</td><td><span className={`badge ${v.active ? 's-active' : 's-suspended'}`}>{v.active ? 'مفعّلة' : 'موقوفة'}</span></td>
              <td><button className="btn small ghost" onClick={() => { setF({ id: v.id, code: v.code, name_ar: v.name_ar, reward_points: String(v.reward_points), reward_cash: pounds(v.reward_cash_minor), active: v.active }); window.scrollTo({ top: 0, behavior: 'smooth' }); }}><Pencil {...ic} />تعديل</button></td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {companions.length > 0 && <CompanionPoints rows={companions} onSaved={list.reload} />}
    </div>
  );
}

// ───────── Staff and scanner devices (FR-4) ─────────
export const ROLE_AR: Record<string, string> = { owner: 'المالك', admin: 'مدير', scanner: 'كاشير' };

export function Staff() {
  const staff = useLoad(() => api.get('/v1/admin/staff'));
  const devices = useLoad(() => api.get('/v1/admin/scanner-devices'));
  const [s, setS] = useState({ name: '', role: 'scanner', phone: '', email: '', password: '' });
  const [d, setD] = useState({ name: '', staff_ids: [] as string[] });
  const [created, setCreated] = useState<{ id: string; device_secret: string; name: string } | null>(null);
  const [error, setError] = useState<unknown>();
  const scanners = (staff.data ?? []).filter((u: any) => u.role === 'scanner');

  return (
    <div className="stack">
      <PageHead title="الموظفون والأجهزة" sub="يدخل الكاشير على تطبيقه فقط من جهاز مربوط ومسموح له به" />
      <div className="grid-2">
        <div className="card">
          <div className="card-head"><h2><UserPlus {...ic} />موظف جديد</h2></div>
          <Field label="الاسم"><input value={s.name} onChange={(e) => setS({ ...s, name: e.target.value })} /></Field>
          <Field label="الدور"><select value={s.role} onChange={(e) => setS({ ...s, role: e.target.value })}>
            <option value="scanner">كاشير</option>{isOwner() && <option value="admin">مدير (لوحة الإدارة)</option>}
          </select></Field>
          <Field label="الهاتف"><input type="tel" value={s.phone} onChange={(e) => setS({ ...s, phone: e.target.value })} /></Field>
          {s.role === 'admin' && <Field label="البريد الإلكتروني"><input type="email" value={s.email} onChange={(e) => setS({ ...s, email: e.target.value })} /></Field>}
          <Field label="كلمة المرور" hint="8 أحرف على الأقل"><input type="password" value={s.password} onChange={(e) => setS({ ...s, password: e.target.value })} /></Field>
          <ActionButton disabled={!s.name || s.password.length < 8 || (!s.phone && !s.email)} done="تمت إضافة الموظف" onClick={async () => {
            setError(undefined);
            try {
              await api.post('/v1/admin/staff', { name: s.name, role: s.role, password: s.password, ...(s.phone ? { phone: s.phone } : {}), ...(s.email ? { email: s.email } : {}) });
              setS({ name: '', role: 'scanner', phone: '', email: '', password: '' }); await staff.reload();
            } catch (e) { setError(e); throw e; }
          }}><Plus {...ic} />إضافة الموظف</ActionButton>
        </div>
        <div className="card">
          <div className="card-head"><h2><MonitorSmartphone {...ic} />جهاز كاشير جديد</h2></div>
          {created ? <Pairing created={created} onDone={() => setCreated(null)} /> : (
            <>
              <Field label="اسم الجهاز"><input value={d.name} onChange={(e) => setD({ ...d, name: e.target.value })} placeholder="مثال: كاشير المطعم" /></Field>
              <div className="field">
                <span className="field-label">الموظفون المسموح لهم</span>
                {!scanners.length ? <span className="muted small">أضف موظف كاشير أولاً</span> : scanners.map((u: any) => (
                  <label key={u.id} className="check"><input type="checkbox" checked={d.staff_ids.includes(u.id)}
                    onChange={(e) => setD({ ...d, staff_ids: e.target.checked ? [...d.staff_ids, u.id] : d.staff_ids.filter((x) => x !== u.id) })} /> {u.name}</label>
                ))}
              </div>
              <ActionButton disabled={!d.name} onClick={async () => {
                setError(undefined);
                try { const r = await api.post('/v1/admin/scanner-devices', d); setCreated(r); setD({ name: '', staff_ids: [] }); await devices.reload(); await staff.reload(); } catch (e) { setError(e); throw e; }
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
            <thead><tr><th>الاسم</th><th>الدور</th><th>الدخول</th><th>الأجهزة</th><th>الحالة</th><th /></tr></thead>
            <tbody>{staff.data?.map((u: any) => (
              <tr key={u.id}>
                <td><div className="row" style={{ flexWrap: 'nowrap' }}><CircleUserRound {...ic} color="var(--muted)" /><b>{u.name}</b></div></td>
                <td><span className={`chip ${u.role === 'owner' ? 'red' : ''}`}>{ROLE_AR[u.role]}</span></td>
                <td className="ltr">{u.email ?? u.phone}</td><td>{u.devices.map((x: any) => x.name).join('، ') || '—'}</td><td><Badge status={u.status} /></td>
                <td>{u.role !== 'owner' && (u.role === 'scanner' || isOwner()) && <div className="row" style={{ flexWrap: 'nowrap' }}>
                  <ActionButton className={`btn small ${u.status === 'active' ? 'danger' : 'secondary'}`}
                    confirm={u.status === 'active' ? `إيقاف ${u.name}؟` : undefined} confirmBody="ستُلغى جلساته الحالية ولن يتمكن من الدخول حتى إعادة التفعيل."
                    done={u.status === 'active' ? 'تم إيقاف الموظف' : 'تم تفعيل الموظف'}
                    onClick={async () => { await api.patch(`/v1/admin/staff/${u.id}`, { status: u.status === 'active' ? 'suspended' : 'active' }); await staff.reload(); }}>
                    {u.status === 'active' ? 'إيقاف' : 'تفعيل'}</ActionButton>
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
            <thead><tr><th>الجهاز</th><th>الموظفون</th><th>آخر ظهور</th><th>آخر مزامنة</th><th>الحالة</th><th /></tr></thead>
            <tbody>{devices.data.map((x: any) => (
              <tr key={x.id}>
                <td><b>{x.name}</b></td><td>{x.staff.map((u: any) => u.name).join('، ') || '—'}</td>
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
type Num = { key: string; label: string; unit?: 'min' | 'sec' | 'h' | 'pct' | 'money' | 'count'; offline?: boolean };
export const FIELDS: Num[] = [
  { key: 'cooldownMinutes', label: 'فترة الانتظار بين مكافأتين', unit: 'min' },
  { key: 'scannerDailyGrantCap', label: 'حد المكافآت اليومي لكل ماسح', unit: 'count' },
  { key: 'scannerDailyCashCapMinor', label: 'حد النقدي اليومي لكل ماسح', unit: 'money' },
  { key: 'rewardOverrideMaxPct', label: 'أقصى تعديل يدوي لقيمة المكافأة', unit: 'pct' },
  { key: 'minWithdrawalMinor', label: 'الحد الأدنى للسحب', unit: 'money' },
  { key: 'newDestinationCooldownHours', label: 'فترة الأمان لوجهة سحب جديدة', unit: 'h' },
  { key: 'orderConfirmTimeoutSec', label: 'مهلة تأكيد السائق للطلب', unit: 'sec' },
  { key: 'qrWindowSec', label: 'صلاحية رمز QR', unit: 'sec' },
  { key: 'maxOfflineHours', label: 'أقصى مدة عمل بدون إنترنت', unit: 'h', offline: true },
  { key: 'maxGrantsPerDevice', label: 'أقصى مكافآت بدون إنترنت لكل جهاز', unit: 'count', offline: true },
  { key: 'maxCashPerDeviceMinor', label: 'أقصى نقدي بدون إنترنت لكل جهاز', unit: 'money', offline: true },
  { key: 'purchaseCapPointsPerDriver', label: 'أقصى مشتريات بالنقاط بدون إنترنت لكل سائق', unit: 'count', offline: true },
  { key: 'purchaseCapCashMinorPerDriver', label: 'أقصى مشتريات نقدية بدون إنترنت لكل سائق', unit: 'money', offline: true },
];
export const UNIT: Record<string, string> = { min: 'دقيقة', sec: 'ثانية', h: 'ساعة', pct: '٪', money: 'ج.م', count: '' };

export function Settings() {
  const r = useLoad(() => api.get('/v1/admin/settings'));
  const [form, setForm] = useState<Record<string, string>>({});
  const [flags, setFlags] = useState({ requirePlatePhotoForCash: false, cashPurchasesEnabled: false });
  const [name, setName] = useState('');
  const [error, setError] = useState<unknown>();
  const owner = isOwner();

  useEffect(() => {
    if (!r.data) return;
    const s = r.data.settings;
    setName(r.data.name);
    setForm(Object.fromEntries(FIELDS.map((f) => {
      const v = f.offline ? s.offline[f.key] : s[f.key];
      return [f.key, String(f.unit === 'money' ? v / 100 : v)];
    })));
    setFlags({ requirePlatePhotoForCash: s.requirePlatePhotoForCash, cashPurchasesEnabled: s.offline.cashPurchasesEnabled });
  }, [r.data]);

  const save = async () => {
    setError(undefined);
    const settings: any = { requirePlatePhotoForCash: flags.requirePlatePhotoForCash, offline: { cashPurchasesEnabled: flags.cashPurchasesEnabled } };
    for (const f of FIELDS) {
      const v = f.unit === 'money' ? toMinor(form[f.key] ?? '0') : Math.round(Number(form[f.key]));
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
        <label className="check"><input type="checkbox" disabled={!owner} checked={flags.cashPurchasesEnabled} onChange={(e) => setFlags({ ...flags, cashPurchasesEnabled: e.target.checked })} /> السماح بالشراء بالرصيد النقدي بدون إنترنت</label>
        <ErrorBox error={error ?? r.error} />
        {owner && <ActionButton onClick={save}>حفظ الإعدادات</ActionButton>}
      </div>
      {owner && (
        <div className="card">
          <div className="card-head"><h2><ShieldCheck {...ic} />مطابقة السجل المحاسبي</h2></div>
          <p className="muted small">تعمل تلقائياً كل ليلة. يمكنك تشغيلها الآن للتأكد من سلامة الأرصدة.</p>
          <Reconcile />
        </div>
      )}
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
