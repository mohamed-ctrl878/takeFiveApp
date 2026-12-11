import { useEffect, useMemo, useState } from 'react';
import type { Asset } from '@tf/domain';
import { ErrorBox, fmtAsset, useInterval, useRealtime } from '@tf/web-common';
import { createOrder, offlinePurchase, type DriverCard } from '../lib/actions';
import { db, type CachedItem } from '../lib/db';
import { api } from '../lib/session';

/** FR-10: build an order; online it waits for the driver's confirmation, offline it is capped and queued. */
export function Sell({ card, onDone }: { card: DriverCard; onDone: (text: string | null, queued?: boolean) => void }) {
  const [items, setItems] = useState<CachedItem[]>([]);
  const [cart, setCart] = useState<Record<string, number>>({});
  const [asset, setAsset] = useState<Asset>('POINTS');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [order, setOrder] = useState<{ order_id: string; total: number; expires_at: string; status: string } | null>(null);
  const [secs, setSecs] = useState(0);

  useEffect(() => { void db.catalog.toArray().then((x) => setItems(x.filter((i) => i.active))); }, []);
  const price = (i: CachedItem) => (asset === 'POINTS' ? i.price_points : i.price_cash_minor);
  const lines = Object.entries(cart).filter(([, q]) => q > 0).map(([itemId, qty]) => ({ itemId, qty }));
  const total = useMemo(() => lines.reduce((a, l) => a + (price(items.find((i) => i.id === l.itemId)!) ?? 0) * l.qty, 0), [cart, asset, items]);
  const balance = asset === 'POINTS' ? card.balance.points : card.balance.cash_minor;
  const add = (id: string, d: number) => setCart((c) => ({ ...c, [id]: Math.max(0, (c[id] ?? 0) + d) }));

  const finish = (status: string) => {
    if (status === 'paid') onDone(`تم الدفع: ${fmtAsset(order!.total, asset)}`);
    else { setOrder(null); setError({ code: status === 'expired' ? 'ORDER_EXPIRED' : 'ORDER_NOT_PENDING' }); }
  };
  useRealtime(order ? api.tokens?.access_token : undefined, {
    'order.paid': (o) => { if (o.order_id === order?.order_id) finish('paid'); },
    'order.cancelled': (o) => { if (o.order_id === order?.order_id) finish('cancelled'); },
  });
  useInterval(async () => {
    if (!order) return;
    setSecs(Math.max(0, Math.round((Date.parse(order.expires_at) - Date.now()) / 1000)));
    try {
      const o = await api.get(`/v1/scanner/orders/${order.order_id}`);
      if (o.status !== 'pending_confirmation') finish(o.status);
    } catch { /* keep waiting */ }
  }, order ? 2000 : null);

  const submit = async () => {
    setBusy(true); setError(undefined);
    try {
      if (navigator.onLine && !card.offline) {
        try {
          const o = await createOrder(card, lines, asset);
          setOrder(o); setSecs(Math.round((Date.parse(o.expires_at) - Date.now()) / 1000));
          return;
        } catch (e: any) { if (!e?.isNetwork) throw e; }
      }
      const p = await offlinePurchase(card, lines, asset);
      onDone(`تم البيع بدون إنترنت: ${fmtAsset(p.total, asset)} (سيُرفع لاحقاً)`, true);
    } catch (e) { setError(e); } finally { setBusy(false); }
  };

  if (order) {
    return (
      <div className="card stack center">
        <h2>بانتظار تأكيد السائق</h2>
        <div style={{ fontSize: '1.8rem', fontWeight: 800 }}>{fmtAsset(order.total, asset)}</div>
        <p className="muted">اطلب من {card.name} تأكيد المبلغ على هاتفه. المتبقي {secs} ثانية.</p>
        <button className="btn ghost block" onClick={async () => { await api.post(`/v1/scanner/orders/${order.order_id}/cancel`).catch(() => undefined); onDone(null); }}>إلغاء الطلب</button>
      </div>
    );
  }

  return (
    <div className="stack">
      <div className="card">
        <div className="row between">
          <h2 style={{ margin: 0 }}>بيع لـ {card.name}</h2>
          <div className="row">
            <button className={`btn small ${asset === 'POINTS' ? '' : 'ghost'}`} onClick={() => setAsset('POINTS')}>نقاط</button>
            <button className={`btn small ${asset === 'EGP' ? '' : 'ghost'}`} onClick={() => setAsset('EGP')}>نقدي</button>
          </div>
        </div>
        <p className="muted small">الرصيد{card.offline ? ' (آخر معروف)' : ''}: {fmtAsset(balance, asset)}</p>
        <ul className="list">
          {items.map((i) => {
            const p = price(i);
            return (
              <li key={i.id} style={{ opacity: p == null ? 0.45 : 1 }}>
                <div className="grow"><div>{i.name_ar}</div><div className="muted small">{p == null ? (asset === 'POINTS' ? 'لا يُباع بالنقاط' : 'لا يُباع نقداً') : fmtAsset(p, asset)}</div></div>
                <button className="btn small ghost" disabled={p == null || !cart[i.id]} onClick={() => add(i.id, -1)}>−</button>
                <b style={{ minWidth: 24, textAlign: 'center' }}>{cart[i.id] ?? 0}</b>
                <button className="btn small" disabled={p == null} onClick={() => add(i.id, 1)}>+</button>
              </li>
            );
          })}
        </ul>
      </div>
      <div className="card row between"><span>الإجمالي</span><b style={{ fontSize: '1.3rem' }}>{fmtAsset(total, asset)}</b></div>
      {total > balance && <div className="alert warn">الإجمالي أكبر من الرصيد.</div>}
      <ErrorBox error={error} />
      <button className="btn huge" disabled={busy || !lines.length || lines.some((l) => price(items.find((i) => i.id === l.itemId)!) == null)} onClick={submit}>تحصيل</button>
      <button className="btn ghost block" onClick={() => onDone(null)}>رجوع</button>
    </div>
  );
}
