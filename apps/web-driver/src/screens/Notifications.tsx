import { useEffect, useState } from 'react';
import { Bell, BellOff } from 'lucide-react';
import { Empty, fmtDateTime, ic, NotifyPanel, Spinner, useLive, useLoad } from '@tf/web-common';
import { api } from '../lib';

export function Notifications({ onRead }: { onRead?: () => void }) {
  const list = useLoad(() => api.get<{ id: string; title: string; body: string; created_at: string; read_at: string | null }[]>('/v1/driver/notifications'));
  // Shown while open: a new one appears at once and counts as read.
  const markRead = () => api.post('/v1/driver/notifications/read').then(() => onRead?.()).catch(() => undefined);
  useEffect(() => { void markRead(); }, []);
  useLive(api.live, ['notifications'], async () => { await list.reload(); await markRead(); });
  return (
    <div className="stack">
      <NotifyPanel api={api} what="المكافآت وطلبات الدفع وتحويلات السحب" />
      <div className="card">
        <div className="card-head"><h2><Bell {...ic} />الإشعارات</h2></div>
        {list.loading && !list.data ? <Spinner /> : !list.data?.length ? <Empty icon={<BellOff {...ic} />}>لا توجد إشعارات بعد</Empty> : (
          <ul className="list">
            {list.data.map((n) => (
              <li key={n.id}>
                <span className="li-ic" style={n.read_at ? undefined : { background: 'var(--red-soft)', color: 'var(--red)' }}><Bell {...ic} /></span>
                <div className="grow">
                  <div className="li-title" style={{ fontWeight: n.read_at ? 600 : 800 }}>{n.title}</div>
                  {n.body && <div className="small">{n.body}</div>}
                  <div className="li-sub">{fmtDateTime(n.created_at)}</div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
