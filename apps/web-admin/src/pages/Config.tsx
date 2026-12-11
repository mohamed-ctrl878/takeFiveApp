import { useEffect, useState } from 'react';
import { ActionButton, Badge, Empty, ErrorBox, Field, fmtDateTime, fmtMoney, fmtPoints, Spinner, toMinor, useLoad } from '@tf/web-common';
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
      setF(empty); await list.reload();
    } catch (e) { setError(e); }
  };
  return (
    <div className="stack">
      <h1>الأصناف والأسعار</h1>
      <div className="card">
        <h2>{f.id ? 'تعديل صنف' : 'صنف جديد'}</h2>
        <p className="muted small">الصنف الذي ليس له سعر بالنقاط لا يمكن دفعه بالنقاط (مثل السجائر).</p>
        <div className="toolbar">
          <Field label="الاسم"><input value={f.name_ar} onChange={(e) => setF({ ...f, name_ar: e.target.value })} /></Field>
          <Field label="القسم"><input value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })} /></Field>
          <Field label="السعر بالنقاط"><input inputMode="numeric" value={f.price_points} onChange={(e) => setF({ ...f, price_points: e.target.value })} /></Field>
          <Field label="السعر نقداً (ج.م)"><input inputMode="decimal" value={f.price_cash} onChange={(e) => setF({ ...f, price_cash: e.target.value })} /></Field>
          <label className="row"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /> متاح</label>
          <ActionButton disabled={!f.name_ar || (!f.price_points && !f.price_cash)} onClick={save}>{f.id ? 'حفظ' : 'إضافة'}</ActionButton>
          {f.id && <button className="btn ghost" onClick={() => setF(empty)}>إلغاء</button>}
        </div>
        <ErrorBox error={error} />
      </div>
      {list.loading && !list.data ? <Spinner /> : !list.data?.length ? <Empty /> : (
        <table>
          <thead><tr><th>الصنف</th><th>القسم</th><th className="num">نقاط</th><th className="num">نقدي</th><th>الحالة</th><th /></tr></thead>
          <tbody>{list.data.map((i: any) => (
            <tr key={i.id} style={{ opacity: i.active ? 1 : 0.5 }}>
              <td>{i.name_ar}</td><td>{i.category}</td><td className="num">{i.price_points ?? '—'}</td><td className="num">{i.price_cash_minor ? fmtMoney(i.price_cash_minor) : '—'}</td>
              <td>{i.active ? 'متاح' : 'موقوف'}</td>
              <td><button className="btn small ghost" onClick={() => setF({ id: i.id, name_ar: i.name_ar, category: i.category, price_points: i.price_points ? String(i.price_points) : '', price_cash: pounds(i.price_cash_minor), active: i.active })}>تعديل</button></td>
            </tr>
          ))}</tbody>
        </table>
      )}
    </div>
  );
}

// ───────── Vehicle classes (BR-4) ─────────
export function VehicleClasses() {
  const list = useLoad(() => api.get('/v1/admin/vehicle-classes'));
  const empty = { id: '', code: '', name_ar: '', reward_points: '', reward_cash: '', active: true };
  const [f, setF] = useState(empty);
  const [error, setError] = useState<unknown>();
  const save = async () => {
    setError(undefined);
    const body = { code: f.code, name_ar: f.name_ar, reward_points: Number(f.reward_points), reward_cash_minor: toMinor(f.reward_cash || 0), active: f.active };
    try {
      if (f.id) await api.patch(`/v1/admin/vehicle-classes/${f.id}`, body); else await api.post('/v1/admin/vehicle-classes', body);
      setF(empty); await list.reload();
    } catch (e) { setError(e); }
  };
  return (
    <div className="stack">
      <h1>فئات المركبات والمكافآت</h1>
      <div className="card">
        <h2>{f.id ? 'تعديل فئة' : 'فئة جديدة'}</h2>
        <p className="muted small">النقاط تُمنح عند حضور السائق. النقدي يُضاف فقط إذا كانت المركبة تحمل ركاباً.</p>
        <div className="toolbar">
          <Field label="الرمز"><input className="ltr" value={f.code} onChange={(e) => setF({ ...f, code: e.target.value.toUpperCase() })} placeholder="MINIBUS" /></Field>
          <Field label="الاسم"><input value={f.name_ar} onChange={(e) => setF({ ...f, name_ar: e.target.value })} placeholder="ميكروباص" /></Field>
          <Field label="نقاط الحضور"><input inputMode="numeric" value={f.reward_points} onChange={(e) => setF({ ...f, reward_points: e.target.value })} /></Field>
          <Field label="النقدي مع الركاب (ج.م)"><input inputMode="decimal" value={f.reward_cash} onChange={(e) => setF({ ...f, reward_cash: e.target.value })} /></Field>
          <label className="row"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /> مفعّلة</label>
          <ActionButton disabled={!f.code || !f.name_ar || f.reward_points === ''} onClick={save}>{f.id ? 'حفظ' : 'إضافة'}</ActionButton>
          {f.id && <button className="btn ghost" onClick={() => setF(empty)}>إلغاء</button>}
        </div>
        <ErrorBox error={error} />
      </div>
      {list.loading && !list.data ? <Spinner /> : !list.data?.length ? <Empty>أضف فئة واحدة على الأقل قبل تسجيل السائقين</Empty> : (
        <table>
          <thead><tr><th>الرمز</th><th>الاسم</th><th>نقاط الحضور</th><th>النقدي مع الركاب</th><th>الحالة</th><th /></tr></thead>
          <tbody>{list.data.map((v: any) => (
            <tr key={v.id} style={{ opacity: v.active ? 1 : 0.5 }}>
              <td className="ltr">{v.code}</td><td>{v.name_ar}</td><td>{fmtPoints(v.reward_points)}</td><td>{fmtMoney(v.reward_cash_minor)}</td><td>{v.active ? 'مفعّلة' : 'موقوفة'}</td>
              <td><button className="btn small ghost" onClick={() => setF({ id: v.id, code: v.code, name_ar: v.name_ar, reward_points: String(v.reward_points), reward_cash: pounds(v.reward_cash_minor), active: v.active })}>تعديل</button></td>
            </tr>
          ))}</tbody>
        </table>
      )}
    </div>
  );
}

// ───────── Staff and scanner devices (FR-4) ─────────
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
      <h1>الموظفون والأجهزة</h1>
      <div className="grid-2">
        <div className="card">
          <h2>موظف جديد</h2>
          <Field label="الاسم"><input value={s.name} onChange={(e) => setS({ ...s, name: e.target.value })} /></Field>
          <Field label="الدور"><select value={s.role} onChange={(e) => setS({ ...s, role: e.target.value })}>
            <option value="scanner">ماسح (كاشير)</option>{isOwner() && <option value="admin">مدير</option>}
          </select></Field>
          <Field label="الهاتف"><input type="tel" value={s.phone} onChange={(e) => setS({ ...s, phone: e.target.value })} /></Field>
          {s.role === 'admin' && <Field label="البريد الإلكتروني"><input type="email" value={s.email} onChange={(e) => setS({ ...s, email: e.target.value })} /></Field>}
          <Field label="كلمة المرور" hint="8 أحرف على الأقل"><input type="password" value={s.password} onChange={(e) => setS({ ...s, password: e.target.value })} /></Field>
          <ActionButton disabled={!s.name || s.password.length < 8 || (!s.phone && !s.email)} onClick={async () => {
            setError(undefined);
            try {
              await api.post('/v1/admin/staff', { name: s.name, role: s.role, password: s.password, ...(s.phone ? { phone: s.phone } : {}), ...(s.email ? { email: s.email } : {}) });
              setS({ name: '', role: 'scanner', phone: '', email: '', password: '' }); await staff.reload();
            } catch (e) { setError(e); }
          }}>إضافة</ActionButton>
        </div>
        <div className="card">
          <h2>جهاز مسح جديد</h2>
          <p className="muted small">يدخل الموظف على تطبيق الماسح فقط من جهاز مسجّل ومربوط به.</p>
          <Field label="اسم الجهاز"><input value={d.name} onChange={(e) => setD({ ...d, name: e.target.value })} placeholder="كاشير المطعم" /></Field>
          <Field label="الموظفون المسموح لهم">
            <div>{scanners.map((u: any) => (
              <label key={u.id} className="row"><input type="checkbox" checked={d.staff_ids.includes(u.id)}
                onChange={(e) => setD({ ...d, staff_ids: e.target.checked ? [...d.staff_ids, u.id] : d.staff_ids.filter((x) => x !== u.id) })} /> {u.name}</label>
            ))}</div>
          </Field>
          <ActionButton disabled={!d.name} onClick={async () => {
            setError(undefined);
            try { const r = await api.post('/v1/admin/scanner-devices', d); setCreated(r); setD({ name: '', staff_ids: [] }); await devices.reload(); await staff.reload(); } catch (e) { setError(e); }
          }}>إنشاء الجهاز</ActionButton>
          {created && (
            <div className="alert warn stack">
              <b>أدخل هذه البيانات في تطبيق الماسح على "{created.name}". لن يظهر الرمز السري مرة أخرى.</b>
              <div>معرّف الجهاز:<div className="secret">{created.id}</div></div>
              <div>الرمز السري:<div className="secret">{created.device_secret}</div></div>
              <button className="btn small ghost" onClick={() => setCreated(null)}>تم</button>
            </div>
          )}
        </div>
      </div>
      <ErrorBox error={error} />
      <div className="card">
        <h2>الموظفون</h2>
        {staff.loading && !staff.data ? <Spinner /> : (
          <table>
            <thead><tr><th>الاسم</th><th>الدور</th><th>الدخول</th><th>الأجهزة</th><th>الحالة</th><th /></tr></thead>
            <tbody>{staff.data?.map((u: any) => (
              <tr key={u.id}>
                <td>{u.name}</td><td>{{ owner: 'المالك', admin: 'مدير', scanner: 'ماسح' }[u.role as string]}</td>
                <td className="ltr">{u.email ?? u.phone}</td><td>{u.devices.map((x: any) => x.name).join('، ') || '—'}</td><td><Badge status={u.status} /></td>
                <td>{u.role !== 'owner' && (u.role === 'scanner' || isOwner()) && <div className="row">
                  <ActionButton className="btn small ghost" confirm={u.status === 'active' ? 'إيقاف الموظف؟ ستُلغى جلساته.' : undefined}
                    onClick={async () => { await api.patch(`/v1/admin/staff/${u.id}`, { status: u.status === 'active' ? 'suspended' : 'active' }); await staff.reload(); }}>
                    {u.status === 'active' ? 'إيقاف' : 'تفعيل'}</ActionButton>
                  <ActionButton className="btn small ghost" onClick={async () => {
                    const p = window.prompt('كلمة المرور الجديدة (8 أحرف على الأقل)');
                    if (p && p.length >= 8) await api.patch(`/v1/admin/staff/${u.id}`, { password: p });
                  }}>كلمة مرور</ActionButton>
                </div>}</td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </div>
      <div className="card">
        <h2>أجهزة المسح</h2>
        {devices.loading && !devices.data ? <Spinner /> : !devices.data?.length ? <Empty /> : (
          <table>
            <thead><tr><th>الجهاز</th><th>الموظفون</th><th>آخر ظهور</th><th>آخر مزامنة</th><th>الحالة</th><th /></tr></thead>
            <tbody>{devices.data.map((x: any) => (
              <tr key={x.id}>
                <td>{x.name}<div className="muted small ltr">{x.id}</div></td><td>{x.staff.map((u: any) => u.name).join('، ') || '—'}</td>
                <td>{x.last_seen_at ? fmtDateTime(x.last_seen_at) : '—'}</td><td>{x.last_sync_at ? fmtDateTime(x.last_sync_at) : '—'}</td><td><Badge status={x.status} /></td>
                <td>{x.status === 'active' && <ActionButton className="btn small danger" confirm="إلغاء الجهاز؟ (مثلاً عند السرقة) العمليات بعد الإلغاء ستُرفض."
                  onClick={async () => { await api.post(`/v1/admin/scanner-devices/${x.id}/revoke`); await devices.reload(); }}>إلغاء</ActionButton>}</td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </div>
    </div>
  );
}

// ───────── Settings ─────────
type Num = { key: string; label: string; unit?: 'min' | 'sec' | 'h' | 'pct' | 'money' | 'count'; offline?: boolean };
const FIELDS: Num[] = [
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
const UNIT: Record<string, string> = { min: 'دقيقة', sec: 'ثانية', h: 'ساعة', pct: '٪', money: 'ج.م', count: '' };

export function Settings() {
  const r = useLoad(() => api.get('/v1/admin/settings'));
  const [form, setForm] = useState<Record<string, string>>({});
  const [flags, setFlags] = useState({ requirePlatePhotoForCash: false, cashPurchasesEnabled: false });
  const [name, setName] = useState('');
  const [saved, setSaved] = useState(false);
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
    setError(undefined); setSaved(false);
    const settings: any = { requirePlatePhotoForCash: flags.requirePlatePhotoForCash, offline: { cashPurchasesEnabled: flags.cashPurchasesEnabled } };
    for (const f of FIELDS) {
      const v = f.unit === 'money' ? toMinor(form[f.key] ?? '0') : Math.round(Number(form[f.key]));
      if (f.offline) settings.offline[f.key] = v; else settings[f.key] = v;
    }
    try { await api.patch('/v1/admin/settings', { name, settings }); setSaved(true); await r.reload(); } catch (e) { setError(e); }
  };

  if (r.loading && !r.data) return <Spinner />;
  return (
    <div className="stack">
      <h1>الإعدادات</h1>
      {!owner && <div className="alert info">التعديل متاح للمالك فقط.</div>}
      <div className="card">
        <Field label="اسم الاستراحة"><input value={name} disabled={!owner} onChange={(e) => setName(e.target.value)} /></Field>
        <div className="grid-2">
          {FIELDS.map((f) => (
            <Field key={f.key} label={`${f.label}${UNIT[f.unit ?? ''] ? ` (${UNIT[f.unit ?? '']})` : ''}`}>
              <input inputMode="decimal" disabled={!owner} value={form[f.key] ?? ''} onChange={(e) => setForm({ ...form, [f.key]: e.target.value })} />
            </Field>
          ))}
        </div>
        <label className="row"><input type="checkbox" disabled={!owner} checked={flags.requirePlatePhotoForCash} onChange={(e) => setFlags({ ...flags, requirePlatePhotoForCash: e.target.checked })} /> طلب صورة اللوحة عند منح النقدي</label>
        <label className="row"><input type="checkbox" disabled={!owner} checked={flags.cashPurchasesEnabled} onChange={(e) => setFlags({ ...flags, cashPurchasesEnabled: e.target.checked })} /> السماح بالشراء بالرصيد النقدي بدون إنترنت</label>
        <ErrorBox error={error ?? r.error} />
        {saved && <div className="alert ok">تم الحفظ.</div>}
        {owner && <ActionButton onClick={save}>حفظ الإعدادات</ActionButton>}
      </div>
      {owner && (
        <div className="card">
          <h2>مطابقة السجل المحاسبي</h2>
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
      {res && (res.ok ? <div className="alert ok">السجل سليم: كل العمليات متوازنة وكل الأرصدة مطابقة.</div>
        : <div className="alert error">يوجد خلل: <pre className="ltr">{JSON.stringify(res.violations, null, 2)}</pre></div>)}
    </div>
  );
}

// ───────── Audit ─────────
export function Audit() {
  const [items, setItems] = useState<any[]>([]);
  const [cursor, setCursor] = useState<number | null>(null);
  const [type, setType] = useState('');
  const first = useLoad(async () => {
    const r = await api.get(`/v1/admin/audit-logs${type ? `?entity_type=${type}` : ''}`);
    setItems(r.items); setCursor(r.next_cursor); return r;
  }, [type]);
  const more = async () => {
    const r = await api.get(`/v1/admin/audit-logs?cursor=${cursor}${type ? `&entity_type=${type}` : ''}`);
    setItems((x) => [...x, ...r.items]); setCursor(r.next_cursor);
  };
  return (
    <div>
      <h1>سجل التدقيق</h1>
      <p className="muted">كل إجراء يغيّر البيانات: من، ومتى، ومن أي جهاز. لا يمكن تعديل هذا السجل أو حذفه.</p>
      <div className="toolbar">
        <Field label="النوع"><select value={type} onChange={(e) => setType(e.target.value)}>
          <option value="">الكل</option>
          {['visit', 'order', 'withdrawal', 'driver', 'driver_device', 'user', 'scanner_device', 'catalog_item', 'vehicle_class', 'flagged_event', 'rest_settings'].map((t) => <option key={t} value={t}>{t}</option>)}
        </select></Field>
      </div>
      <ErrorBox error={first.error} />
      {first.loading && !items.length ? <Spinner /> : (
        <div className="table-wrap"><table>
          <thead><tr><th>الوقت</th><th>المستخدم</th><th>الإجراء</th><th>الكيان</th><th>التفاصيل</th></tr></thead>
          <tbody>{items.map((a) => (
            <tr key={a.id}>
              <td>{fmtDateTime(a.at)}</td><td>{a.actor_name ?? '—'}<div className="muted small">{a.actor_role}</div></td>
              <td className="ltr">{a.action}</td><td className="ltr small">{a.entity_type}</td>
              <td className="ltr small" style={{ maxWidth: 380, wordBreak: 'break-word' }}>{JSON.stringify(a.diff).slice(0, 220)}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {cursor && <button className="btn ghost" onClick={more}>المزيد</button>}
    </div>
  );
}
