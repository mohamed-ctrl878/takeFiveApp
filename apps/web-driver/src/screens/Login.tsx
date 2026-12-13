import { useState } from 'react';
import { ArrowRight, Phone } from 'lucide-react';
import { ErrorBox, Field, ic, Logo, Notice } from '@tf/web-common';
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
    <div className="auth">
      <div className="card">
        <Logo className="auth-logo" />
        {!sent ? (
          <form onSubmit={run(async () => setSent(await api.post('/v1/auth/otp/request', { phone, purpose: 'login' })))}>
            <h2>إنشاء حساب أو تسجيل الدخول</h2>
            <p className="lead">للسائق والمصور والأمن وقائد الرحلة: اجمع النقاط في كل زيارة واستخدمها في الاستراحة.</p>
            <Field label="رقم الهاتف">
              <input type="tel" inputMode="tel" autoComplete="tel" placeholder="01xxxxxxxxx" value={phone} onChange={(e) => setPhone(e.target.value)} required autoFocus />
            </Field>
            <button className="btn brand block" disabled={busy || phone.length < 10}><Phone {...ic} />متابعة</button>
            <p className="foot"><b>أول مرة؟</b> نفس الخطوة تنشئ حسابك: أدخل رقمك، ثم الرمز، ثم اختر نوع حسابك وأكمل بياناتك.</p>
          </form>
        ) : (
          <form onSubmit={run(async () => { const r = await api.post('/v1/auth/otp/verify', { phone: sent.phone, code }); api.setTokens(r); })}>
            <h2>أدخل رمز التحقق</h2>
            <p className="lead">{sent.dev_code ? 'الرسائل غير مفعّلة بعد، استخدم الرمز الظاهر هنا. الرقم:' : 'أرسلنا رمزاً من 6 أرقام إلى'} <b className="ltr">{sent.phone}</b></p>
            {sent.dev_code && <Notice>وضع تجريبي: الرمز <b className="ltr">{sent.dev_code}</b></Notice>}
            <Field label="رمز التحقق">
              <input className="code-input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} required autoFocus />
            </Field>
            <button className="btn brand block" disabled={busy || code.length !== 6}>دخول</button>
            <button type="button" className="btn ghost block" style={{ marginTop: '.6rem' }} onClick={() => { setSent(null); setCode(''); }}><ArrowRight {...ic} />تغيير الرقم</button>
          </form>
        )}
        <ErrorBox error={error} />
      </div>
    </div>
  );
}
