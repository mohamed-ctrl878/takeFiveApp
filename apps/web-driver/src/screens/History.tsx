import { useState } from 'react';
import { ArrowDownLeft, ArrowUpRight, Clock } from 'lucide-react';
import { Empty, ErrorBox, fmtAsset, fmtDateTime, ic, kindText, Spinner, useLive, useLoad } from '@tf/web-common';
import { api } from '../lib';

interface Entry { id: number; asset: 'POINTS' | 'EGP'; amount: number; kind: string; source_type?: string | null; occurred_at: string }

export function History() {
  const [items, setItems] = useState<Entry[]>([]);
  const [cursor, setCursor] = useState<number | null>(null);
  const first = useLoad(async () => {
    const r = await api.get<{ items: Entry[]; next_cursor: number | null }>('/v1/driver/transactions');
    setItems(r.items); setCursor(r.next_cursor); return r;
  });
  useLive(api.live, ['history', 'wallet'], first.reload);
  const more = async () => {
    const r = await api.get<{ items: Entry[]; next_cursor: number | null }>(`/v1/driver/transactions?cursor=${cursor}`);
    setItems((x) => [...x, ...r.items]); setCursor(r.next_cursor);
  };
  if (first.loading && !items.length) return <Spinner />;
  return (
    <div className="card">
      <div className="card-head"><h2><Clock {...ic} />سجل العمليات</h2></div>
      <ErrorBox error={first.error} />
      {!items.length ? <Empty>لا توجد عمليات بعد</Empty> : (
        <ul className="list">
          {items.map((e) => (
            <li key={e.id}>
              <span className={`li-ic ${e.amount > 0 ? 'pos' : 'neg'}`}>{e.amount > 0 ? <ArrowDownLeft {...ic} /> : <ArrowUpRight {...ic} />}</span>
              <div className="grow"><div className="li-title">{e.source_type === 'admin_grant' || e.source_type === 'grant_request' ? 'منحة من الإدارة' : kindText(e.kind)}</div><div className="li-sub">{fmtDateTime(e.occurred_at)}</div></div>
              <span className={`amount ${e.amount > 0 ? 'pos' : 'neg'}`}>{e.amount > 0 ? '+' : '−'}{fmtAsset(Math.abs(e.amount), e.asset)}</span>
            </li>
          ))}
        </ul>
      )}
      {cursor && <button className="btn ghost block" onClick={more}>عرض المزيد</button>}
    </div>
  );
}
