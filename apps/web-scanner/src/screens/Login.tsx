import { useState } from 'react';
import { LogIn, MonitorSmartphone } from 'lucide-react';
import { askConfirm, ErrorBox, Field, ic, InstallBanner, Logo, UiHost } from '@tf/web-common';
import { api, device, staff } from '../lib/session';

export function Login({ onReset }: { onReset: () => void }) {
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setError(undefined);
    try {
      const d = device.get()!;
      const r = await api.post('/v1/auth/staff/login', { login, password, device_id: d.device_id, device_secret: d.device_secret });
      staff.set({ id: r.user.id, name: r.user.name, station: r.user.station });
      api.setTokens(r);
    } catch (err) { setError(err); } finally { setBusy(false); }
  };
  return (
    <div className="auth">
      <form className="card" onSubmit={submit}>
        <Logo className="auth-logo" />
        <h2>دخول الكاشير</h2>
        <p className="lead">سجّل دخولك لبدء الوردية. حسابات الكاشير يُنشئها المالك أو المدير من لوحة الإدارة.</p>
        <Field label="رقم الهاتف"><input type="tel" autoComplete="username" value={login} onChange={(e) => setLogin(e.target.value)} required autoFocus /></Field>
        <Field label="كلمة المرور"><input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></Field>
        <ErrorBox error={error} />
        <button className="btn brand block" disabled={busy}><LogIn {...ic} />دخول</button>
        <button type="button" className="btn ghost block" style={{ marginTop: '.6rem' }}
          onClick={async () => { if (await askConfirm('إلغاء ربط هذا الجهاز؟', { body: 'ستحتاج إلى رمز ربط جديد من لوحة الإدارة.', confirmText: 'إلغاء الربط', danger: true })) onReset(); }}>
          <MonitorSmartphone {...ic} />تغيير ربط الجهاز</button>
      </form>
      <UiHost />
      <InstallBanner />
    </div>
  );
}
