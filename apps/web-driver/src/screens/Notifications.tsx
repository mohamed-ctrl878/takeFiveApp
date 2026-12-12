import { useEffect } from 'react';
import { Bell, BellOff } from 'lucide-react';
import { Empty, fmtDateTime, ic, Spinner, useLoad } from '@tf/web-common';
import { api } from '../lib';

export function Notifications() {
  const list = useLoad(() => api.get<{ id: string; title: string; body: string; created_at: string; read_at: string | null }[]>('/v1/driver/notifications'));
  useEffect(() => { void api.post('/v1/driver/notifications/read').catch(() => undefined); }, []);
  if (list.loading && !list.data) return <Spinner />;
  return (
    <div className="card">
      <div className="card-head"><h2><Bell {...ic} />الإشعارات</h2></div>
      {!list.data?.length ? <Empty icon={<BellOff {...ic} />}>لا توجد إشعارات بعد</Empty> : (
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
  );
}
