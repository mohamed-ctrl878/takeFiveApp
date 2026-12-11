import { useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import {
  ActionButton, Badge, Empty, ErrorBox, Field, fmtDateTime, fmtMoney, fmtPoints, outcomeText, Spinner, statusText, toMinor, useLoad, uuidv7,
} from '@tf/web-common';
import { api, isOwner } from '../lib';

export function Drivers() {
  const [params, setParams] = useSearchParams();
  const status = params.get('status') ?? 'pending';
  const [q, setQ] = useState('');
  const list = useLoad(() => api.get(`/v1/admin/drivers?${new URLSearchParams({ ...(status !== 'all' ? { status } : {}), ...(q ? { q } : {}) })}`), [status, q]);
  return (
    <div>
      <h1>السائقون</h1>
      <div className="toolbar">
        <Field label="الحالة">
          <select value={status} onChange={(e) => setParams({ status: e.target.value })}>
            {['pending', 'approved', 'rejected', 'suspended', 'all'].map((s) => <option key={s} value={s}>{s === 'all' ? 'الكل' : statusText(s)}</option>)}
          </select>
        </Field>
        <Field label="بحث (اسم، لوحة، هاتف)"><input value={q} onChange={(e) => setQ(e.target.value)} /></Field>
      </div>
      <ErrorBox error={list.error} />
      {list.loading && !list.data ? <Spinner /> : !list.data?.length ? <Empty /> : (
        <div className="table-wrap">
          <table>
            <thead><tr><th>الاسم</th><th>اللوحة</th><th>الفئة</th><th>الهاتف</th><th>الحالة</th><th>تاريخ التسجيل</th></tr></thead>
            <tbody>
              {list.data.map((d: any) => (
                <tr key={d.id}>
                  <td><Link to={`/drivers/${d.id}`}>{d.name}</Link></td><td className="ltr">{d.plate}</td><td>{d.vehicle_class}</td>
                  <td className="ltr">{d.phone}</td><td><Badge status={d.verification_status} /></td><td>{fmtDateTime(d.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export function DriverDetail() {
  const { id } = useParams();
  const d = useLoad(() => api.get(`/v1/admin/drivers/${id}`), [id]);
  const [reason, setReason] = useState('');
  if (d.loading && !d.data) return <Spinner />;
  if (d.error) return <ErrorBox error={d.error} />;
  const x = d.data;
  const act = (action: string) => async () => { await api.post(`/v1/admin/drivers/${id}/${action}`, reason ? { reason } : {}); setReason(''); await d.reload(); };
  return (
    <div className="stack">
      <div className="row between">
        <h1 style={{ margin: 0 }}>{x.name} <Badge status={x.verification_status} /></h1>
        <Link to="/drivers">← القائمة</Link>
      </div>
      <div className="grid-2">
        <div className="card">
          <h2>البيانات</h2>
          <dl className="kv">
            <dt>الهاتف</dt><dd className="ltr">{x.phone}</dd>
            <dt>رقم الرخصة</dt><dd className="ltr">{x.license_no}</dd>
            <dt>الرقم القومي</dt><dd className="ltr">{x.national_id ?? '—'}</dd>
            <dt>اللوحة</dt><dd className="ltr">{x.plate}</dd>
            <dt>فئة المركبة</dt><dd>{x.vehicle_class}</dd>
            <dt>تاريخ التسجيل</dt><dd>{fmtDateTime(x.created_at)}</dd>
            {x.reject_reason && <><dt>سبب الرفض</dt><dd>{x.reject_reason}</dd></>}
            <dt>النقاط</dt><dd>{fmtPoints(x.balance.points)}</dd>
            <dt>النقدي</dt><dd>{fmtMoney(x.balance.cash_minor)}</dd>
          </dl>
        </div>
        <div className="card">
          <h2>صورة الرخصة</h2>
          {x.license_image_url ? <img src={x.license_image_url} alt="صورة الرخصة" style={{ maxWidth: '100%', borderRadius: 8 }} /> : <Empty>لم تُرفع صورة</Empty>}
        </div>
      </div>
      <div className="card stack">
        <h2>القرار</h2>
        <Field label="السبب" hint="مطلوب للرفض والإيقاف، ويظهر للسائق عند الرفض"><input value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
        <div className="row">
          {x.verification_status === 'pending' && <>
            <ActionButton onClick={act('approve')}>اعتماد</ActionButton>
            <ActionButton className="btn danger" disabled={!reason} onClick={act('reject')}>رفض</ActionButton>
          </>}
          {x.verification_status === 'approved' && <ActionButton className="btn danger" disabled={!reason} confirm="إيقاف السائق؟" onClick={act('suspend')}>إيقاف</ActionButton>}
          {x.verification_status === 'suspended' && <ActionButton onClick={act('reinstate')}>إعادة التفعيل</ActionButton>}
        </div>
      </div>
      <div className="card">
        <h2>أجهزة السائق</h2>
        <ul className="list">
          {x.devices.map((dv: any) => (
            <li key={dv.id}>
              <span className="grow ltr">{dv.kid}</span><span className="muted small">{fmtDateTime(dv.registered_at)}</span><Badge status={dv.status} />
              {dv.status === 'active' && <ActionButton className="btn small danger" confirm="إلغاء هذا الجهاز؟ لن يعمل رمز QR منه."
                onClick={async () => { await api.post(`/v1/admin/driver-devices/${dv.id}/revoke`); await d.reload(); }}>إلغاء</ActionButton>}
            </li>
          ))}
        </ul>
      </div>
      <div className="card">
        <h2>آخر الزيارات</h2>
        {!x.recent_visits.length ? <Empty /> : (
          <ul className="list">{x.recent_visits.map((v: any) => (
            <li key={v.id}><span className="grow">{fmtDateTime(v.occurred_at)} · {outcomeText(v.outcome)}{v.source !== 'online' ? ` · ${v.source === 'offline' ? 'بدون إنترنت' : 'إداري'}` : ''}</span>
              <span>{fmtPoints(v.points)}{v.cash_minor ? ` + ${fmtMoney(v.cash_minor)}` : ''}</span></li>
          ))}</ul>
        )}
      </div>
      {isOwner() && <Adjustment driverId={x.id} onDone={d.reload} />}
    </div>
  );
}

/** Owner-only manual adjustment with a mandatory reason (T8); always audited and alerted. */
function Adjustment({ driverId, onDone }: { driverId: string; onDone: () => void }) {
  const [f, setF] = useState({ asset: 'POINTS', amount: '', reason: '' });
  const [key] = useState(uuidv7);
  const [error, setError] = useState<unknown>();
  const [ok, setOk] = useState(false);
  return (
    <div className="card">
      <h2>تعديل يدوي للرصيد (المالك فقط)</h2>
      <p className="muted small">يُسجَّل في السجل المحاسبي وسجل التدقيق ويُنشئ تنبيهاً. استخدم قيمة سالبة للخصم.</p>
      <div className="toolbar">
        <Field label="النوع"><select value={f.asset} onChange={(e) => setF({ ...f, asset: e.target.value })}><option value="POINTS">نقاط</option><option value="EGP">نقدي (ج.م)</option></select></Field>
        <Field label="القيمة"><input inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Field>
        <Field label="السبب"><input value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} /></Field>
        <ActionButton disabled={!f.amount || f.reason.length < 5} confirm="تأكيد التعديل اليدوي؟" onClick={async () => {
          setError(undefined); setOk(false);
          const amount = f.asset === 'EGP' ? toMinor(f.amount) : Math.round(Number(f.amount));
          try {
            await api.post('/v1/admin/adjustments', { driver_id: driverId, asset: f.asset, amount, reason: f.reason }, { 'Idempotency-Key': `${key}-${f.asset}-${amount}` });
            setOk(true); setF({ ...f, amount: '', reason: '' }); onDone();
          } catch (e) { setError(e); }
        }}>تنفيذ</ActionButton>
      </div>
      {ok && <div className="alert ok">تم التعديل.</div>}
      <ErrorBox error={error} />
    </div>
  );
}
