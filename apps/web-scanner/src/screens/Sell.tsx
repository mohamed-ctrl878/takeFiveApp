import { useEffect, useMemo, useRef, useState } from 'react';
import type { Asset } from '@tf/domain';
import { ArrowRight, Hourglass, Minus, Plus, ShoppingCart, Smartphone } from 'lucide-react';
import { ErrorBox, fmtAsset, ic, isCompanion, Notice, playSound, Spinner, useInterval, useRealtime, uuidv7 } from '@tf/web-common';
import { createOrder, offlinePurchase, type DriverCard } from '../lib/actions';
import { db, getSnapshot, type CachedItem } from '../lib/db';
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
  const cardSale = useRef(uuidv7()); // a printed card pays at once, so a retry after a lost answer must be the same sale

  /** null until the saved settings are read: the points/cash switch must not show and then vanish under the cashier's finger. */
  const [pointsOn, setPointsOn] = useState<boolean | null>(null);
  useEffect(() => { void db.catalog.toArray().then((x) => setItems(x.filter((i) => i.active))); }, []);
  // Points can be turned off by the administration: they still add up, but nothing is bought with them.
  useEffect(() => { void getSnapshot().then((x) => { const on = !!x?.settings.pointsSpendingEnabled; setPointsOn(on); if (!on) setAsset('EGP'); }); }, []);
  const price = (i: CachedItem) => (asset === 'POINTS' ? i.price_points : i.price_cash_minor);
  const lines = Object.entries(cart).filter(([, q]) => q > 0).map(([itemId, qty]) => ({ itemId, qty }));
  const total = useMemo(() => lines.reduce((a, l) => a + (price(items.find((i) => i.id === l.itemId)!) ?? 0) * l.qty, 0), [cart, asset, items]);
  const balance = asset === 'POINTS' ? card.balance.points : card.balance.cash_minor;
  const add = (id: string, d: number) => setCart((c) => ({ ...c, [id]: Math.max(0, (c[id] ?? 0) + d) }));

  const finish = (status: string) => {
    if (status === 'paid') playSound('success');
    if (status === 'paid') onDone(`تم الدفع: ${fmtAsset(order!.total, asset)}`);
    else { setOrder(null); setError({ code: status === 'expired' ? 'ORDER_EXPIRED' : 'ORDER_NOT_PENDING' }); }
  };
  useRealtime(api.live, {
    'order.paid': (o) => { if (o.order_id === order?.order_id) finish('paid'); },
    'order.cancelled': (o) => { if (o.order_id === order?.order_id) finish('cancelled'); },
  }, !!order);
  useInterval(async () => {
    if (!order) return;
    setSecs(Math.max(0, Math.round((Date.parse(order.expires_at) - Date.now()) / 1000)));
    try {
      const o = await api.get(`/v1/scanner/orders/${order.order_id}`);
      if (o.status !== 'pending_confirmation') finish(o.status);
    } catch { /* keep waiting */ }
  }, order ? 4000 : null); // backup for a missed socket message

  const submit = async () => {
    setBusy(true); setError(undefined);
    try {
      if (navigator.onLine && !card.offline) {
        try {
          const o = await createOrder(card, lines, asset, card.card_serial ? cardSale.current : undefined);
          if (o.status === 'paid') { onDone(`تم الدفع بالكارت: ${fmtAsset(o.total, o.pay_asset)}`); return; }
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
      <div className="card stack center" style={{ padding: '2rem 1.3rem' }}>
        <div style={{ width: 72, height: 72, borderRadius: 22, margin: '0 auto', display: 'grid', placeItems: 'center', background: 'var(--navy-soft)', color: 'var(--navy)' }}><Smartphone {...ic} style={{ width: 34, height: 34 }} /></div>
        <h2>بانتظار التأكيد من الهاتف</h2>
        <div style={{ fontSize: '2.2rem', fontWeight: 800, color: 'var(--navy)' }}>{fmtAsset(order.total, asset)}</div>
        <p className="muted">اطلب من {card.name} مراجعة المبلغ وتأكيده على هاتفه.</p>
        <div className="row" style={{ justifyContent: 'center' }}><span className="spinner" style={{ padding: 0 }}><span className="dot" /></span><span className="chip"><Hourglass {...ic} />{secs} ثانية</span></div>
        <button className="btn ghost block" onClick={async () => { await api.post(`/v1/scanner/orders/${order.order_id}/cancel`).catch(() => undefined); onDone(null); }}>إلغاء الطلب</button>
      </div>
    );
  }

  if (pointsOn === null) return <Spinner />;

  return (
    <div className="stack">
      <div className="card">
        <div className="card-head">
          <h2><ShoppingCart {...ic} />بيع لـ {card.name}</h2>
          {!isCompanion(card.member_type) && pointsOn && <div className="seg">
            <button className={asset === 'POINTS' ? 'on' : ''} onClick={() => { setAsset('POINTS'); setCart({}); }}>نقاط</button>
            <button className={asset === 'EGP' ? 'on' : ''} onClick={() => { setAsset('EGP'); setCart({}); }}>نقدي</button>
          </div>}
        </div>
        {!pointsOn && <p className="muted small" style={{ marginTop: 0 }}>الشراء بالنقاط متوقف حالياً بقرار الإدارة.</p>}
        <p className="muted small" style={{ marginTop: 0 }}>الرصيد{card.offline ? ' (آخر معروف)' : ''}: <b>{fmtAsset(balance, asset)}</b></p>
        <div>
          {items.map((i) => {
            const p = price(i);
            const q = cart[i.id] ?? 0;
            return (
              <div key={i.id} className={`item-row ${p == null ? 'off' : ''}`}>
                <div className="grow"><div style={{ fontWeight: 700 }}>{i.name_ar}</div><div className="muted small">{p == null ? (asset === 'POINTS' ? 'لا يُباع بالنقاط' : 'لا يُباع نقداً') : fmtAsset(p, asset)}</div></div>
                <div className="stepper">
                  <button disabled={p == null || !q} onClick={() => add(i.id, -1)} aria-label="إنقاص"><Minus {...ic} /></button>
                  <span className="q">{q}</span>
                  <button disabled={p == null} onClick={() => add(i.id, 1)} aria-label="زيادة"><Plus {...ic} /></button>
                </div>
              </div>
            );
          })}
        </div>
      </div>
      {total > balance && <Notice kind="warn">الإجمالي أكبر من الرصيد.</Notice>}
      <ErrorBox error={error} />
      <div className="total-bar">
        <div><div className="muted small">الإجمالي</div><div className="v">{fmtAsset(total, asset)}</div></div>
        <button className="btn brand" style={{ minWidth: 150, minHeight: 56 }} disabled={busy || !lines.length || total > balance || lines.some((l) => price(items.find((i) => i.id === l.itemId)!) == null)} onClick={submit}>تحصيل</button>
      </div>
      <button className="btn ghost block" onClick={() => onDone(null)}><ArrowRight {...ic} />رجوع</button>
    </div>
  );
}
