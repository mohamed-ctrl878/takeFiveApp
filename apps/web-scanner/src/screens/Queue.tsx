import { useEffect, useState } from 'react';
import { AlertTriangle, Gift, History, RefreshCw, ShoppingBag } from 'lucide-react';
import { ActionButton, Badge, Empty, fmtDateTime, fmtMoney, fmtPoints, ic, Notice, NotifyPanel, reasonText, useOnline } from '@tf/web-common';
import { api, isKitchen, staff } from '../lib/session';
import { db, getSnapshot, type QueuedEvent, type Snapshot } from '../lib/db';
import { lastSummary, onSyncChange, syncNow, type SyncSummary } from '../lib/sync';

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
