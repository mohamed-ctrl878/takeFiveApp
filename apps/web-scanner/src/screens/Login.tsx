import { useState } from 'react';
import { ErrorBox, Field } from '@tf/web-common';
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
      staff.set({ id: r.user.id, name: r.user.name });
      api.setTokens(r);
    } catch (err) { setError(err); } finally { setBusy(false); }
  };
  return (
    <div className="app">
      <header className="topbar"><h1>ماسح الاستراحة</h1></header>
      <main>
        <form className="card" onSubmit={submit}>
          <h2>دخول الموظف</h2>
          <Field label="رقم الهاتف"><input type="tel" value={login} onChange={(e) => setLogin(e.target.value)} required /></Field>
          <Field label="كلمة المرور"><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required /></Field>
          <ErrorBox error={error} />
          <button className="btn block" disabled={busy}>دخول</button>
          <button type="button" className="btn ghost block" style={{ marginTop: '.6rem' }}
            onClick={() => { if (window.confirm('إعادة إعداد الجهاز؟')) onReset(); }}>تغيير بيانات الجهاز</button>
        </form>
      </main>
    </div>
  );
}
