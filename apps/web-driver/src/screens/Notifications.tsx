import { useEffect } from 'react';
import { Empty, fmtDateTime, Spinner, useLoad } from '@tf/web-common';
import { api } from '../lib';

export function Notifications() {
  const list = useLoad(() => api.get<{ id: string; title: string; body: string; created_at: string; read_at: string | null }[]>('/v1/driver/notifications'));
  useEffect(() => { void api.post('/v1/driver/notifications/read').catch(() => undefined); }, []);
  if (list.loading && !list.data) return <Spinner />;
  return (
    <div className="card">
      <h2>الإشعارات</h2>
      {!list.data?.length ? <Empty>لا توجد إشعارات</Empty> : (
        <ul className="list">
          {list.data.map((n) => (
            <li key={n.id}>
              <div className="grow">
                <div style={{ fontWeight: n.read_at ? 400 : 700 }}>{n.title}</div>
                {n.body && <div className="muted small">{n.body}</div>}
                <div className="muted small">{fmtDateTime(n.created_at)}</div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
