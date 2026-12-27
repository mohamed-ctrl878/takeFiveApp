import { Gift, HandCoins, ShoppingBag } from 'lucide-react';
import { Empty, ErrorBox, ic, fmtAsset, fmtDateTime, fmtMoney, fmtPoints, outcomeText, Spinner, statusText, useLive, useLoad } from '@tf/web-common';
import { api } from '../lib/session';

export function Activity() {
  const a = useLoad(() => api.get<{ visits: any[]; orders: any[]; grants?: any[] }>('/v1/scanner/activity'));
  useLive(api.live, ['activity', 'grant_requests'], a.reload);
  if (a.loading && !a.data) return <Spinner />;
  if (a.error) return <><ErrorBox error={a.error} /><p className="muted center">النشاط يحتاج اتصالاً بالإنترنت. عمليات الجهاز في شاشة المزامنة.</p></>;
  return (
    <div className="stack">
      <div className="card">
        <div className="card-head"><h2><Gift {...ic} />زياراتي الأخيرة</h2></div>
        {!a.data?.visits.length ? <Empty /> : (
          <ul className="list">{a.data.visits.map((v) => (
            <li key={v.id}><div className="grow"><div className="li-title">{v.driver_name}</div><div className="li-sub">{outcomeText(v.outcome)}{v.vehicle ? ` · ${v.vehicle}` : ''}{v.nationality ? ` · ${v.nationality}` : ''} · {fmtDateTime(v.occurred_at)}{v.source === 'offline' ? ' · بدون إنترنت' : ''}</div></div>
              <span className="amount pos">{fmtPoints(v.points)}{v.cash_minor ? ` + ${fmtMoney(v.cash_minor)}` : ''}</span></li>
          ))}</ul>
        )}
      </div>
      <div className="card">
        <div className="card-head"><h2><ShoppingBag {...ic} />مبيعاتي الأخيرة</h2></div>
        {!a.data?.orders.length ? <Empty /> : (
          <ul className="list">{a.data.orders.map((o) => (
            <li key={o.id}><div className="grow"><div className="li-title">{o.driver_name}</div><div className="li-sub">{fmtDateTime(o.created_at)} · {statusText(o.status)}</div></div>
              <span className="amount">{fmtAsset(o.total, o.pay_asset)}</span></li>
          ))}</ul>
        )}
      </div>
      <div className="card">
        <div className="card-head"><h2><HandCoins {...ic} />الإضافة والخصم اليدوي</h2></div>
        {!a.data?.grants?.length ? <Empty /> : (
          <ul className="list">{a.data.grants.map((g) => (
            <li key={g.id}><div className="grow"><div className="li-title">{g.driver_name}{g.direction === 'deduct' ? ' · خصم' : ''}</div><div className="li-sub">{fmtDateTime(g.created_at)} · {statusText(g.status)}{g.auto_approved ? ' مباشرة' : ''}{g.reject_reason ? `: ${g.reject_reason}` : ''}</div></div>
              <span className={`amount ${g.direction === 'deduct' ? 'neg' : ''}`}>{g.direction === 'deduct' ? '−' : ''}{fmtAsset(g.amount, g.asset)}</span></li>
          ))}</ul>
        )}
      </div>
    </div>
  );
}
