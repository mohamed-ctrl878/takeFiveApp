import { useSyncExternalStore } from 'react';
import { NavLink, Navigate, Route, Routes } from 'react-router-dom';
import { useInterval, useLoad } from '@tf/web-common';
import { api, currentUser, isOwner } from './lib';
import { Login } from './pages/Login';
import { Dashboard } from './pages/Dashboard';
import { Drivers, DriverDetail } from './pages/Drivers';
import { Activity, Alerts, DeviceApprovals, Flagged, Withdrawals } from './pages/Queues';
import { Audit, Catalog, Settings, Staff, VehicleClasses } from './pages/Config';

export function App() {
  const tokens = useSyncExternalStore(api.subscribe, () => api.tokens);
  if (!tokens || !currentUser.get()) return <Login />;
  return <Shell />;
}

function Shell() {
  const summary = useLoad(() => api.get('/v1/admin/reports/summary'));
  useInterval(() => void summary.reload(), 60_000);
  const p = summary.data?.pending ?? {};
  const link = (to: string, label: string, count?: number) => (
    <NavLink to={to} end={to === '/'}>{label}{count ? <span className="count">{count}</span> : null}</NavLink>
  );
  return (
    <div className="shell">
      <nav className="side">
        <div className="brand">إدارة الاستراحة</div>
        {link('/', 'الرئيسية')}
        {link('/drivers', 'السائقون', p.drivers)}
        {link('/device-approvals', 'أجهزة السائقين', p.devices)}
        {link('/withdrawals', 'طلبات السحب', p.withdrawals)}
        {link('/flagged', 'أحداث للمراجعة', p.flagged)}
        {link('/alerts', 'تنبيهات الاحتيال', p.alerts)}
        {link('/activity', 'الزيارات والمبيعات')}
        {link('/catalog', 'الأصناف والأسعار')}
        {link('/vehicle-classes', 'فئات المركبات')}
        {link('/staff', 'الموظفون والأجهزة')}
        {link('/settings', 'الإعدادات')}
        {link('/audit', 'سجل التدقيق')}
        <a href="#" onClick={async (e) => { e.preventDefault(); await api.logout(); currentUser.clear(); }}>
          خروج ({currentUser.get()?.name}{isOwner() ? '، المالك' : ''})
        </a>
      </nav>
      <div className="content">
        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="/drivers" element={<Drivers />} />
          <Route path="/drivers/:id" element={<DriverDetail />} />
          <Route path="/device-approvals" element={<DeviceApprovals />} />
          <Route path="/withdrawals" element={<Withdrawals />} />
          <Route path="/flagged" element={<Flagged />} />
          <Route path="/alerts" element={<Alerts />} />
          <Route path="/activity" element={<Activity />} />
          <Route path="/catalog" element={<Catalog />} />
          <Route path="/vehicle-classes" element={<VehicleClasses />} />
          <Route path="/staff" element={<Staff />} />
          <Route path="/settings" element={<Settings />} />
          <Route path="/audit" element={<Audit />} />
          <Route path="*" element={<Navigate to="/" />} />
        </Routes>
      </div>
    </div>
  );
}
