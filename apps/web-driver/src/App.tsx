import { useEffect, useState, useSyncExternalStore } from 'react';
import { NavLink, Navigate, Route, Routes } from 'react-router-dom';
import { ErrorBox, Spinner, useLoad } from '@tf/web-common';
import { api, keystore, syncClock, type DeviceKey, type Me } from './lib';
import { Login } from './screens/Login';
import { Register } from './screens/Register';
import { Home } from './screens/Home';
import { History } from './screens/History';
import { Withdrawals } from './screens/Withdrawals';
import { Notifications } from './screens/Notifications';
import { NewDevice } from './screens/NewDevice';

export function App() {
  const tokens = useSyncExternalStore(api.subscribe, () => api.tokens);
  if (!tokens) return <Login />;
  return <Authed />;
}

function Authed() {
  const me = useLoad(() => api.get<Me>('/v1/driver/me'));
  const [key, setKey] = useState<DeviceKey | undefined | null>(null);
  useEffect(() => { void syncClock(); keystore.get().then((k) => setKey(k ?? undefined)); }, []);

  const logout = async () => { await api.logout(); };
  const shell = (body: React.ReactNode, tabs = false) => (
    <div className="app">
      <header className="topbar">
        <h1>{me.data?.rest_name ?? 'محفظة السائق'}</h1>
        <button onClick={logout}>خروج</button>
      </header>
      <main>{body}</main>
      {tabs && (
        <nav className="tabs">
          <NavLink to="/" end>رمز QR</NavLink>
          <NavLink to="/history">السجل</NavLink>
          <NavLink to="/withdraw">السحب</NavLink>
          <NavLink to="/notifications">الإشعارات</NavLink>
        </nav>
      )}
    </div>
  );

  if (me.loading && !me.data) return shell(<Spinner />);
  if (me.error || !me.data) return shell(<><ErrorBox error={me.error} /><button className="btn" onClick={me.reload}>إعادة المحاولة</button></>);
  if (key === null) return shell(<Spinner />);
  const m = me.data;

  if (!m.verification_status || m.verification_status === 'rejected') {
    return shell(<Register me={m} onDone={async () => { setKey(await keystore.get()); await me.reload(); }} />);
  }
  if (m.verification_status === 'pending') {
    return shell(
      <div className="card stack center">
        <h2>طلبك قيد المراجعة</h2>
        <p className="muted">ستراجع إدارة الاستراحة بياناتك وصورة الرخصة. سيصلك إشعار عند التفعيل.</p>
        <button className="btn secondary" onClick={me.reload}>تحديث الحالة</button>
      </div>,
    );
  }
  if (m.verification_status === 'suspended') {
    return shell(<div className="alert error">حسابك موقوف حالياً. يمكنك التواصل مع إدارة الاستراحة.</div>);
  }

  const device = key && key.userId === m.id ? m.devices.find((d) => d.kid === key.kid) : undefined;
  if (!key || key.userId !== m.id || !device || device.status === 'revoked') {
    return shell(<NewDevice me={m} onDone={async () => { setKey(await keystore.get()); await me.reload(); }} />);
  }
  if (device.status === 'pending') {
    return shell(
      <div className="card stack center">
        <h2>جهازك الجديد بانتظار الموافقة</h2>
        <p className="muted">يجب أن توافق إدارة الاستراحة على هذا الهاتف قبل استخدام رمز QR.</p>
        <button className="btn secondary" onClick={me.reload}>تحديث الحالة</button>
      </div>,
    );
  }

  return shell(
    <Routes>
      <Route path="/" element={<Home me={m} deviceKey={key} />} />
      <Route path="/history" element={<History />} />
      <Route path="/withdraw" element={<Withdrawals me={m} />} />
      <Route path="/notifications" element={<Notifications />} />
      <Route path="*" element={<Navigate to="/" />} />
    </Routes>,
    true,
  );
}
