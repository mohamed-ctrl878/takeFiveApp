import { useState } from 'react';
import { ErrorBox, Field } from '@tf/web-common';
import { api } from '../lib';

export function Login() {
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [sent, setSent] = useState<{ phone: string; dev_code?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();

  const run = (fn: () => Promise<void>) => async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setError(undefined);
    try { await fn(); } catch (err) { setError(err); } finally { setBusy(false); }
  };

  return (
    <div className="app">
      <header className="topbar"><h1>محفظة السائق</h1></header>
      <main className="stack">
        <div className="card">
          <h2>تسجيل الدخول</h2>
          <p className="muted">أدخل رقم هاتفك وسيصلك رمز تحقق. إذا كانت أول مرة، سيُنشأ حسابك تلقائياً.</p>
          {!sent ? (
            <form onSubmit={run(async () => setSent(await api.post('/v1/auth/otp/request', { phone, purpose: 'login' })))}>
              <Field label="رقم الهاتف">
                <input type="tel" inputMode="tel" autoComplete="tel" placeholder="01xxxxxxxxx" value={phone} onChange={(e) => setPhone(e.target.value)} required />
              </Field>
              <button className="btn block" disabled={busy}>إرسال الرمز</button>
            </form>
          ) : (
            <form onSubmit={run(async () => { const r = await api.post('/v1/auth/otp/verify', { phone: sent.phone, code }); api.setTokens(r); })}>
              <p>أرسلنا رمزاً إلى <span className="ltr">{sent.phone}</span></p>
              {sent.dev_code && <div className="alert info small">وضع التطوير: الرمز {sent.dev_code}</div>}
              <Field label="رمز التحقق">
                <input className="code-input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} required />
              </Field>
              <button className="btn block" disabled={busy || code.length !== 6}>دخول</button>
              <button type="button" className="btn ghost block" style={{ marginTop: '.6rem' }} onClick={() => { setSent(null); setCode(''); }}>تغيير الرقم</button>
            </form>
          )}
          <ErrorBox error={error} />
        </div>
      </main>
    </div>
  );
}
