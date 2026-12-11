import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ActionButton, Badge, Empty, ErrorBox, Field, fmtAsset, fmtDateTime, fmtMoney, outcomeText, reasonText, Spinner, statusText, useLoad } from '@tf/web-common';
import { api } from '../lib';

export function DeviceApprovals() {
  const list = useLoad(() => api.get('/v1/admin/driver-devices?status=pending'));
  const rows = (list.data ?? []).filter((d: any) => d.verification_status === 'approved');
  return (
    <div>
      <h1>أجهزة السائقين بانتظار الموافقة</h1>
      <p className="muted">سائق مفعّل سجّل هاتفاً جديداً (بعد التحقق برمز). الموافقة تُلغي هاتفه القديم. تأكد من هوية السائق قبل الموافقة.</p>
      <ErrorBox error={list.error} />
      {list.loading && !list.data ? <Spinner /> : !rows.length ? <Empty /> : (
        <table>
          <thead><tr><th>السائق</th><th>معرّف الجهاز</th><th>تاريخ التسجيل</th><th /></tr></thead>
          <tbody>{rows.map((d: any) => (
            <tr key={d.id}>
              <td><Link to={`/drivers/${d.driver_id}`}>{d.driver_name}</Link></td><td className="ltr">{d.kid}</td><td>{fmtDateTime(d.registered_at)}</td>
              <td className="row">
                <ActionButton className="btn small" onClick={async () => { await api.post(`/v1/admin/driver-devices/${d.id}/approve`); await list.reload(); }}>موافقة</ActionButton>
                <ActionButton className="btn small danger" onClick={async () => { await api.post(`/v1/admin/driver-devices/${d.id}/revoke`); await list.reload(); }}>رفض</ActionButton>
              </td>
            </tr>
          ))}</tbody>
        </table>
      )}
    </div>
  );
}

const METHODS: Record<string, string> = { instapay: 'إنستاباي', wallet: 'محفظة إلكترونية', bank: 'تحويل بنكي', cash: 'نقداً' };

/** FR-14: approve → pay outside the platform → mark paid with a reference; or reject (funds return). */
export function Withdrawals() {
  const [status, setStatus] = useState('pending');
  const list = useLoad(() => api.get(`/v1/admin/withdrawals${status !== 'all' ? `?status=${status}` : ''}`), [status]);
  const [open, setOpen] = useState<any>(null);
  const [ref, setRef] = useState('');
  const [reason, setReason] = useState('');
  const reveal = async (id: string) => { setOpen(await api.get(`/v1/admin/withdrawals/${id}`)); setRef(''); setReason(''); };
  const act = async (path: string, body: object) => { await api.post(`/v1/admin/withdrawals/${open.id}/${path}`, body); setOpen(null); await list.reload(); };
  return (
    <div>
      <h1>طلبات السحب</h1>
      <div className="toolbar">
        <Field label="الحالة"><select value={status} onChange={(e) => setStatus(e.target.value)}>
          {['pending', 'approved', 'paid', 'rejected', 'cancelled', 'all'].map((s) => <option key={s} value={s}>{s === 'all' ? 'الكل' : statusText(s)}</option>)}
        </select></Field>
      </div>
      <ErrorBox error={list.error} />
      {list.loading && !list.data ? <Spinner /> : !list.data?.length ? <Empty /> : (
        <table>
          <thead><tr><th>السائق</th><th className="num">المبلغ</th><th>الطريقة</th><th>الوجهة</th><th>الحالة</th><th>التاريخ</th><th /></tr></thead>
          <tbody>{list.data.map((w: any) => (
            <tr key={w.id}>
              <td><Link to={`/drivers/${w.driver_id}`}>{w.driver_name}</Link></td><td className="num">{fmtMoney(w.amount_minor)}</td><td>{METHODS[w.method] ?? w.method}</td>
              <td className="ltr">{w.destination}{w.new_destination && <span className="badge s-pending" style={{ marginInlineStart: 6 }}>وجهة جديدة</span>}</td>
              <td><Badge status={w.status} /></td><td>{fmtDateTime(w.created_at)}</td>
              <td>{(w.status === 'pending' || w.status === 'approved') && <button className="btn small" onClick={() => reveal(w.id)}>معالجة</button>}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
      {open && (
        <div className="modal-back" onClick={(e) => { if (e.target === e.currentTarget) setOpen(null); }}>
          <div className="modal stack">
            <h2>طلب سحب: {open.driver_name}</h2>
            <dl className="kv">
              <dt>المبلغ</dt><dd>{fmtMoney(open.amount_minor)}</dd>
              <dt>الطريقة</dt><dd>{METHODS[open.method] ?? open.method}</dd>
              <dt>الوجهة</dt><dd className="ltr">{open.destination}</dd>
              <dt>الحالة</dt><dd><Badge status={open.status} /></dd>
            </dl>
            {open.new_destination && <div className="alert warn">وجهة لم يُحوَّل إليها من قبل. لا يمكن الموافقة إلا بعد انتهاء فترة الأمان.</div>}
            {open.status === 'pending' && <ActionButton onClick={() => act('approve', {})}>موافقة</ActionButton>}
            {open.status === 'approved' && (
              <>
                <p className="muted small">حوّل المبلغ خارج النظام أولاً، ثم سجّل رقم العملية.</p>
                <Field label="رقم مرجع التحويل"><input value={ref} onChange={(e) => setRef(e.target.value)} /></Field>
                <ActionButton disabled={!ref.trim()} onClick={() => act('paid', { reference: ref })}>تم التحويل</ActionButton>
              </>
            )}
            <Field label="سبب الرفض"><input value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
            <ActionButton className="btn danger" disabled={!reason.trim()} confirm="رفض الطلب وإرجاع المبلغ للسائق؟" onClick={() => act('reject', { reason })}>رفض وإرجاع المبلغ</ActionButton>
            <button className="btn ghost" onClick={() => setOpen(null)}>إغلاق</button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Doc 06 §7: offline events that failed server re-validation. */
export function Flagged() {
  const [status, setStatus] = useState('open');
  const list = useLoad(() => api.get(`/v1/admin/flagged-events?status=${status}`), [status]);
  const [note, setNote] = useState<Record<string, string>>({});
  const resolve = (id: string, action: string) => async () => {
    await api.post(`/v1/admin/flagged-events/${id}/resolve`, { action, ...(note[id] ? { note: note[id] } : {}) });
    await list.reload();
  };
  return (
    <div>
      <h1>أحداث للمراجعة</h1>
      <p className="muted">عمليات تمت بدون إنترنت ورفضها الخادم عند المزامنة. الموافقة تنفّذها الآن (تتجاوز فترة الانتظار والحدود، لكن لا تسمح برصيد سالب).</p>
      <div className="toolbar">
        <Field label="الحالة"><select value={status} onChange={(e) => setStatus(e.target.value)}>
          {['open', 'approved', 'rejected', 'written_off'].map((s) => <option key={s} value={s}>{statusText(s)}</option>)}
        </select></Field>
      </div>
      <ErrorBox error={list.error} />
      {list.loading && !list.data ? <Spinner /> : !list.data?.length ? <Empty /> : list.data.map((f: any) => (
        <div className="card" key={f.id}>
          <div className="row between">
            <b>{f.type === 'REWARD' ? `مكافأة: ${outcomeText(f.payload?.outcome ?? 'POINTS')}` : `بيع (${f.payload?.pay_asset === 'EGP' ? 'نقدي' : 'نقاط'})`}</b>
            <span className="badge s-flagged">{reasonText(f.reason_code)}</span>
          </div>
          <p className="muted small">
            السائق: {f.driver_name ?? 'غير معروف'} · الموظف: {f.scanner_name} · الجهاز: {f.device_name} · وقت العملية: {fmtDateTime(f.occurred_at)}
            {f.reason_detail ? <><br />التفاصيل: <span className="ltr">{f.reason_detail}</span></> : null}
          </p>
          {f.status === 'open' ? (
            <div className="row">
              <input className="grow" placeholder="ملاحظة (اختياري)" value={note[f.id] ?? ''} onChange={(e) => setNote({ ...note, [f.id]: e.target.value })} />
              <ActionButton className="btn small" disabled={!f.driver_id} onClick={resolve(f.id, 'approve')}>موافقة وتنفيذ</ActionButton>
              <ActionButton className="btn small danger" onClick={resolve(f.id, 'reject')}>رفض</ActionButton>
              {f.type === 'PURCHASE' && <ActionButton className="btn small warn" onClick={resolve(f.id, 'write_off')}>شطب كخسارة</ActionButton>}
            </div>
          ) : <p className="small"><Badge status={f.status} /> {f.resolution_note}</p>}
        </div>
      ))}
    </div>
  );
}

const RULES: Record<string, string> = {
  GRANT_BURST: 'عدد مكافآت غير معتاد خلال ساعة', CASH_RATIO_HIGH: 'نسبة منح نقدي أعلى من المتوسط',
  COOLDOWN_EDGE: 'مكافآت متكررة عند نهاية فترة الانتظار', FAST_WITHDRAWAL: 'سحب سريع بعد أول مكافأة',
  FLAG_RATE_HIGH: 'نسبة أحداث مرفوضة عالية لجهاز', DEVICE_OFFLINE_LONG: 'جهاز بدون إنترنت لفترة طويلة',
  MANUAL_ADJUSTMENT: 'تعديل يدوي للرصيد', RECONCILIATION_FAILED: 'خلل في مطابقة السجل المحاسبي',
};

export function Alerts() {
  const [status, setStatus] = useState('open');
  const list = useLoad(() => api.get(`/v1/admin/alerts?status=${status}`), [status]);
  return (
    <div>
      <h1>تنبيهات الاحتيال</h1>
      <div className="toolbar">
        <Field label="الحالة"><select value={status} onChange={(e) => setStatus(e.target.value)}>
          {['open', 'acknowledged', 'dismissed'].map((s) => <option key={s} value={s}>{statusText(s)}</option>)}
        </select></Field>
      </div>
      <ErrorBox error={list.error} />
      {list.loading && !list.data ? <Spinner /> : !list.data?.length ? <Empty>لا توجد تنبيهات</Empty> : (
        <table>
          <thead><tr><th>القاعدة</th><th>التفاصيل</th><th>التاريخ</th><th /></tr></thead>
          <tbody>{list.data.map((a: any) => (
            <tr key={a.id}>
              <td><b>{RULES[a.rule] ?? a.rule}</b><div className="muted small">{a.subject_type === 'driver' && a.subject_id ? <Link to={`/drivers/${a.subject_id}`}>عرض السائق</Link> : a.subject_type}</div></td>
              <td className="small"><AlertDetails d={a.details} /></td><td>{fmtDateTime(a.created_at)}</td>
              <td>{a.status === 'open' && <div className="row">
                <ActionButton className="btn small" onClick={async () => { await api.post(`/v1/admin/alerts/${a.id}/ack`); await list.reload(); }}>تمت المراجعة</ActionButton>
                <ActionButton className="btn small ghost" onClick={async () => { await api.post(`/v1/admin/alerts/${a.id}/dismiss`); await list.reload(); }}>تجاهل</ActionButton>
              </div>}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
    </div>
  );
}

function AlertDetails({ d }: { d: Record<string, any> }) {
  return <>{Object.entries(d ?? {}).map(([k, v]) => <div key={k}><span className="muted">{k}:</span> <span className="ltr">{typeof v === 'object' ? JSON.stringify(v) : String(v)}</span></div>)}</>;
}

export function Activity() {
  const visits = useLoad(() => api.get('/v1/admin/visits?limit=100'));
  const orders = useLoad(() => api.get('/v1/admin/orders?limit=100'));
  return (
    <div className="grid-2">
      <div className="card">
        <h2>آخر الزيارات</h2>
        <ErrorBox error={visits.error} />
        <div className="table-wrap"><table>
          <thead><tr><th>الوقت</th><th>السائق</th><th>الموظف</th><th>النتيجة</th><th>المصدر</th></tr></thead>
          <tbody>{visits.data?.map((v: any) => (
            <tr key={v.id}><td>{fmtDateTime(v.occurred_at)}</td><td>{v.driver_name}</td><td>{v.scanner_name}</td>
              <td>{outcomeText(v.outcome)}{v.cash_minor ? ` (${fmtMoney(v.cash_minor)})` : ''}{v.has_evidence ? ' 📷' : ''}</td>
              <td>{v.source === 'offline' ? 'بدون إنترنت' : v.source === 'admin' ? 'إداري' : 'مباشر'}</td></tr>
          ))}</tbody>
        </table></div>
      </div>
      <div className="card">
        <h2>آخر المبيعات</h2>
        <ErrorBox error={orders.error} />
        <div className="table-wrap"><table>
          <thead><tr><th>الوقت</th><th>السائق</th><th>الموظف</th><th className="num">المبلغ</th><th>الحالة</th></tr></thead>
          <tbody>{orders.data?.map((o: any) => (
            <tr key={o.id}><td>{fmtDateTime(o.created_at)}</td><td>{o.driver_name}</td><td>{o.scanner_name}</td>
              <td className="num">{fmtAsset(o.total, o.pay_asset)}</td><td><Badge status={o.status} /></td></tr>
          ))}</tbody>
        </table></div>
      </div>
    </div>
  );
}
