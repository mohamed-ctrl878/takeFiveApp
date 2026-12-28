import { useState } from 'react';
import { ArrowDownLeft, ArrowUpRight, Clock, UtensilsCrossed } from 'lucide-react';
import { Empty, ErrorBox, fmtAsset, fmtDateTime, fmtNum, ic, kindText, Spinner, useLive, useLoad } from '@tf/web-common';
import { api } from '../lib';

/** `amount` null: the administration hides this balance; `direction` still says in or out. */
interface Entry {
  id: number; asset: 'POINTS' | 'EGP'; amount: number | null; direction?: 'in' | 'out'; kind: string; source_type?: string | null; occurred_at: string;
  /** The branches whose balance it concerns; every_branch: (also) the balance usable everywhere. */
  branch_names?: string[]; every_branch?: boolean;
}

/** Where a line's balance can be used, once there is more than one branch. */
const where = (e: Entry) => {
  const parts = [...(e.branch_names ?? []), ...(e.every_branch && e.branch_names?.length ? ['كل الفروع'] : [])];
  return parts.length ? ` · ${parts.join('، ')}` : '';
};

export function History() {
  const [items, setItems] = useState<Entry[]>([]);
  const [cursor, setCursor] = useState<number | null>(null);
  const first = useLoad(async () => {
    const r = await api.get<{ items: Entry[]; next_cursor: number | null }>('/v1/driver/transactions');
    setItems(r.items); setCursor(r.next_cursor); return r;
  });
  useLive(api.live, ['history', 'wallet', 'view'], first.reload);
  const more = async () => {
    const r = await api.get<{ items: Entry[]; next_cursor: number | null }>(`/v1/driver/transactions?cursor=${cursor}`);
    setItems((x) => [...x, ...r.items]); setCursor(r.next_cursor);
  };
  if (first.loading && !items.length) return <Spinner />;
  return (
    <div className="stack">
    <FoodHistory />
    <div className="card">
      <div className="card-head"><h2><Clock {...ic} />سجل العمليات</h2></div>
      <ErrorBox error={first.error} />
      {!items.length ? <Empty>لا توجد عمليات بعد</Empty> : (
        <ul className="list">
          {items.map((e) => { const inc = e.amount != null ? e.amount > 0 : e.direction === 'in'; return (
            <li key={e.id}>
              <span className={`li-ic ${inc ? 'pos' : 'neg'}`}>{inc ? <ArrowDownLeft {...ic} /> : <ArrowUpRight {...ic} />}</span>
              <div className="grow"><div className="li-title">{e.source_type === 'grant_request' && !inc ? 'خصم من الرصيد' : e.source_type === 'bonus' ? 'مكافأة من الإدارة' : e.source_type === 'admin_grant' || e.source_type === 'grant_request' ? 'منحة من الإدارة' : kindText(e.kind)}</div><div className="li-sub">{fmtDateTime(e.occurred_at)}{where(e)}</div></div>
              {e.amount != null && <span className={`amount ${inc ? 'pos' : 'neg'}`}>{inc ? '+' : '−'}{fmtAsset(Math.abs(e.amount), e.asset)}</span>}
            </li>
          ); })}
        </ul>
      )}
      {cursor && <button className="btn ghost block" onClick={more}>عرض المزيد</button>}
    </div>
    </div>
  );
}

const FOOD_REASON: Record<string, string> = { grant: 'وجبة الزيارة', redeem: 'استلمت من المطبخ', extra: 'زيادة من المطبخ', expire: 'انتهى وقتها', adjust: 'تعديل من الإدارة', bonus: 'مكافأة من الإدارة' };
interface FoodEntry { id: number; qty: number; reason: string; kind: string; created_at: string; receipt_no: number | null }

/** Food: what each visit gave and what was received from the kitchen. */
function FoodHistory() {
  const list = useLoad(() => api.get<FoodEntry[]>('/v1/driver/food/history'));
  useLive(api.live, ['food', 'view'], list.reload);
  if (!list.data?.length) return null;
  return (
    <div className="card">
      <div className="card-head"><h2><UtensilsCrossed {...ic} />الوجبات</h2></div>
      <ul className="list">{list.data.map((e) => (
        <li key={e.id}>
          <div className="grow"><div className="li-title">{e.kind} · {FOOD_REASON[e.reason] ?? e.reason}</div>
            <div className="li-sub">{fmtDateTime(e.created_at)}{e.receipt_no ? ` · إيصال ${e.receipt_no}` : ''}</div></div>
          <span className={`amount ${e.qty > 0 ? 'pos' : 'neg'}`}>{e.qty > 0 ? '+' : '−'}{fmtNum(Math.abs(e.qty))}</span>
        </li>
      ))}</ul>
    </div>
  );
}
