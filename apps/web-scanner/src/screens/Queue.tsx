import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Gift, History, RefreshCw, ShieldCheck, ShoppingBag } from 'lucide-react';
import { ActionButton, Badge, Empty, fmtDateTime, fmtMoney, fmtPoints, ic, Notice, NotifyPanel, persistStorage, reasonText, storageState, useOnline, wakeLockSupported } from '@tf/web-common';
import { api, isKitchen, staff } from '../lib/session';
import { db, getSnapshot, type QueuedEvent, type Snapshot } from '../lib/db';
import { lastSummary, now, onSyncChange, syncNow, type SyncSummary } from '../lib/sync';

export function QueueScreen() {
  const online = useOnline();
  const [events, setEvents] = useState<QueuedEvent[]>([]);
  const [snap, setSnap] = useState<Snapshot>();
  const [summary, setSummary] = useState<SyncSummary>();
  const load = async () => {
    setEvents(await db.events.orderBy('created_at').reverse().limit(200).toArray());
    setSnap(await getSnapshot()); setSummary(await lastSummary());
  };
  useEffect(() => { void load(); return onSyncChange(() => void load()); }, []);
  const pending = events.filter((e) => e.status === 'queued' || e.status === 'uploading');
  const flagged = events.filter((e) => e.status === 'flagged');

  return (
    <div className="stack">
      <NotifyPanel api={api} what={isKitchen(staff.get()?.station) ? 'ردود الإدارة' : 'طلبات السحب الجديدة وردود الإدارة على طلبات إضافة الرصيد'} />
      <div className="card stack">
        <div className="card-head" style={{ margin: 0 }}>
          <h2><RefreshCw {...ic} />المزامنة</h2>
          <span className={`badge ${online ? 's-active' : 's-suspended'}`}>{online ? 'متصل' : 'غير متصل'}</span>
        </div>
        <p className="muted small" style={{ margin: 0 }}>
          آخر مزامنة: {snap ? fmtDateTime(snap.last_sync_at) : '—'}<br />
          العمل بدون إنترنت متاح حتى: {snap ? fmtDateTime(snap.offline_valid_until) : '—'}
        </p>
        {summary && (
          <Notice>آخر رفع: {summary.accepted} مقبولة، {summary.flagged} للمراجعة{summary.retry ? `، ${summary.retry} ستُعاد` : ''}</Notice>
        )}
        <ActionButton className="btn block" disabled={!online} onClick={() => syncNow()}>مزامنة الآن ({pending.length})</ActionButton>
      </div>
      <OfflineReady snap={snap} />
      {flagged.length > 0 && (
        <div className="card">
          <div className="card-head"><h2><AlertTriangle {...ic} />عمليات تحتاج مراجعة الإدارة</h2></div>
          <ul className="list">{flagged.map((e) => <Row key={e.client_event_id} e={e} />)}</ul>
        </div>
      )}
      <div className="card">
        <div className="card-head"><h2><History {...ic} />آخر العمليات على هذا الجهاز</h2></div>
        {!events.length ? <Empty /> : <ul className="list">{events.filter((e) => e.status !== 'flagged').map((e) => <Row key={e.client_event_id} e={e} />)}</ul>}
      </div>
    </div>
  );
}

function Row({ e }: { e: QueuedEvent }) {
  const amount = e.type === 'REWARD'
    ? `${fmtPoints(e.points)}${e.cash_minor ? ` + ${fmtMoney(e.cash_minor)}` : ''}`
    : e.points ? fmtPoints(e.points) : fmtMoney(e.cash_minor);
  return (
    <li>
      <span className="li-ic">{e.type === 'REWARD' ? <Gift {...ic} /> : <ShoppingBag {...ic} />}</span>
      <div className="grow">
        <div className="li-title">{e.type === 'REWARD' ? 'مكافأة' : 'بيع'} · {e.driver_name}</div>
        <div className="li-sub">{amount} · {fmtDateTime(e.created_at)}{e.result?.reason_code ? ` · ${reasonText(e.result.reason_code)}` : ''}</div>
      </div>
      <Badge status={e.status} />
    </li>
  );
}

interface Readiness { app: boolean; drivers: number; persisted: boolean | null; usage: number | null; quota: number | null }

/** Before the connection drops: what this device already holds so the counter keeps working without internet. */
function OfflineReady({ snap }: { snap?: Snapshot }) {
  const [r, setR] = useState<Readiness>();
  const check = async () => {
    const reg = await navigator.serviceWorker?.getRegistration().catch(() => undefined);
    setR({ app: !!reg?.active, drivers: await db.drivers.count(), ...(await storageState()) });
  };
  useEffect(() => { void check(); }, [snap?.last_sync_at]);
  if (!r) return null;
  const hoursLeft = snap ? Math.max(0, (Date.parse(snap.offline_valid_until) - now()) / 3600_000) : 0;
  const mb = (n: number) => `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} م.ب`;
  const rows: { id: string; ok: boolean; title: string; detail: string }[] = [
    { id: 'app', ok: r.app, title: 'ملفات التطبيق محفوظة على الجهاز', detail: r.app ? 'يفتح حتى بدون إنترنت' : 'افتح التطبيق مرة وهو متصل وانتظر رسالة «جاهز للعمل بدون إنترنت»' },
    { id: 'data', ok: !!snap && r.drivers > 0, title: 'بيانات الأعضاء والأسعار', detail: snap ? `${r.drivers} عضو · آخر تحديث ${fmtDateTime(snap.last_sync_at)}` : 'لم تُحمَّل بعد: اتصل بالإنترنت مرة' },
    { id: 'window', ok: hoursLeft >= 1, title: 'مدة العمل بدون إنترنت', detail: snap ? (hoursLeft >= 1 ? `متبقٍ حوالي ${Math.floor(hoursLeft)} ساعة` : 'انتهت أو قاربت: اتصل للمزامنة') : '—' },
    { id: 'storage', ok: r.persisted === true, title: 'حماية العمليات المحفوظة من الحذف', detail: r.persisted ? 'المتصفح لن يمسحها عند امتلاء الذاكرة' : r.persisted === null ? 'المتصفح لا يدعم الحماية: ارفع العمليات أولاً بأول' : 'غير محمية بعد: اضغط «حماية التخزين» أو ثبّت التطبيق على الشاشة الرئيسية' },
    { id: 'screen', ok: wakeLockSupported(), title: 'الشاشة تبقى مضاءة', detail: wakeLockSupported() ? 'لا تنطفئ أثناء فتح التطبيق' : 'المتصفح لا يدعمها: اضبط إطفاء الشاشة من إعدادات الجهاز' },
  ];
  const ready = rows.slice(0, 3).every((x) => x.ok);
  return (
    <div className="card stack" data-testid="offline-ready">
      <div className="card-head" style={{ margin: 0 }}>
        <h2><ShieldCheck {...ic} />الجاهزية للعمل بدون إنترنت</h2>
        <span className={`badge ${ready ? 's-active' : 's-suspended'}`}>{ready ? 'جاهز' : 'غير جاهز'}</span>
      </div>
      <ul className="list">
        {rows.map((x) => (
          <li key={x.id} data-testid={`ready-${x.id}`} data-ok={x.ok}>
            <span className="li-ic" style={{ color: x.ok ? 'var(--ok)' : 'var(--warn)' }}>{x.ok ? <CheckCircle2 {...ic} /> : <AlertTriangle {...ic} />}</span>
            <div className="grow">
              <div className="li-title">{x.title} · {x.ok ? 'نعم' : 'لا'}</div>
              <div className="li-sub">{x.detail}</div>
            </div>
          </li>
        ))}
      </ul>
      {r.usage != null && r.quota != null && <p className="muted small" style={{ margin: 0 }}>المساحة المستخدمة {mb(r.usage)} من {mb(r.quota)} متاحة</p>}
      {r.persisted === false && <ActionButton className="btn ghost block" onClick={async () => { await persistStorage(); await check(); }}>حماية التخزين</ActionButton>}
    </div>
  );
}
