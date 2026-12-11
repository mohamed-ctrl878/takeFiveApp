import { useState } from 'react';
import { Empty, ErrorBox, fmtAsset, fmtDateTime, kindText, Spinner, useLoad } from '@tf/web-common';
import { api } from '../lib';

interface Entry { id: number; asset: 'POINTS' | 'EGP'; amount: number; kind: string; occurred_at: string }

export function History() {
  const [items, setItems] = useState<Entry[]>([]);
  const [cursor, setCursor] = useState<number | null>(null);
  const first = useLoad(async () => {
    const r = await api.get<{ items: Entry[]; next_cursor: number | null }>('/v1/driver/transactions');
    setItems(r.items); setCursor(r.next_cursor); return r;
  });
  const more = async () => {
    const r = await api.get<{ items: Entry[]; next_cursor: number | null }>(`/v1/driver/transactions?cursor=${cursor}`);
    setItems((x) => [...x, ...r.items]); setCursor(r.next_cursor);
  };
  if (first.loading && !items.length) return <Spinner />;
  return (
    <div className="card">
      <h2>سجل العمليات</h2>
      <ErrorBox error={first.error} />
      {!items.length ? <Empty>لا توجد عمليات بعد</Empty> : (
        <ul className="list">
          {items.map((e) => (
            <li key={e.id}>
              <div className="grow"><div>{kindText(e.kind)}</div><div className="muted small">{fmtDateTime(e.occurred_at)}</div></div>
              <span className={`amount ${e.amount > 0 ? 'pos' : 'neg'}`}>{e.amount > 0 ? '+' : '−'}{fmtAsset(Math.abs(e.amount), e.asset)}</span>
            </li>
          ))}
        </ul>
      )}
      {cursor && <button className="btn ghost block" onClick={more}>عرض المزيد</button>}
    </div>
  );
}
