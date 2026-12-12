import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { KeyRound, LogIn, ShieldCheck, UserPlus } from 'lucide-react';
import { ApiError, ErrorBox, Field, ic, Logo, Notice, Spinner, toast } from '@tf/web-common';
import { api, currentUser } from '../lib';

/** Staff login with mandatory TOTP; first login enrols the authenticator app (doc 05 §2). */
export function Login() {
  const [needsSetup, setNeedsSetup] = useState<boolean | null>(null);
  useEffect(() => { fetch('/v1/setup/status').then((r) => r.json()).then((d) => setNeedsSetup(!!d.needs_setup)).catch(() => setNeedsSetup(false)); }, []);
  const [f, setF] = useState({ login: '', password: '', totp: '' });
  const [setup, setSetup] = useState<{ token: string; secret?: string; url?: string; user: any } | null>(null);
  const [code, setCode] = useState('');
  const [needTotp, setNeedTotp] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const canvas = useRef<HTMLCanvasElement>(null);

  const run = (fn: () => Promise<void>) => async (e?: React.FormEvent) => {
    e?.preventDefault(); setBusy(true); setError(undefined);
    try { await fn(); } catch (err) { setError(err); } finally { setBusy(false); }
  };

  const login = run(async () => {
    let r: any;
    try {
      r = await api.post('/v1/auth/staff/login', { login: f.login, password: f.password, ...(f.totp ? { totp: f.totp } : {}) });
    } catch (err) {
      // Password accepted, the account has an authenticator: ask for the 6-digit code as step two.
      if (err instanceof ApiError && err.body?.reason === 'totp_required') { setNeedTotp(true); return; }
      if (err instanceof ApiError && err.body?.reason === 'totp_invalid') setF((x) => ({ ...x, totp: '' }));
      throw err;
    }
    if (r.user.role === 'scanner') throw new Error('هذه اللوحة للمالك والمديرين فقط');
    if (r.scope === 'mfa_setup') {
      const res = await fetch('/v1/auth/mfa/setup', { method: 'POST', headers: { Authorization: `Bearer ${r.access_token}` } });
      const s = await res.json();
      setSetup({ token: r.access_token, secret: s.secret, url: s.otpauth_url, user: r.user });
      return;
    }
    currentUser.set(r.user); api.setTokens(r);
  });

  useEffect(() => { if (setup?.url && canvas.current) void QRCode.toCanvas(canvas.current, setup.url, { margin: 1, scale: 5, color: { dark: '#141b5e', light: '#ffffff' } }); }, [setup]);

  const confirm = run(async () => {
    const res = await fetch('/v1/auth/mfa/confirm', { method: 'POST', headers: { Authorization: `Bearer ${setup!.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
    const data = await res.json();
    if (!res.ok) throw Object.assign(new Error(data.detail), { code: data.code });
    currentUser.set(setup!.user); api.setTokens(data);
  });

  if (needsSetup === null) return <div className="auth"><Spinner /></div>;
  if (needsSetup) {
    return <OwnerSetup onDone={(email) => { setNeedsSetup(false); setF({ ...f, login: email }); toast('تم إنشاء حساب المالك. سجّل الدخول الآن.'); }} />;
  }

  return (
    <div className="auth">
      <div style={{ width: '100%', maxWidth: 420 }}>
        {!setup ? (
          <form className="card" onSubmit={login}>
            <Logo className="auth-logo" />
            <h2>لوحة الإدارة</h2>
            <p className="lead">للمالك والمديرين فقط</p>
            <Field label="البريد الإلكتروني أو الهاتف"><input value={f.login} onChange={(e) => { setF({ ...f, login: e.target.value }); setNeedTotp(false); }} required /></Field>
            <Field label="كلمة المرور"><input type="password" value={f.password} onChange={(e) => { setF({ ...f, password: e.target.value }); setNeedTotp(false); }} required /></Field>
            {needTotp && (
              <Field label="رمز تطبيق المصادقة" hint="افتح Google Authenticator وأدخل الرمز الظاهر الآن لحساب TakeFive">
                <input className="code-input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} autoFocus value={f.totp}
                  onChange={(e) => setF({ ...f, totp: e.target.value.replace(/\D/g, '') })} required />
              </Field>
            )}
            <ErrorBox error={error} />
            <button className="btn brand block" disabled={busy || (needTotp && f.totp.length !== 6)}><LogIn {...ic} />{needTotp ? 'تأكيد الدخول' : 'دخول'}</button>
            <p className="foot">لا تملك حساباً؟ حسابات المديرين والكاشير يُنشئها المالك من «الموظفون والأجهزة».<br />
              فقدت تطبيق المصادقة؟ صاحب صلاحية الخادم يشغّل <span className="ltr">pnpm reset-login --email …</span></p>
          </form>
        ) : (
          <form className="card stack" onSubmit={confirm}>
            <Logo className="auth-logo" />
            <h2><ShieldCheck {...ic} color="var(--navy)" /> إعداد المصادقة الثنائية</h2>
            <p className="lead">امسح الرمز بتطبيق المصادقة (Google Authenticator أو Microsoft Authenticator)، ثم أدخل الرمز المكوّن من 6 أرقام.</p>
            <div className="center"><div className="qr-frame" style={{ display: 'inline-block' }}><canvas ref={canvas} /></div></div>
            <div className="secret">{setup.secret}</div>
            <Field label="الرمز"><input className="code-input" inputMode="numeric" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} required /></Field>
            <ErrorBox error={error} />
            <button className="btn brand block" disabled={busy || code.length !== 6}>تأكيد وتفعيل</button>
          </form>
        )}
      </div>
    </div>
  );
}

/** First run: no owner yet. Requires the one-time setup code printed in the API terminal. */
function OwnerSetup({ onDone }: { onDone: (email: string) => void }) {
  const [f, setF] = useState({ code: '', name: '', email: '', password: '', confirm: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const mismatch = f.confirm.length > 0 && f.password !== f.confirm;
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setError(undefined);
    try {
      await api.post('/v1/setup/owner', { code: f.code, name: f.name, email: f.email, password: f.password });
      onDone(f.email.trim().toLowerCase());
    } catch (err) {
      setError(err instanceof ApiError && err.code === 'FORBIDDEN' ? new Error('رمز الإعداد غير صحيح. انسخه من نافذة الخادم (API) كما هو.') : err);
    } finally { setBusy(false); }
  };
  return (
    <div className="auth">
      <form className="card" onSubmit={submit}>
        <Logo className="auth-logo" />
        <h2><UserPlus {...ic} color="var(--navy)" /> إنشاء حساب المالك</h2>
        <p className="lead">أول تشغيل للنظام. هذا الحساب يدير كل شيء، ومنه تُنشأ حسابات المديرين والكاشير.</p>
        <Notice>رمز الإعداد يظهر في نافذة الخادم (الطرفية التي شغّلت فيها <span className="ltr">pnpm dev</span>) داخل مربع بعنوان <b className="ltr">FIRST-RUN SETUP</b>. يُطبع من جديد في آخر السجل كلما فتحت هذه الصفحة، فإن لم تجده حدّث الصفحة وانظر إلى آخر سطور الطرفية.</Notice>
        <Field label="رمز الإعداد"><input className="ltr" style={{ textAlign: 'center', letterSpacing: '.15em', fontWeight: 800 }} placeholder="XXXX-XXXX-XXXX" value={f.code} onChange={(e) => setF({ ...f, code: e.target.value.toUpperCase() })} required autoFocus /></Field>
        <Field label="الاسم"><input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required minLength={2} /></Field>
        <Field label="البريد الإلكتروني" hint="تستخدمه لتسجيل الدخول"><input type="email" className="ltr" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} required /></Field>
        <Field label="كلمة المرور" hint="10 أحرف على الأقل"><input type="password" autoComplete="new-password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} required minLength={10} /></Field>
        <Field label="تأكيد كلمة المرور"><input type="password" autoComplete="new-password" value={f.confirm} onChange={(e) => setF({ ...f, confirm: e.target.value })} required /></Field>
        {mismatch && <Notice kind="warn">كلمتا المرور غير متطابقتين.</Notice>}
        <ErrorBox error={error} />
        <button className="btn brand block" disabled={busy || mismatch || f.password.length < 10 || !f.code}><KeyRound {...ic} />إنشاء الحساب</button>
        <p className="foot">بعد الإنشاء ستسجّل الدخول وتربط تطبيق المصادقة (Google Authenticator) لحماية الحساب.</p>
      </form>
    </div>
  );
}
