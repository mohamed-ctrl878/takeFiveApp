import { useCallback, useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { Car, CheckCircle2, IdCard, MapPin, RefreshCw, ShoppingBag, UtensilsCrossed, X } from 'lucide-react';
import { OFFSET_JUMP_MS, ErrorBox, fmtAsset, fmtMoney, fmtNum, fmtPoints, fmtTime, ic, isCompanion, isWorker, MEMBER_TYPE_AR, playSound, toast, useInterval, useLive, useLoad, useRealtime, useWakeLock } from '@tf/web-common';
import { PrintedCard } from './PrintedCard';
import { CashierPin } from './CashierPin';
import { GroupRank } from './GroupRank';
import { api, currentQr, phoneClock, qrLeft, signText, syncClock, type DeviceKey, type Me, type ShownQr } from '../lib';

interface Order {
  order_id: string; status: string; pay_asset: 'POINTS' | 'EGP'; total: number; expires_at: string; confirm_message: string;
  items: { name_snapshot: string; qty: number; line_total: number }[];
}

export function Home({ me, deviceKey }: { me: Me; deviceKey: DeviceKey }) {
  const wallet = useLoad(() => api.get<Wallet>('/v1/driver/wallet'));
  const food = useLoad(() => api.get<Food>('/v1/driver/food'));
  const canvas = useRef<HTMLCanvasElement>(null);
  const [left, setLeft] = useState(me.qr_window_sec);
  const [qrError, setQrError] = useState<unknown>();
  const [order, setOrder] = useState<Order | null>(null);

  const shown = useRef<ShownQr | null>(null);
  const life = me.qr_window_sec;

  const render = useCallback(async (fresh = false) => {
    try {
      const q = await currentQr(deviceKey, life, fresh);
      shown.current = q; setLeft(qrLeft(q, life));
      if (canvas.current) await QRCode.toCanvas(canvas.current, q.text, { errorCorrectionLevel: 'M', margin: 1, scale: 8, color: { dark: '#141b5e', light: '#ffffff' } });
      setQrError(undefined);
    } catch (e) { setQrError(e); }
  }, [deviceKey, life]);
  const scanned = useCallback(() => { toast('تم مسح رمزك. هذا رمز جديد للمرة القادمة'); void render(true); }, [render]);

  // The same code stays until it is scanned or its time is over.
  useEffect(() => { void render(); }, [render]);
  useInterval(() => {
    if (!shown.current) return;
    const s = qrLeft(shown.current, life);
    setLeft(s);
    if (s === 0) void render(true);
  }, 1000);

  // The phone clock is measured again when the app comes back, the connection returns, and every 10 minutes.
  // If it moved, the shown code may carry a wrong time: show a new one.
  const [clockKnown, setClockKnown] = useState(phoneClock.known());
  useEffect(() => {
    const resync = async () => {
      if (document.hidden) return;
      const moved = await syncClock();
      setClockKnown(phoneClock.known());
      if (Math.abs(moved) > OFFSET_JUMP_MS) void render(true);
    };
    const onVisible = () => { if (!document.hidden) void resync(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', resync);
    const t = setInterval(resync, 10 * 60_000);
    return () => { document.removeEventListener('visibilitychange', onVisible); window.removeEventListener('online', resync); clearInterval(t); };
  }, [render]);

  // Keep the screen on while the QR is shown (where supported).
  useWakeLock();

  const checkPending = useCallback(async () => {
    try {
      const list = await api.get<Order[]>('/v1/driver/orders/pending');
      setOrder((cur) => cur ?? list[0] ?? null);
    } catch { /* ignore */ }
  }, []);
  useEffect(() => { void checkPending(); }, [checkPending]);
  useInterval(checkPending, 15_000); // backup: the request normally arrives over the socket
  /** Backup when the realtime message was missed (phone asleep, weak signal). */
  useInterval(async () => {
    const n = shown.current?.nonce;
    if (!n || document.hidden) return;
    try { if ((await api.get<{ used: boolean }>(`/v1/driver/qr/${n}`)).used && shown.current?.nonce === n) scanned(); } catch { /* offline */ }
  }, 5000);

  useLive(api.live, ['wallet', 'view'], wallet.reload);
  useLive(api.live, ['food', 'config', 'view'], food.reload);
  useRealtime(api.live, {
    // The event carries one branch's balance: read the whole wallet again (total and each branch).
    'wallet.updated': (d) => { void wallet.reload(); if (d.reason === 'reward') flash('تمت إضافة مكافأة 🎉'); },
    'qr.used': (d: { n: string }) => { if (d.n === shown.current?.nonce) scanned(); },
    // The cashier's scan was refused for the code's time (the phone clock is off): use the server's clock and a new code.
    'qr.refused': (d: { n: string; server_time: string }) => {
      if (d.n !== shown.current?.nonce) return;
      phoneClock.setFromServer(d.server_time);
      setClockKnown(true);
      toast('ساعة هاتفك مختلفة عن الاستراحة، فصنعنا رمزاً جديداً بالوقت الصحيح. اطلب من الكاشير مسحه مرة أخرى');
      void render(true);
    },
    'order.confirmation_requested': (o: Order) => { setOrder(o); playSound('urgent'); },
    'order.cancelled': (o: Order) => setOrder((cur) => (cur?.order_id === o.order_id ? null : cur)),
  });

  const companion = isCompanion(me.member_type);
  const worker = isWorker(me.member_type);
  const flash = (t: string) => { toast(t); void wallet.reload(); };
  // The administration decides which parts the app shows; hidden ones are still given as before.
  const v = me.view;
  const showPoints = !worker && v.points;
  const showCash = !worker && !companion && v.cash;

  return (
    <div className="stack">
      {(showPoints || showCash) && <div className="hero" data-testid="balances">
        <div className={showPoints && showCash ? 'hero-grid' : undefined} style={showPoints && showCash ? undefined : { position: 'relative', zIndex: 1 }}>
          {showPoints && <div><div className="k">النقاط</div><div className="v">{wallet.data?.points != null ? fmtPoints(wallet.data.points) : '—'}</div></div>}
          {showCash && <div><div className="k">الرصيد النقدي</div><div className="v">{wallet.data?.cash_minor != null ? fmtMoney(wallet.data.cash_minor) : '—'}</div></div>}
        </div>
      </div>}
      {(showPoints || showCash) && wallet.data && <BranchBalances w={wallet.data} points={showPoints} cash={showCash} />}
      {v.food && food.data && !food.data.hidden && <FoodCard food={food.data} worker={worker} />}
      <div className="qr-box">
        <div className="qr-frame"><canvas ref={canvas} aria-label="رمز QR الخاص بك" /></div>
        <div className="qr-timer" aria-hidden><div style={{ width: `${(left / life) * 100}%` }} /></div>
        <div className="row between" style={{ width: '100%', marginTop: '.5rem' }}>
          <span className="muted small">صالح لمسح واحد، لمدة {Math.ceil(left / 60)} دقيقة</span>
          <button className="btn small ghost" onClick={() => void render(true)}><RefreshCw {...ic} />رمز جديد</button>
        </div>
        <p className="muted small center" style={{ margin: '.4rem 0 0' }}>لا ترسل صورة الرمز لأحد: من يحملها يستطيع استخدام {worker ? 'حصتك' : 'نقاطك'}.</p>
        {!clockKnown && <p className="small center" role="status" style={{ margin: '.4rem 0 0', color: 'var(--warn, #b45309)' }}>لم نضبط الوقت مع الاستراحة بعد. اتصل بالإنترنت مرة واحدة حتى يقبل الكاشير رمزك.</p>}
        <ErrorBox error={qrError} />
      </div>
      {!companion && (v.rank || v.rankList) && <GroupRank />}
      <div className="card tight row">
        <span className="li-ic" style={{ width: 38, height: 38, borderRadius: 11, display: 'grid', placeItems: 'center', background: 'var(--navy-soft)', color: 'var(--navy)' }}>{companion ? <IdCard {...ic} /> : <Car {...ic} />}</span>
        <div className="grow"><b>{me.name}</b><div className="muted small">{companion ? MEMBER_TYPE_AR[me.member_type!] : <span className="ltr">{me.plate}</span>}</div></div>
      </div>
      <PrintedCard deviceKey={deviceKey} />
      <CashierPin />
      {order && <ConfirmOrder order={order} deviceKey={deviceKey} onClose={(paid) => { setOrder(null); if (paid) flash('تم الدفع بنجاح'); }} />}
    </div>
  );
}

interface Wallet {
  points: number | null; cash_minor: number | null;
  /** What can be used in each branch: what a branch gave is used there; a bonus in the branches it names. */
  branches?: { id: string; name: string; points: number | null; cash_minor: number | null }[];
}

/** With several branches: where the balance can be used. Shown only when some of it is limited to a branch. */
function BranchBalances({ w, points, cash }: { w: Wallet; points: boolean; cash: boolean }) {
  const list = (w.branches ?? []).filter((b) => (points && (b.points ?? 0) > 0) || (cash && (b.cash_minor ?? 0) > 0));
  const same = list.length === (w.branches?.length ?? 0) && list.every((b) => (!points || b.points === w.points) && (!cash || b.cash_minor === w.cash_minor));
  if ((w.branches?.length ?? 0) < 2 || !list.length || same) return null;
  return (
    <div className="card stack" style={{ gap: 6 }} data-testid="branch-balances">
      <b className="row" style={{ gap: 6 }}><MapPin {...ic} color="var(--red)" />رصيدك في كل فرع</b>
      <ul className="list">{list.map((b) => (
        <li key={b.id}><span className="grow">{b.name}</span>
          <span className="amount">{[points && b.points ? fmtPoints(b.points) : null, cash && b.cash_minor ? fmtMoney(b.cash_minor) : null].filter(Boolean).join(' · ')}</span></li>
      ))}</ul>
      <div className="muted small">ما كسبته في فرع تستخدمه في نفس الفرع. مكافآت الإدارة تُستخدم في الفروع المحددة لها، أو في كل الفروع.</div>
    </div>
  );
}

interface Food {
  /** With several branches: what can be received in each. */
  by_branch?: { id: string; name: string; kinds: { id: string; name_ar: string; available: number }[] }[];
  points_spending: boolean;
  /** The administration hides the food from the app. */
  hidden?: boolean;
  wallet: { valid_until: string | null; kinds: { id: string; name_ar: string; available: number }[] };
}

/** «وجبتك»: what the last visit gives at the kitchen, until it ends. A place worker: today's allowance. */
function FoodCard({ food, worker }: { food: Food; worker: boolean }) {
  const kinds = food.wallet.kinds.filter((k) => k.available > 0);
  return (
    <div className="card stack" style={{ gap: 8 }}>
      <div className="row between">
        <b className="row" style={{ gap: 6 }}><UtensilsCrossed {...ic} color="var(--red)" />{worker ? 'حصتك اليوم' : 'وجبتك'}</b>
        {food.wallet.valid_until && kinds.length > 0 && <span className="muted small">صالحة حتى {fmtTime(food.wallet.valid_until)}</span>}
        {!food.wallet.valid_until && kinds.length > 0 && <span className="muted small">بدون تاريخ انتهاء</span>}
      </div>
      {food.by_branch?.length ? food.by_branch.map((b) => (
        <div key={b.id} className="stack" style={{ gap: 4 }}>
          <span className="muted small">تستلمها في {b.name}</span>
          <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
            {b.kinds.map((k) => <span key={k.id} className="badge s-active" style={{ fontSize: '.95rem' }}>{k.name_ar} × {fmtNum(k.available)}</span>)}
          </div>
        </div>
      )) : kinds.length ? (
        <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
          {kinds.map((k) => <span key={k.id} className="badge s-active" style={{ fontSize: '.95rem' }}>{k.name_ar} × {fmtNum(k.available)}</span>)}
        </div>
      ) : <div className="muted small">{worker
        ? 'لا يوجد متبقٍ من حصتك اليوم. تتجدد الحصة كل يوم، وتستلمها من كاشير الطعام أو المشروبات بمسح رمزك.'
        : 'تُضاف وجبتك عند تسجيل وصولك للاستراحة، وتستلمها من المطبخ بمسح رمزك.'}</div>}
      {!food.points_spending && !worker && <div className="muted small">النقاط تُجمع في حسابك ولا تُستخدم في الشراء حالياً.</div>}
    </div>
  );
}

/** Doc 04 §5 / T7: the driver sees the exact total and confirms with a signature by the phone key. */
function ConfirmOrder({ order, deviceKey, onClose }: { order: Order; deviceKey: DeviceKey; onClose: (paid: boolean) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [secs, setSecs] = useState(Math.max(0, Math.round((Date.parse(order.expires_at) - Date.now()) / 1000)));
  useInterval(() => setSecs((s) => Math.max(0, s - 1)), 1000);

  const act = async (confirm: boolean) => {
    setBusy(true); setError(undefined);
    try {
      if (confirm) {
        const signature = await signText(deviceKey, order.confirm_message);
        await api.post(`/v1/driver/orders/${order.order_id}/confirm`, { kid: deviceKey.kid, signature });
      } else {
        await api.post(`/v1/driver/orders/${order.order_id}/decline`);
      }
      onClose(confirm);
    } catch (e) { setError(e); setBusy(false); }
  };

  return (
    <div className="modal-back" role="dialog" aria-modal="true">
      <div className="modal stack">
        <h2><ShoppingBag {...ic} color="var(--red)" />طلب دفع من الاستراحة</h2>
        <ul className="list">
          {order.items.map((i, n) => (
            <li key={n}><span className="grow">{i.name_snapshot} <span className="muted">× {i.qty}</span></span><span className="amount">{fmtAsset(i.line_total, order.pay_asset)}</span></li>
          ))}
        </ul>
        <div className="hero center"><div className="k" style={{ position: 'relative', zIndex: 1 }}>الإجمالي{order.pay_asset === 'POINTS' ? ' (يُخصم من النقاط)' : ' (يُخصم من الرصيد النقدي)'}</div>
          <div className="v" style={{ position: 'relative', zIndex: 1 }}>{fmtAsset(order.total, order.pay_asset)}</div></div>
        <p className="muted small center">راجع الأصناف والمبلغ قبل التأكيد · ينتهي الطلب خلال <b className="nums">{secs}</b> ثانية</p>
        <ErrorBox error={error} />
        <button className="btn brand huge" disabled={busy || secs === 0} onClick={() => act(true)}><CheckCircle2 {...ic} />تأكيد الدفع</button>
        <button className="btn ghost block" disabled={busy} onClick={() => act(false)}><X {...ic} />رفض الطلب</button>
      </div>
    </div>
  );
}
