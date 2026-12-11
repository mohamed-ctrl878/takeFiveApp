import { useEffect, useState, useSyncExternalStore } from 'react';
import { NavLink, Navigate, Route, Routes } from 'react-router-dom';
import { useInterval, useOnline } from '@tf/web-common';
import { getSnapshot, type Snapshot } from './lib/db';
import { api, device, staff } from './lib/session';
import { bootstrap, loadOffset, now, onSyncChange, pendingCount, syncNow } from './lib/sync';
import { Setup } from './screens/Setup';
import { Login } from './screens/Login';
import { ScanScreen } from './screens/Scan';
import { QueueScreen } from './screens/Queue';
import { Activity } from './screens/Activity';

export function App() {
  const tokens = useSyncExternalStore(api.subscribe, () => api.tokens);
  const [creds, setCreds] = useState(device.get());
  if (!creds) return <Setup onDone={() => setCreds(device.get())} />;
  if (!tokens) return <Login onReset={() => { device.clear(); setCreds(null); }} />;
  return <Main />;
}

function Main() {
  const online = useOnline();
  const [pending, setPending] = useState(0);
  const [snap, setSnap] = useState<Snapshot | undefined>();
  const refresh = async () => { setPending(await pendingCount()); setSnap(await getSnapshot()); };

  useEffect(() => {
    void (async () => {
      await loadOffset();
      await refresh();
      if (navigator.onLine) { await bootstrap().catch(() => undefined); await syncNow().catch(() => undefined); }
    })();
    const off = onSyncChange(() => void refresh());
    // Background Sync is unreliable on iOS: sync on reconnect, on open, and periodically (doc 06 §10).
    const onOnline = () => void syncNow().catch(() => undefined);
    window.addEventListener('online', onOnline);
    return () => { off(); window.removeEventListener('online', onOnline); };
  }, []);
  useInterval(() => { if (navigator.onLine) void syncNow().catch(() => undefined); }, 30_000);
  useInterval(() => { if (navigator.onLine) void bootstrap().catch(() => undefined); }, 5 * 60_000);

  const locked = !online && snap && Date.parse(snap.offline_valid_until) < now();
  const logout = async () => {
    if (pending > 0 && !window.confirm(`يوجد ${pending} عملية لم تُرفع بعد. تسجيل الخروج لا يحذفها لكن يجب الدخول مرة أخرى لرفعها. متابعة؟`)) return;
    await api.logout(); staff.clear();
  };

  return (
    <div className="app">
      <header className="topbar">
        <h1>{snap?.rest_name ?? 'ماسح الاستراحة'} · {staff.get()?.name}</h1>
        <button onClick={logout}>خروج</button>
      </header>
      {locked ? (
        <div className="banner locked">انتهت مدة العمل بدون إنترنت. اتصل بالإنترنت للمزامنة.</div>
      ) : !online ? (
        <div className="banner offline">بدون إنترنت · {pending} عملية بانتظار الرفع</div>
      ) : pending > 0 ? (
        <div className="banner offline">جارٍ رفع {pending} عملية…</div>
      ) : null}
      <main>
        <Routes>
          <Route path="/" element={<ScanScreen locked={!!locked} />} />
          <Route path="/queue" element={<QueueScreen />} />
          <Route path="/activity" element={<Activity />} />
          <Route path="*" element={<Navigate to="/" />} />
        </Routes>
      </main>
      <nav className="tabs">
        <NavLink to="/" end>مسح</NavLink>
        <NavLink to="/queue">المزامنة{pending ? ` (${pending})` : ''}</NavLink>
        <NavLink to="/activity">نشاطي</NavLink>
      </nav>
    </div>
  );
}
