import { useState } from 'react';
import { ActionButton, Badge, Empty, ErrorBox, Field, fmtDateTime, fmtMoney, toMinor, useLoad, uuidv7 } from '@tf/web-common';
import { api, type Me } from '../lib';

interface W { id: string; amount_minor: number; method: string; destination: string; status: string; reject_reason: string | null; paid_reference: string | null; created_at: string }

const METHODS: Record<string, string> = { instapay: 'إنستاباي', wallet: 'محفظة إلكترونية', bank: 'تحويل بنكي', cash: 'نقداً من الاستراحة' };

export function Withdrawals({ me }: { me: Me }) {
  const wallet = useLoad(() => api.get<{ points: number; cash_minor: number }>('/v1/driver/wallet'));
  const list = useLoad(() => api.get<W[]>('/v1/driver/withdrawals'));
  const [f, setF] = useState({ amount: '', method: 'instapay', destination: '' });
  const [otp, setOtp] = useState('');
  const [sent, setSent] = useState<{ dev_code?: string } | null>(null);
  const [key, setKey] = useState(uuidv7()); // stable across retries of the same request
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [done, setDone] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setError(undefined);
    try {
      await api.post('/v1/driver/withdrawals', { amount_minor: toMinor(f.amount), method: f.method, destination: f.destination, otp }, { 'Idempotency-Key': key });
      setF({ amount: '', method: 'instapay', destination: '' }); setOtp(''); setSent(null); setKey(uuidv7()); setDone(true);
      await Promise.all([wallet.reload(), list.reload()]);
    } catch (err) { setError(err); } finally { setBusy(false); }
  };

  return (
    <div className="stack">
      <div className="card">
        <h2>طلب سحب</h2>
        <p className="muted">الرصيد المتاح: <b>{wallet.data ? fmtMoney(wallet.data.cash_minor) : '—'}</b>. يُحجز المبلغ فوراً حتى توافق الإدارة وتحوّل لك.</p>
        {done && <div className="alert ok">تم إرسال الطلب. سيصلك إشعار عند التحويل.</div>}
        <form onSubmit={submit}>
          <Field label="المبلغ (ج.م)"><input inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} required /></Field>
          <Field label="طريقة الاستلام">
            <select value={f.method} onChange={(e) => setF({ ...f, method: e.target.value })}>
              {Object.entries(METHODS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </Field>
          <Field label={f.method === 'cash' ? 'ملاحظة' : 'رقم الحساب أو المحفظة'}>
            <input value={f.destination} onChange={(e) => setF({ ...f, destination: e.target.value })} required minLength={3} />
          </Field>
          {!sent ? (
            <button type="button" className="btn secondary block" disabled={!f.amount || f.destination.length < 3}
              onClick={async () => { try { setSent(await api.post('/v1/auth/otp/request', { phone: me.phone, purpose: 'withdrawal' })); } catch (e) { setError(e); } }}>
              إرسال رمز التأكيد
            </button>
          ) : (
            <>
              {sent.dev_code && <div className="alert info small">وضع التطوير: الرمز {sent.dev_code}</div>}
              <Field label="رمز التأكيد"><input className="code-input" inputMode="numeric" maxLength={6} value={otp} onChange={(e) => setOtp(e.target.value.replace(/\D/g, ''))} required /></Field>
              <button className="btn block" disabled={busy || otp.length !== 6}>تأكيد طلب السحب</button>
            </>
          )}
          <ErrorBox error={error} />
        </form>
      </div>
      <div className="card">
        <h2>طلباتي</h2>
        {!list.data?.length ? <Empty>لا توجد طلبات</Empty> : (
          <ul className="list">
            {list.data.map((w) => (
              <li key={w.id}>
                <div className="grow">
                  <div><b>{fmtMoney(w.amount_minor)}</b> · {METHODS[w.method] ?? w.method} <span className="ltr muted">{w.destination}</span></div>
                  <div className="muted small">{fmtDateTime(w.created_at)}{w.reject_reason ? ` · ${w.reject_reason}` : ''}{w.paid_reference ? ` · مرجع ${w.paid_reference}` : ''}</div>
                </div>
                <Badge status={w.status} />
                {w.status === 'pending' && <ActionButton className="btn small ghost" confirm="إلغاء الطلب وإرجاع المبلغ؟"
                  onClick={async () => { await api.post(`/v1/driver/withdrawals/${w.id}/cancel`); await Promise.all([list.reload(), wallet.reload()]); }}>إلغاء</ActionButton>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
