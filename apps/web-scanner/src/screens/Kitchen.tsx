import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeftRight, ArrowRight, Coins, Minus, Plus, QrCode, ReceiptText, ShoppingCart, Trash2, UtensilsCrossed } from 'lucide-react';
import { Camera, ActionButton, Empty, ErrorBox, fmtAsset, fmtDateTime, fmtNum, fmtPoints, ic, Notice, Spinner, useLive, useLoad } from '@tf/web-common';
import { getSnapshot } from '../lib/db';
import { FoodCounter } from './Food';
import type { CachedItem } from '../lib/db';
import { menu, newSaleId, sell, type Receipt } from '../lib/kitchen';
import { api } from '../lib/session';
import { bootstrap, onSyncChange } from '../lib/sync';
import { ReceiptView } from './Receipt';

/** Kitchen/cafe counter, paid with points (only when the administration turns points spending on). */
function KitchenPoints({ locked }: { locked: boolean }) {
  const [items, setItems] = useState<CachedItem[] | null>(null);
  const [category, setCategory] = useState('');
  const [cart, setCart] = useState<Record<string, number>>({});
  const [saleId, setSaleId] = useState(newSaleId);
  const [step, setStep] = useState<'menu' | 'scan'>('menu');
  const [busy, setBusy] = useState(false);
  const working = useRef(false); // the camera can report twice before React re-renders
  const [manual, setManual] = useState('');
  const [error, setError] = useState<unknown>();
  const [receipt, setReceipt] = useState<Receipt | null>(null);

  useEffect(() => { const load = () => void menu().then(setItems); load(); return onSyncChange(load); }, []);
  const categories = useMemo(() => [...new Set((items ?? []).map((i) => i.category))], [items]);
  const lines = (items ?? []).filter((i) => cart[i.id]).map((i) => ({ item: i, qty: cart[i.id]! }));
  const total = lines.reduce((a, l) => a + l.item.price_points! * l.qty, 0);
  // A different cart is a different sale.
  const change = (id: string, d: number) => { setCart((c) => ({ ...c, [id]: Math.min(100, Math.max(0, (c[id] ?? 0) + d)) })); setSaleId(newSaleId()); };
  const reset = () => { setCart({}); setSaleId(newSaleId()); setReceipt(null); setStep('menu'); setError(undefined); setCategory(''); };

  const onCode = async (qr: string) => {
    if (working.current || !qr || !lines.length) return;
    working.current = true; setBusy(true); setError(undefined);
    try {
      setReceipt(await sell(saleId, qr, lines.map((l) => ({ itemId: l.item.id, qty: l.qty })), total));
    } catch (e: any) {
      setError(e);
      if (e?.code === 'PRICE_CHANGED' || e?.code === 'ITEM_UNAVAILABLE') { await bootstrap().catch(() => undefined); setStep('menu'); }
    } finally { working.current = false; setBusy(false); }
  };

  if (receipt) return (
    <div className="stack">
      <Notice kind={receipt.receipt_no ? 'ok' : 'warn'}>تم خصم {fmtPoints(receipt.total)} من {receipt.driver_name}{receipt.receipt_no ? '' : ' (محفوظ، سيُرفع عند عودة الإنترنت)'}</Notice>
      <button className="btn huge brand" onClick={reset}><UtensilsCrossed {...ic} />طلب جديد</button>
      <ReceiptView receipt={receipt} auto />
    </div>
  );
  if (locked) return <Notice kind="error">الجهاز مقفل حتى تتم المزامنة.</Notice>;

  if (step === 'scan') return (
    <div className="stack">
      <div className="total-bar" style={{ position: 'static' }}>
        <div><div className="muted small">المطلوب خصمه</div><div className="v">{fmtPoints(total)}</div></div>
        <div className="muted small" style={{ textAlign: 'end' }}>{lines.map((l) => `${l.item.name_ar} × ${fmtNum(l.qty)}`).join('، ')}</div>
      </div>
      <Notice kind="warn">تُخصم النقاط فور مسح الرمز. تأكد من الطلب مع العميل أولاً.</Notice>
      <ErrorBox error={error} />
      <Camera onCode={(t) => void onCode(t)} paused={busy} hint="امسح رمز العميل لخصم النقاط" />
      <details>
        <summary className="muted">إدخال الرمز يدوياً أو بقارئ خارجي</summary>
        <form className="row" onSubmit={(e) => { e.preventDefault(); void onCode(manual.trim()); setManual(''); }}>
          <input className="grow ltr" value={manual} onChange={(e) => setManual(e.target.value)} placeholder="الصق نص الرمز" /><button className="btn" disabled={busy}>خصم</button>
        </form>
      </details>
      <button className="btn ghost block" disabled={busy} onClick={() => { setStep('menu'); setError(undefined); }}><ArrowRight {...ic} />رجوع لتعديل الطلب</button>
    </div>
  );

  const shown = (items ?? []).filter((i) => !category || i.category === category);
  return (
    <div className="stack">
      <ErrorBox error={error} />
      {!items ? <Spinner /> : !items.length ? <Empty icon={<UtensilsCrossed {...ic} />}>لا توجد أصناف لها سعر بالنقاط. تضيفها الإدارة من «الأصناف والأسعار».</Empty> : (
        <>
          {categories.length > 1 && <div className="cats">
            {['', ...categories].map((c) => <button key={c} className={category === c ? 'on' : ''} onClick={() => setCategory(c)}>{c || 'الكل'}</button>)}
          </div>}
          <div className="menu-grid">
            {shown.map((i) => (
              <button key={i.id} className={`menu-item ${cart[i.id] ? 'on' : ''}`} onClick={() => change(i.id, 1)}>
                {cart[i.id] ? <span className="count">{fmtNum(cart[i.id]!)}</span> : null}
                <b>{i.name_ar}</b><span>{fmtPoints(i.price_points!)}</span>
              </button>
            ))}
          </div>
        </>
      )}
      {lines.length > 0 && (
        <>
          <div className="card">
            <div className="card-head"><h2><ShoppingCart {...ic} />الطلب</h2><button className="btn small ghost" onClick={reset}><Trash2 {...ic} />مسح الكل</button></div>
            {lines.map(({ item, qty }) => (
              <div key={item.id} className="item-row">
                <div className="grow"><div style={{ fontWeight: 700 }}>{item.name_ar}</div><div className="muted small">{fmtPoints(item.price_points! * qty)}</div></div>
                <div className="stepper">
                  <button onClick={() => change(item.id, -1)} aria-label="إنقاص"><Minus {...ic} /></button><span className="q">{fmtNum(qty)}</span>
                  <button onClick={() => change(item.id, 1)} aria-label="زيادة"><Plus {...ic} /></button>
                </div>
              </div>
            ))}
          </div>
          <div className="total-bar">
            <div><div className="muted small">الإجمالي</div><div className="v">{fmtPoints(total)}</div></div>
            <button className="btn brand" style={{ minWidth: 150, minHeight: 56 }} onClick={() => { setError(undefined); setStep('scan'); }}><QrCode {...ic} />مسح رمز العميل</button>
          </div>
        </>
      )}
    </div>
  );
}

/** Kitchen counter: scan → food wallet → hand out. Selling for points comes back only if the administration turns it on. */
export function Kitchen({ locked }: { locked: boolean }) {
  const [points, setPoints] = useState(false);
  const [pointsOn, setPointsOn] = useState(false);
  useEffect(() => { const load = () => void getSnapshot().then((x) => setPointsOn(!!x?.settings.pointsSpendingEnabled)); load(); return onSyncChange(load); }, []);
  if (locked) return <Notice kind="error">الجهاز مقفل حتى تتم المزامنة.</Notice>;
  return (
    <div className="stack">
      {pointsOn && (
        <div className="cats">
          <button className={points ? '' : 'on'} onClick={() => setPoints(false)}><UtensilsCrossed {...ic} />صرف الوجبة</button>
          <button className={points ? 'on' : ''} onClick={() => setPoints(true)}><Coins {...ic} />بيع بالنقاط</button>
        </div>
      )}
      <HandoverReminder />
      {points && pointsOn ? <KitchenPoints locked={locked} /> : <FoodCounter />}
    </div>
  );
}

/** A reminder only: serving never waits for the shift to be received. */
function HandoverReminder() {
  const h = useLoad(() => api.get<{ handover: { scanner_name: string; ref: number } | null }>('/v1/scanner/reports/handover'));
  useLive(api.live, ['handover', 'my_reports'], h.reload);
  const x = h.data?.handover;
  if (!x) return null;
  return (
    <Notice kind="warn">
      <span data-testid="handover-reminder">ترك لك {x.scanner_name} الوردية. سجّل ما استلمته.</span>{' '}
      <Link to="/reports" className="btn small"><ArrowLeftRight {...ic} />استلام الوردية</Link>
    </Notice>
  );
}

/** The cashier's own sales, with reprint. */
export function KitchenSales() {
  const list = useLoad(() => api.get<any[]>('/v1/scanner/kitchen/sales'));
  useLive(api.live, ['activity'], list.reload);
  const [open, setOpen] = useState<Receipt | null>(null);
  if (open) return <div className="stack"><button className="btn ghost block" onClick={() => setOpen(null)}><ArrowRight {...ic} />رجوع</button><ReceiptView receipt={open} copy /></div>;
  if (list.loading && !list.data) return <Spinner />;
  if (list.error) return <><ErrorBox error={list.error} /><p className="muted center">المبيعات تحتاج اتصالاً بالإنترنت. عمليات الجهاز في شاشة المزامنة.</p></>;
  return (
    <div className="card">
      <div className="card-head"><h2><ReceiptText {...ic} />مبيعاتي</h2></div>
      {!list.data?.length ? <Empty /> : (
        <ul className="list">{list.data.map((o) => (
          <li key={o.id}>
            <div className="grow"><div className="li-title">{o.driver_name} · {fmtAsset(o.total, o.pay_asset)}{o.extra_units ? ` (زيادة ${fmtNum(o.extra_units)})` : ''}</div>
              <div className="li-sub">إيصال {o.receipt_no} · {o.items}<br />{fmtDateTime(o.occurred_at)}{o.source === 'offline' ? ' · بدون إنترنت' : ''}</div></div>
            <ActionButton className="btn small ghost" onClick={async () => setOpen(await api.get(`/v1/scanner/orders/${o.id}/receipt`))}>إيصال</ActionButton>
          </li>
        ))}</ul>
      )}
    </div>
  );
}
