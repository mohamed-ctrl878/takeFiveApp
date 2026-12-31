import { useEffect, useState, useSyncExternalStore } from 'react';
import { NavLink, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import {
  Activity as ActivityIcon, BarChart3, Building2, ChefHat, ClipboardCheck, Banknote, BellRing, UtensilsCrossed, Car, CreditCard, Flag, HandCoins, LayoutDashboard, LogOut, Menu, Package, ScrollText, Settings as SettingsIcon,
  ShieldAlert, Smartphone, Users, UserCog, ClipboardList, SlidersHorizontal, PhoneOff, Gift,
} from 'lucide-react';
import { askConfirm, fmtNum, ic, InstallBanner, LiveDot, Logo, NotifyPanel, PageHead, useNotifySound, Notice, UiHost, useInterval, useLive, useLoad } from '@tf/web-common';
import { api, currentUser, isOwner, myBranch, refreshMe } from './lib';
import { Login } from './pages/Login';
import { Dashboard } from './pages/Dashboard';
import { Drivers, DriverDetail } from './pages/Drivers';
import { Alerts, DeviceApprovals, Flagged, FoodRequests, GrantRequests, IdentifyRequests, Withdrawals } from './pages/Queues';
import { Audit } from './pages/Audit';
import { Bonuses } from './pages/Bonuses';
import { Activity } from './pages/Activity';
import { Analytics } from './pages/Analytics';
import { Consumption } from './pages/Consumption';
import { Branches } from './pages/Branches';
import { Catalog, Settings, Staff } from './pages/Config';
import { Cards } from './pages/Cards';
import { Vehicles } from './pages/Vehicles';
import { StaffReports } from './pages/StaffReports';
import { Limits } from './pages/Limits';
import { ShiftAnalysis } from './pages/ShiftAnalysis';

export function App() {
  const tokens = useSyncExternalStore(api.subscribe, () => api.tokens);
  if (!tokens || !currentUser.get()) return <><Login /><UiHost /></>;
  return <><Shell /><UiHost /><InstallBanner /></>;
}

function Shell() {
  const summary = useLoad(() => api.get('/v1/admin/reports/summary'));
  useLive(api.live, ['drivers', 'devices', 'withdrawals', 'grant_requests', 'food_requests', 'identify_requests', 'staff_reports', 'flagged', 'alerts'], summary.reload);
  useNotifySound(api);
  // The owner may tie this admin to a branch (or untie them): read it again on start and when staff change.
  const [, setMeAt] = useState(0);
  const me = async () => { try { await refreshMe(); setMeAt(Date.now()); } catch { /* offline: keep the saved one */ } };
  useEffect(() => { void me(); }, []);
  useLive(api.live, ['staff', 'branches'], me);
  useInterval(() => void summary.reload(), 5 * 60_000); // backup: counts normally change over the socket
  const [open, setOpen] = useState(false);
  const loc = useLocation();
  useEffect(() => { setOpen(false); void summary.reload(); }, [loc.pathname]);
  const p = summary.data?.pending ?? {};
  const user = currentUser.get();
  const link = (to: string, label: string, Icon: typeof Users, count?: number) => (
    <NavLink to={to} end={to === '/'}><Icon {...ic} /><span className="label">{label}</span>{count ? <span className="count">{fmtNum(count)}</span> : null}</NavLink>
  );
  const logout = async () => {
    if (await askConfirm('تسجيل الخروج؟', { confirmText: 'خروج' })) { await api.logout(); currentUser.clear(); }
  };
  return (
    <div className="shell">
      <div className="mobile-bar">
        <Logo />
        <button className="btn ghost small icon-only" aria-label="القائمة" onClick={() => setOpen(true)}><Menu {...ic} /></button>
      </div>
      <div className={`side-back ${open ? 'open' : ''}`} onClick={() => setOpen(false)} />
      <nav className={`side ${open ? 'open' : ''}`}>
        <div className="brand"><Logo className="" /><span>لوحة الإدارة <LiveDot live={api.live} /></span></div>
        {link('/', 'الرئيسية', LayoutDashboard)}
        <div className="group">المهام</div>
        {link('/drivers', 'السائقون والمرافقون', Users, p.drivers)}
        {link('/cards', 'الكروت المطبوعة', CreditCard)}
        {link('/device-approvals', 'أجهزة السائقين', Smartphone, p.devices)}
        {link('/withdrawals', 'طلبات السحب', Banknote, p.withdrawals)}
        {link('/grant-requests', 'طلبات إضافة الرصيد وخصمه', HandCoins, p.grant_requests)}
        {link('/bonuses', 'المكافآت', Gift)}
        {link('/food-requests', 'طلبات الطعام الإضافية', UtensilsCrossed, p.food_requests)}
        {link('/identify-requests', 'خدمة بدون هاتف', PhoneOff, p.identify_requests)}
        {link(p.staff_reports ? '/staff-reports?status=pending&period=all' : '/staff-reports', 'تقارير الكاشيرات', ClipboardList, p.staff_reports)}
        {link('/flagged', 'أحداث للمراجعة', Flag, p.flagged)}
        {link('/alerts', 'تنبيهات الاحتيال', ShieldAlert, p.alerts)}
        <div className="group">السجلات</div>
        {link('/activity', 'الزيارات والمبيعات', ActivityIcon)}
        {link('/shift-analysis', 'تحليل الورديات', ClipboardCheck)}
        {link('/analytics', 'تحليل حركة السائقين', BarChart3)}
        {link('/consumption', 'استهلاك المطبخ والكافيه', ChefHat)}
        {!myBranch() && link('/audit', 'سجل التدقيق', ScrollText)}
        <div className="group">الإعداد</div>
        {link('/catalog', 'الأصناف والأسعار', Package)}
        {link('/vehicle-classes', 'المركبات والجنسيات', Car)}
        {link('/limits', 'الحدود والأسباب', SlidersHorizontal)}
        {isOwner() && link('/branches', 'الفروع', Building2)}
        {link('/staff', 'الموظفون والأجهزة', UserCog)}
        {link('/settings', 'الإعدادات', SettingsIcon)}
        {link('/notify', 'التنبيهات والصوت', BellRing)}
        <div className="user">
          <div className="who">
            <span className="avatar">{user?.name?.trim()[0] ?? '؟'}</span>
            <div><div className="name">{user?.name}</div><div className="role">{isOwner() ? 'المالك' : user?.branch_name ? `مدير ${user.branch_name}` : 'مدير'}</div></div>
          </div>
          <a href="#" onClick={(e) => { e.preventDefault(); void logout(); }}><LogOut {...ic} /><span className="label">تسجيل الخروج</span></a>
        </div>
      </nav>
      <div className="content">
        {summary.data?.otp_on_screen && (
          <div style={{ marginBottom: '1rem' }}><Notice kind="warn"><b>وضع تجريبي:</b> رمز دخول السائق يظهر على الشاشة بدل رسالة SMS، فيستطيع أي شخص الدخول برقم أي سائق. أوقفه قبل التشغيل الفعلي.</Notice></div>
        )}
        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="/drivers" element={<Drivers />} />
          <Route path="/drivers/:id" element={<DriverDetail />} />
          <Route path="/cards" element={<Cards />} />
          <Route path="/device-approvals" element={<DeviceApprovals />} />
          <Route path="/withdrawals" element={<Withdrawals />} />
          <Route path="/grant-requests" element={<GrantRequests />} />
          <Route path="/bonuses" element={<Bonuses />} />
          <Route path="/food-requests" element={<FoodRequests />} />
          <Route path="/identify-requests" element={<IdentifyRequests />} />
          <Route path="/staff-reports" element={<StaffReports />} />
          <Route path="/flagged" element={<Flagged />} />
          <Route path="/alerts" element={<Alerts />} />
          <Route path="/activity" element={<Activity />} />
          <Route path="/analytics" element={<Analytics />} />
          <Route path="/consumption" element={<Consumption />} />
          <Route path="/catalog" element={<Catalog />} />
          <Route path="/vehicle-classes" element={<Vehicles />} />
          <Route path="/limits" element={<Limits />} />
          <Route path="/shift-analysis" element={<ShiftAnalysis />} />
          <Route path="/staff" element={<Staff />} />
          <Route path="/branches" element={<Branches />} />
          <Route path="/settings" element={<Settings />} />
          <Route path="/notify" element={<div className="stack"><PageHead title="التنبيهات والصوت" sub="فعّلها على كل جهاز تستخدمه للإدارة: الكمبيوتر والهاتف" /><NotifyPanel api={api} what="طلبات التسجيل والسحب وإضافة الرصيد والهواتف الجديدة وتقارير الكاشيرات وتنبيهات الاحتيال" /></div>} />
          <Route path="/audit" element={<Audit />} />
          <Route path="*" element={<Navigate to="/" />} />
        </Routes>
      </div>
    </div>
  );
}
