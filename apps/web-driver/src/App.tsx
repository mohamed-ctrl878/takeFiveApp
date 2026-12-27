import { useEffect, useState, useSyncExternalStore } from 'react';
import { NavLink, Navigate, Route, Routes } from 'react-router-dom';
import { Bell, Clock, Hourglass, LogOut, QrCode, ShieldAlert, Smartphone, Wallet } from 'lucide-react';
import { ErrorBox, ic, Logo, Spinner, UiHost, useLive, useLoad, useNotifySound, isCompanion, MEMBER_TYPE_AR, SecureContextNotice, secureContextOk, InstallBanner } from '@tf/web-common';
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
  if (!secureContextOk()) return <SecureContextNotice app="محفظة السائق" />;
  if (!tokens) return <><Login /><UiHost /><InstallBanner /></>;
  return <Authed />;
}

function Authed() {
  const me = useLoad(() => api.get<Me>('/v1/driver/me'));
  // Approval, rejection, suspension or a phone decision moves this screen at once.
  useLive(api.live, ['account', 'view'], me.reload); // `view`: the administration changed what the app shows
  // Rewards and payments already show their own message; every notification chimes.
  useNotifySound(api, { toastFor: (k) => k !== 'reward' && k !== 'purchase' });
  const unread = useLoad(async () => (await api.get<{ read_at: string | null }[]>('/v1/driver/notifications')).filter((n) => !n.read_at).length);
  useLive(api.live, ['notifications'], unread.reload);
  const [key, setKey] = useState<DeviceKey | undefined | null>(null);
  useEffect(() => { void Promise.race([syncClock(), new Promise((r) => setTimeout(r, 2000))]).then(() => keystore.get()).then((k) => setKey(k ?? undefined)); }, []);

  const companion = isCompanion(me.data?.member_type);
  const logout = async () => { await api.logout(); };
  const shell = (body: React.ReactNode, tabs = false) => (
    <div className="app">
      <header className="topbar">
        <Logo />
        <h1>{me.data?.rest_name ?? 'محفظة السائق'}<span className="sub">{companion ? `محفظة ${MEMBER_TYPE_AR[me.data!.member_type!]}` : 'محفظة السائق'}</span></h1>
        <button onClick={logout} aria-label="خروج"><LogOut {...ic} />خروج</button>
      </header>
      <main>{body}</main>
      {tabs && (
        <nav className="tabs">
          <NavLink to="/" end><QrCode {...ic} />رمزي</NavLink>
          <NavLink to="/history"><Clock {...ic} />السجل</NavLink>
          {!companion && <NavLink to="/withdraw"><Wallet {...ic} />السحب</NavLink>}
          <NavLink to="/notifications"><Bell {...ic} />الإشعارات{unread.data ? <span className="dot-count">{unread.data}</span> : null}</NavLink>
        </nav>
      )}
      <UiHost />
      <InstallBanner />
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
      <StateCard icon={<Hourglass {...ic} />} title="طلبك قيد المراجعة" onRefresh={me.reload}
        text={`تراجع إدارة الاستراحة بياناتك وصورة ${companion ? 'البطاقة' : 'الرخصة'}، وعادة لا يستغرق ذلك طويلاً. سيصلك إشعار فور التفعيل.`} />,
    );
  }
  if (m.verification_status === 'suspended') {
    return shell(<StateCard icon={<ShieldAlert {...ic} />} red title="حسابك موقوف" onRefresh={me.reload}
      text="تم إيقاف حسابك مؤقتاً. رصيدك محفوظ. تواصل مع إدارة الاستراحة لمعرفة السبب." />);
  }

  const device = key && key.userId === m.id ? m.devices.find((d) => d.kid === key.kid) : undefined;
  if (!key || key.userId !== m.id || !device || device.status === 'revoked') {
    return shell(<NewDevice me={m} onDone={async () => { setKey(await keystore.get()); await me.reload(); }} />);
  }
  if (device.status === 'pending') {
    return shell(
      <StateCard icon={<Smartphone {...ic} />} title="هاتفك الجديد بانتظار الموافقة" onRefresh={me.reload}
        text="لحماية رصيدك، يجب أن توافق إدارة الاستراحة على هذا الهاتف قبل استخدام رمز QR. أخبر الموظف عند وصولك." />,
    );
  }

  return shell(
    <Routes>
      <Route path="/" element={<Home me={m} deviceKey={key} />} />
      <Route path="/history" element={<History />} />
      {!companion && <Route path="/withdraw" element={<Withdrawals me={m} />} />}
      <Route path="/notifications" element={<Notifications onRead={() => unread.setData(0)} />} />
      <Route path="*" element={<Navigate to="/" />} />
    </Routes>,
    true,
  );
}

function StateCard({ icon, title, text, onRefresh, red }: { icon: React.ReactNode; title: string; text: string; onRefresh: () => void; red?: boolean }) {
  return (
    <div className="card center" style={{ padding: '2rem 1.4rem', marginTop: '1rem' }}>
      <div style={{ width: 72, height: 72, borderRadius: 22, margin: '0 auto 1rem', display: 'grid', placeItems: 'center', fontSize: 34,
        background: red ? 'var(--red-soft)' : 'var(--navy-soft)', color: red ? 'var(--red)' : 'var(--navy)' }}>{icon}</div>
      <h2>{title}</h2>
      <p className="muted" style={{ marginTop: 0 }}>{text}</p>
      <button className="btn secondary block" onClick={onRefresh}>تحديث الحالة</button>
    </div>
  );
}
