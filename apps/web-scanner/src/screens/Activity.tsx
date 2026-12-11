import { Empty, ErrorBox, fmtAsset, fmtDateTime, fmtMoney, fmtPoints, outcomeText, Spinner, statusText, useLoad } from '@tf/web-common';
import { api } from '../lib/session';

export function Activity() {
  const a = useLoad(() => api.get<{ visits: any[]; orders: any[] }>('/v1/scanner/activity'));
  if (a.loading && !a.data) return <Spinner />;
  if (a.error) return <><ErrorBox error={a.error} /><p className="muted center">النشاط يحتاج اتصالاً بالإنترنت. عمليات الجهاز في شاشة المزامنة.</p></>;
  return (
    <div className="stack">
      <div className="card">
        <h2>زياراتي الأخيرة</h2>
        {!a.data?.visits.length ? <Empty /> : (
          <ul className="list">{a.data.visits.map((v) => (
            <li key={v.id}><div className="grow"><div>{v.driver_name} · {outcomeText(v.outcome)}</div><div className="muted small">{fmtDateTime(v.occurred_at)}{v.source === 'offline' ? ' · بدون إنترنت' : ''}</div></div>
              <span>{fmtPoints(v.points)}{v.cash_minor ? ` + ${fmtMoney(v.cash_minor)}` : ''}</span></li>
          ))}</ul>
        )}
      </div>
      <div className="card">
        <h2>مبيعاتي الأخيرة</h2>
        {!a.data?.orders.length ? <Empty /> : (
          <ul className="list">{a.data.orders.map((o) => (
            <li key={o.id}><div className="grow"><div>{o.driver_name}</div><div className="muted small">{fmtDateTime(o.created_at)} · {statusText(o.status)}</div></div>
              <span>{fmtAsset(o.total, o.pay_asset)}</span></li>
          ))}</ul>
        )}
      </div>
    </div>
  );
}
