import { useEffect, useState } from 'react';
import { ActionButton, Badge, Empty, fmtDateTime, fmtMoney, fmtPoints, reasonText, useOnline } from '@tf/web-common';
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
      <div className="card stack">
        <div className="row between">
          <h2 style={{ margin: 0 }}>المزامنة</h2>
          <span className={`badge ${online ? 's-active' : 's-suspended'}`}>{online ? 'متصل' : 'غير متصل'}</span>
        </div>
        <p className="muted small" style={{ margin: 0 }}>
          آخر مزامنة: {snap ? fmtDateTime(snap.last_sync_at) : '—'}<br />
          العمل بدون إنترنت متاح حتى: {snap ? fmtDateTime(snap.offline_valid_until) : '—'}
        </p>
        {summary && (
          <div className="alert info small">آخر رفع: {summary.accepted} مقبولة، {summary.flagged} للمراجعة{summary.retry ? `، ${summary.retry} ستُعاد` : ''}</div>
        )}
        <ActionButton className="btn block" disabled={!online} onClick={() => syncNow()}>مزامنة الآن ({pending.length})</ActionButton>
      </div>
      {flagged.length > 0 && (
        <div className="card">
          <h3>عمليات تحتاج مراجعة الإدارة</h3>
          <ul className="list">{flagged.map((e) => <Row key={e.client_event_id} e={e} />)}</ul>
        </div>
      )}
      <div className="card">
        <h3>آخر العمليات على هذا الجهاز</h3>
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
      <div className="grow">
        <div>{e.type === 'REWARD' ? 'مكافأة' : 'بيع'} · {e.driver_name} · {amount}</div>
        <div className="muted small">{fmtDateTime(e.created_at)}{e.result?.reason_code ? ` · ${reasonText(e.result.reason_code)}` : ''}</div>
      </div>
      <Badge status={e.status} />
    </li>
  );
}
