import { useEffect, useState } from 'react';
import { Banknote, Building2, ListChecks, Smartphone, Wallet, Zap } from 'lucide-react';
import { ActionButton, ApiError, Badge, Empty, ErrorBox, Field, fmtDateTime, fmtMoney, ic, Notice, toast, toMinor, useLive, useLoad, uuidv7 } from '@tf/web-common';
import { api, type Me } from '../lib';

interface W { id: string; amount_minor: number; method: string; destination: string; status: string; reject_reason: string | null; reference: string; bank_reference: string | null; created_at: string }

const METHODS: Record<string, string> = { instapay: 'إنستاباي', wallet: 'محفظة إلكترونية', bank: 'تحويل بنكي', cash: 'نقداً من الاستراحة' };
const METHOD_ICON: Record<string, typeof Zap> = { instapay: Zap, wallet: Smartphone, bank: Building2, cash: Banknote };

export function Withdrawals({ me }: { me: Me }) {
  const wallet = useLoad(() => api.get<{ points: number | null; cash_minor: number | null }>('/v1/driver/wallet'));
  const list = useLoad(() => api.get<W[]>('/v1/driver/withdrawals'));
  const opts = useLoad(() => api.get<{ methods: string[]; min_withdrawal_minor: number }>('/v1/driver/withdrawal-options'));
  const methods = Object.keys(METHODS).filter((k) => !opts.data || opts.data.methods.includes(k));
  useLive(api.live, ['wallet', 'view'], wallet.reload);
  useLive(api.live, ['withdrawals'], list.reload);
  const [f, setF] = useState({ amount: '', method: '', destination: '' });
  // The chosen method must be one that is on (the first one by default, and again if the administration turns it off).
  useEffect(() => { if (opts.data && !methods.includes(f.method)) setF((x) => ({ ...x, method: methods[0] ?? '' })); }, [opts.data]);
  const [otp, setOtp] = useState('');
  const [sent, setSent] = useState<{ dev_code?: string } | null>(null);
  const [key, setKey] = useState(uuidv7()); // stable across retries of the same request
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();

  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setError(undefined);
    try {
      await api.post('/v1/driver/withdrawals', { amount_minor: toMinor(f.amount), method: f.method, destination: f.destination, otp }, { 'Idempotency-Key': key });
      setF({ amount: '', method: methods[0] ?? '', destination: '' }); setOtp(''); setSent(null); setKey(uuidv7()); toast('تم إرسال طلب السحب. سيصلك إشعار عند التحويل.');
      await Promise.all([wallet.reload(), list.reload()]);
    } catch (err) {
      setError(err);
      if (err instanceof ApiError && err.code === 'WITHDRAWAL_METHOD_OFF') void opts.reload(); // turned off meanwhile: show what is left
    } finally { setBusy(false); }
  };

  return (
    <div className="stack">
      {me.view.cash && <div className="hero"><div style={{ position: 'relative', zIndex: 1 }}>
        <div className="k">الرصيد النقدي المتاح للسحب</div>
        <div className="v">{wallet.data?.cash_minor != null ? fmtMoney(wallet.data.cash_minor) : '—'}</div>
      </div></div>}
      <div className="card">
        <div className="card-head"><h2><Wallet {...ic} />طلب سحب جديد</h2></div>
        <p className="muted small" style={{ marginTop: 0 }}>يُحجز المبلغ من رصيدك فوراً حتى تراجعه الإدارة وتحوّله لك.</p>
        {opts.data && !methods.length ? <Notice kind="warn">السحب متوقف مؤقتاً من الإدارة. رصيدك محفوظ، ويمكنك السحب عند إعادة تفعيله.</Notice> : (
        <form onSubmit={submit}>
          <Field label="المبلغ (ج.م)"><input inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} required /></Field>
          <div className="field">
            <span className="field-label">طريقة الاستلام</span>
            <div className="choice-grid">
              {methods.map((k) => {
                const I = METHOD_ICON[k] ?? Wallet; const v = METHODS[k];
                return <button key={k} type="button" className={`btn ${f.method === k ? '' : 'ghost'}`} onClick={() => setF({ ...f, method: k })}><I {...ic} />{v}</button>;
              })}
            </div>
          </div>
          <Field label={f.method === 'cash' ? 'ملاحظة' : 'رقم الحساب أو المحفظة'}>
            <input value={f.destination} onChange={(e) => setF({ ...f, destination: e.target.value })} required minLength={3} />
          </Field>
          {!sent ? (
            <button type="button" className="btn secondary block" disabled={!f.amount || !f.method || f.destination.length < 3}
              onClick={async () => { try { setSent(await api.post('/v1/auth/otp/request', { phone: me.phone, purpose: 'withdrawal' })); } catch (e) { setError(e); } }}>
              متابعة: إرسال رمز التأكيد
            </button>
          ) : (
            <>
              {sent.dev_code && <Notice>وضع تجريبي: الرمز <b className="ltr">{sent.dev_code}</b></Notice>}
              <Field label="رمز التأكيد المرسل إلى هاتفك"><input className="code-input" inputMode="numeric" maxLength={6} value={otp} onChange={(e) => setOtp(e.target.value.replace(/\D/g, ''))} required /></Field>
              <button className="btn brand block" disabled={busy || otp.length !== 6}>تأكيد طلب سحب {f.amount ? fmtMoney(toMinor(f.amount)) : ''}</button>
            </>
          )}
          <ErrorBox error={error} />
        </form>
        )}
      </div>
      <div className="card">
        <div className="card-head"><h2><ListChecks {...ic} />طلباتي</h2></div>
        {!list.data?.length ? <Empty>لا توجد طلبات</Empty> : (
          <ul className="list">
            {list.data.map((w) => (
              <li key={w.id}>
                <div className="grow">
                  <div className="li-title">{fmtMoney(w.amount_minor)} <span className="muted small">· {METHODS[w.method] ?? w.method} <span className="ltr">{w.destination}</span></span></div>
                  <div className="li-sub">{fmtDateTime(w.created_at)}{w.reject_reason ? ` · ${w.reject_reason}` : ''}{` · مرجع ${w.reference}`}{w.bank_reference ? ` · رقم التحويل ${w.bank_reference}` : ''}</div>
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
