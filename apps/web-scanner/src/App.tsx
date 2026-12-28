import { useEffect, useState, useSyncExternalStore } from 'react';
import { NavLink, Navigate, Route, Routes } from 'react-router-dom';
import { Activity as ActivityIcon, Banknote, ClipboardList, CloudOff, CloudUpload, Lock, LogOut, ReceiptText, RefreshCw, ScanLine, UtensilsCrossed } from 'lucide-react';
import { ApiError, askConfirm, ic, InstallBanner, LiveDot, Logo, SecureContextNotice, secureContextOk, toast, UiHost, persistStorage, useInterval, useLive, useNotifySound, useOnline, useWakeLock } from '@tf/web-common';
import { getSnapshot, type Snapshot } from './lib/db';
import { api, device, isKitchen, staff, STATION_AR } from './lib/session';
import { bootstrap, loadOffset, now, onSyncChange, pendingCount, STATION_CHANGED, syncNow } from './lib/sync';
import { Setup } from './screens/Setup';
import { Login } from './screens/Login';
import { ScanScreen } from './screens/Scan';
import { QueueScreen } from './screens/Queue';
import { Activity } from './screens/Activity';
import { Kitchen, KitchenSales } from './screens/Kitchen';
import { Withdrawals } from './screens/Withdrawals';
import { Reports } from './screens/Reports';

export function App() {
  const tokens = useSyncExternalStore(api.subscribe, () => api.tokens);
  const [creds, setCreds] = useState(device.get());
  if (!secureContextOk()) return <SecureContextNotice app="تطبيق الكاشير" />;
  if (!creds) return <><Setup onDone={() => setCreds(device.get())} /><UiHost /><InstallBanner /></>;
  if (!tokens) return <Login onReset={() => { device.clear(); setCreds(null); }} />;
  return <Main />;
}

function Main() {
  const online = useOnline();
  const [pending, setPending] = useState(0);
  const kitchen = isKitchen(staff.get()?.station);
  const [toPay, setToPay] = useState(0);
  const [snap, setSnap] = useState<Snapshot | undefined>();
  const refresh = async () => { setPending(await pendingCount()); setSnap(await getSnapshot()); };
  // The counter screen stays on during the shift, and the work saved on the device is never cleared by the browser.
  useWakeLock();
  useEffect(() => { void persistStorage(); }, []);

  useEffect(() => {
    const moved = sessionStorage.getItem(STATION_CHANGED);
    if (moved) { sessionStorage.removeItem(STATION_CHANGED); toast(`غيّرت الإدارة عملك إلى «${STATION_AR[moved] ?? moved}»`); }
    void (async () => {
      await loadOffset();
      await refresh();
      if (navigator.onLine) { await bootstrap().catch(() => undefined); await syncNow().catch(() => undefined); }
    })();
    const off = onSyncChange(() => void refresh());
    // Background Sync is unreliable on iOS: sync on reconnect, on open, and periodically (doc 06 §10).
    // The network is often not usable at the very moment of the event: try again shortly (null = no connection).
    const onOnline = () => void (async () => {
      for (const wait of [0, 2000, 4000, 8000]) {
        await new Promise((r) => setTimeout(r, wait));
        if ((await syncNow().catch(() => undefined)) !== null) return;
      }
    })();
    window.addEventListener('online', onOnline);
    return () => { off(); window.removeEventListener('online', onOnline); };
  }, []);
  useInterval(() => { if (navigator.onLine) void syncNow().catch(() => undefined); }, 30_000);
  useInterval(() => { if (navigator.onLine) void bootstrap().catch(() => undefined); }, 5 * 60_000);

  const countWithdrawals = () => { if (navigator.onLine && !kitchen) void api.get<{ withdrawals: number }>('/v1/scanner/pending').then((r) => setToPay(r.withdrawals)).catch(() => undefined); };
  useEffect(countWithdrawals, [online]);
  useInterval(countWithdrawals, 5 * 60_000); // backup: the count normally changes over the socket
  useLive(api.live, ['withdrawals'], countWithdrawals, { enabled: !kitchen });
  // New prices, items, vehicles or settings: take them now, not at the next periodic refresh.
  useLive(api.live, ['config'], () => { if (navigator.onLine) void bootstrap().then(refresh).catch(() => undefined); });
  // This cashier or this device was stopped by the administration: upload what is saved, then leave.
  useLive(api.live, ['session'], async () => {
    await syncNow().catch(() => undefined);
    try { await bootstrap(); } catch (e) {
      if (e instanceof ApiError && ['FORBIDDEN', 'DEVICE_REVOKED', 'UNAUTHENTICATED'].includes(e.code)) {
        toast(e.code === 'DEVICE_REVOKED' ? 'أوقفت الإدارة هذا الجهاز' : 'أوقفت الإدارة هذا الحساب', 'error');
        await api.logout(); staff.clear();
      }
    }
  });
  // New withdrawal requests and the administration's answers: chime and show.
  useNotifySound(api);

  const locked = !online && snap && Date.parse(snap.offline_valid_until) < now();
  const logout = async () => {
    if (pending > 0 && !(await askConfirm('يوجد عمليات لم تُرفع بعد', { body: `يوجد ${pending} عملية محفوظة على الجهاز. تسجيل الخروج لا يحذفها، لكن يجب الدخول مرة أخرى لرفعها.`, confirmText: 'خروج على أي حال', danger: true }))) return;
    await api.logout(); staff.clear();
  };

  return (
    <div className="app">
      <header className="topbar">
        <Logo />
        <h1>{staff.get()?.name}<span className="sub">{STATION_AR[staff.get()?.station ?? 'gate']} · {snap?.rest_name ?? 'الكاشير'}{snap?.branch_name ? ` · ${snap.branch_name}` : ''} <LiveDot live={api.live} /></span></h1>
        <button onClick={logout} aria-label="خروج"><LogOut {...ic} />خروج</button>
      </header>
      {locked ? (
        <div className="banner locked"><Lock {...ic} />انتهت مدة العمل بدون إنترنت. اتصل بالإنترنت للمزامنة.</div>
      ) : !online ? (
        <div className="banner offline"><CloudOff {...ic} />بدون إنترنت · العمل مستمر · {pending} عملية محفوظة</div>
      ) : pending > 0 ? (
        <div className="banner syncing"><CloudUpload {...ic} />جارٍ رفع {pending} عملية…</div>
      ) : null}
      <main>
        <Routes>
          <Route path="/" element={kitchen ? <Kitchen locked={!!locked} /> : <ScanScreen key="scan" locked={!!locked} />} />
          {!kitchen && <Route path="/cash-out" element={<ScanScreen key="cash" locked={!!locked} cashOut />} />}
          <Route path="/queue" element={<QueueScreen />} />
          {!kitchen && <Route path="/withdrawals" element={<Withdrawals onChange={countWithdrawals} />} />}
          <Route path="/activity" element={kitchen ? <KitchenSales /> : <Activity />} />
          <Route path="/reports" element={<Reports />} />
          <Route path="*" element={<Navigate to="/" />} />
        </Routes>
      </main>
      <nav className="tabs">
        <NavLink to="/" end>{kitchen ? <><UtensilsCrossed {...ic} />الوجبات</> : <><ScanLine {...ic} />مسح</>}</NavLink>
        {!kitchen && <NavLink to="/withdrawals"><Banknote {...ic} />السحوبات{toPay ? <span className="dot-count">{toPay}</span> : null}</NavLink>}
        <NavLink to="/queue"><RefreshCw {...ic} />المزامنة{pending ? <span className="dot-count">{pending}</span> : null}</NavLink>
        <NavLink to="/activity">{kitchen ? <><ReceiptText {...ic} />مبيعاتي</> : <><ActivityIcon {...ic} />نشاطي</>}</NavLink>
        <NavLink to="/reports"><ClipboardList {...ic} />التقارير</NavLink>
      </nav>
      <UiHost />
      <InstallBanner />
    </div>
  );
}
