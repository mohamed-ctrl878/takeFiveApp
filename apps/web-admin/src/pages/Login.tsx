import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { LogIn, ShieldCheck } from 'lucide-react';
import { ErrorBox, Field, ic, Logo } from '@tf/web-common';
import { api, currentUser } from '../lib';

/** Staff login with mandatory TOTP; first login enrols the authenticator app (doc 05 §2). */
export function Login() {
  const [f, setF] = useState({ login: '', password: '', totp: '' });
  const [setup, setSetup] = useState<{ token: string; secret?: string; url?: string; user: any } | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const canvas = useRef<HTMLCanvasElement>(null);

  const run = (fn: () => Promise<void>) => async (e?: React.FormEvent) => {
    e?.preventDefault(); setBusy(true); setError(undefined);
    try { await fn(); } catch (err) { setError(err); } finally { setBusy(false); }
  };

  const login = run(async () => {
    const r = await api.post('/v1/auth/staff/login', { login: f.login, password: f.password, ...(f.totp ? { totp: f.totp } : {}) });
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

  return (
    <div className="auth">
      <div style={{ width: '100%', maxWidth: 420 }}>
        {!setup ? (
          <form className="card" onSubmit={login}>
            <Logo className="auth-logo" />
            <h2>لوحة الإدارة</h2>
            <p className="lead">للمالك والمديرين فقط</p>
            <Field label="البريد الإلكتروني أو الهاتف"><input value={f.login} onChange={(e) => setF({ ...f, login: e.target.value })} required /></Field>
            <Field label="كلمة المرور"><input type="password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} required /></Field>
            <Field label="رمز تطبيق المصادقة" hint="اتركه فارغاً في أول دخول لإعداد التطبيق">
              <input className="code-input" inputMode="numeric" maxLength={6} value={f.totp} onChange={(e) => setF({ ...f, totp: e.target.value.replace(/\D/g, '') })} />
            </Field>
            <ErrorBox error={error} />
            <button className="btn brand block" disabled={busy}><LogIn {...ic} />دخول</button>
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
