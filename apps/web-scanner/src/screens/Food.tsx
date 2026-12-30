import { useRef, useState } from 'react';
import { ArrowRight, Clock, Hourglass, Minus, Phone, Plus, Send, UtensilsCrossed } from 'lucide-react';
import {
  ActionButton, Camera, Empty, ErrorBox, fmtDateTime, fmtNum, fmtTime, ic, isWorker, MEMBER_TYPE_AR, type MemberType, Notice, playSound, ReasonPicker, useLive, useLoad, useOnline,
} from '@tf/web-common';
import { foodAskExtra, foodRedeem, foodScan, newSaleId, type ExtraRequest, type FoodKind, type FoodScan, type Receipt } from '../lib/kitchen';
import { api } from '../lib/session';
import { useReasons } from '../lib/reasons';
import { ReceiptView } from './Receipt';
import { NoPhone } from './NoPhone';

interface KindPlan { kind: FoodKind; chosen: number; fromBalance: number; extra: number; extraLeft: number }

/** How the cart splits per kind: the balance covers first, the rest is extra (limited by the administration). */
function planOf(scan: FoodScan, cart: Record<string, number>): KindPlan[] {
  return scan.wallet.kinds.map((kind) => {
    const chosen = kind.items.reduce((s, i) => s + (cart[i.id] ?? 0), 0);
    const fromBalance = Math.min(chosen, kind.available);
    return { kind, chosen, fromBalance, extra: chosen - fromBalance, extraLeft: Math.max(0, kind.extra_max - kind.extra_used) };
  });
}

/** Kitchen: scan the person's code or card → their food wallet → hand out, with extras inside the administration's limits. */
export function FoodCounter() {
  const online = useOnline();
  const [scan, setScan] = useState<(FoodScan & { qr: string }) | null>(null);
  const [cart, setCart] = useState<Record<string, number>>({});
  const [saleId, setSaleId] = useState(newSaleId);
  const [reason, setReason] = useState('');
  const reasons = useReasons('food_extra');
  const [busy, setBusy] = useState(false);
  const working = useRef(false); // the camera can report twice before React re-renders
  const [manual, setManual] = useState('');
  const [error, setError] = useState<unknown>();
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [asked, setAsked] = useState<ExtraRequest | null>(null);
  const [noPhone, setNoPhone] = useState(false);

  const reset = () => { setScan(null); setCart({}); setSaleId(newSaleId()); setReason(''); setReceipt(null); setAsked(null); setError(undefined); };
  const change = (id: string, d: number) => { setCart((c) => ({ ...c, [id]: Math.min(20, Math.max(0, (c[id] ?? 0) + d)) })); setSaleId(newSaleId()); };

  const onCode = async (qr: string) => {
    if (working.current || !qr) return;
    working.current = true; setBusy(true); setError(undefined);
    try {
      const s = await foodScan(qr);
      setScan({ ...s, qr });
      // Start with what the visit gives: one of the first item of each kind with a balance.
      setCart(Object.fromEntries(s.wallet.kinds.filter((k) => k.available > 0 && k.items[0]).map((k) => [k.items[0]!.id, Math.min(k.available, 1)])));
    } catch (e) { setError(e); } finally { working.current = false; setBusy(false); }
  };

  if (receipt) return (
    <div className="stack">
      <Notice kind="ok">تم صرف {receipt.items.map((i) => `${i.name_snapshot} × ${fmtNum(i.qty)}`).join('، ')} لـ {receipt.driver_name}</Notice>
      <button className="btn huge brand" onClick={reset}><UtensilsCrossed {...ic} />العميل التالي</button>
      <ReceiptView receipt={receipt} auto />
    </div>
  );

  if (asked) return (
    <div className="stack">
      <Notice kind="info"><Hourglass {...ic} /> أُرسل الطلب إلى الإدارة. ستسمع تنبيهاً عند الرد، ويظهر في «طلبات الزيادة» بالأسفل.</Notice>
      <button className="btn huge brand" onClick={reset}><UtensilsCrossed {...ic} />العميل التالي</button>
      <ExtraRequests />
    </div>
  );

  if (!scan && noPhone) return <NoPhone onCancel={() => setNoPhone(false)} onToken={(t) => { setNoPhone(false); void onCode(t); }} />;

  if (!scan) return (
    <div className="stack">
      {!online && <Notice kind="warn">صرف الوجبات يحتاج اتصالاً بالإنترنت لمعرفة رصيد العميل.</Notice>}
      <ErrorBox error={error} />
      <Camera onCode={(t) => void onCode(t)} paused={busy || !online} hint="امسح رمز العميل أو كارته لعرض وجبته" />
      <details>
        <summary className="muted">إدخال الرمز يدوياً أو بقارئ خارجي</summary>
        <form className="row" onSubmit={(e) => { e.preventDefault(); void onCode(manual.trim()); setManual(''); }}>
          <input className="grow ltr" value={manual} onChange={(e) => setManual(e.target.value)} placeholder="الصق نص الرمز" /><button className="btn" disabled={busy}>عرض</button>
        </form>
      </details>
      <button className="btn secondary block" disabled={busy || !online} onClick={() => { setError(undefined); setNoPhone(true); }}><Phone {...ic} />عميل بدون هاتف أو كارت</button>
      <ExtraRequests />
    </div>
  );

  const plan = planOf(scan, cart);
  const lines = Object.entries(cart).filter(([, q]) => q > 0).map(([item_id, qty]) => ({ item_id, qty }));
  const extra = plan.reduce((s, p) => s + p.extra, 0);
  const visitValid = !!scan.wallet.valid_until;
  // Food from a bonus has no end date: it is given as usual even without a current visit.
  const kept = !visitValid && scan.wallet.kinds.some((k) => k.available > 0);
  const overKind = plan.filter((p) => p.extra > p.extraLeft);
  const overCashier = extra > scan.cashier_extra_left;
  // A place worker gets the day's allowance; anything above it goes to the administration.
  const worker = isWorker(scan.person.member_type as MemberType);
  const needsAdmin = extra > 0 && (worker || !visitValid || overKind.length > 0 || overCashier);
  const noKinds = !scan.wallet.kinds.length;

  return (
    <div className="stack">
      <div className="card row">
        <div className="grow">
          <b style={{ fontSize: '1.15rem' }}>{scan.person.name}</b>
          <div className="muted small">{MEMBER_TYPE_AR[scan.person.member_type as keyof typeof MEMBER_TYPE_AR] ?? ''}{scan.person.plate ? ` · ${scan.person.plate}` : ''}{scan.card_serial ? ` · كارت ${scan.card_serial}` : ''}</div>
        </div>
        {visitValid
          ? <span className="badge s-active">{worker ? 'حصة اليوم حتى' : 'صالحة حتى'} {fmtTime(scan.wallet.valid_until!)}</span>
          : kept ? <span className="badge s-active">رصيد بدون تاريخ انتهاء</span>
          : <span className="badge s-suspended">{worker ? 'لا توجد حصة اليوم' : 'لا توجد وجبة سارية'}</span>}
      </div>
      {scan.manual && <Notice kind="info">خدمة بدون هاتف: بحث برقم الهاتف.</Notice>}
      {!visitValid && kept && <Notice kind="info">رصيده يُصرف عادي. أي زيادة فوقه تحتاج موافقة الإدارة.</Notice>}
      {!visitValid && !kept && <Notice kind="warn">{worker
        ? 'لم تحدد الإدارة حصة يومية للعامل في المكان بعد. أي صرف له يحتاج موافقة الإدارة.'
        : 'لم يُسجَّل له وصول تُصرف به وجبة الآن (أو انتهى وقتها). أي صرف له يحتاج موافقة الإدارة.'}</Notice>}
      <ErrorBox error={error} />

      {noKinds ? <Empty icon={<UtensilsCrossed {...ic} />}>لم تُحدَّد بنود الطعام بعد. تضيفها الإدارة من «الأصناف والأسعار».</Empty> : plan.map((p) => (
        <div key={p.kind.id} className="card stack" style={{ gap: 8 }}>
          <div className="card-head" style={{ margin: 0 }}>
            <h2>{p.kind.name_ar}</h2>
            <span className={`badge ${p.kind.available ? 's-active' : ''}`}>متاح {fmtNum(Math.max(0, p.kind.available - p.fromBalance))} من {fmtNum(p.kind.available)}</span>
          </div>
          {p.kind.items.length === 0 && <p className="muted small" style={{ margin: 0 }}>لا يوجد صنف مربوط بهذا البند.</p>}
          {p.kind.items.map((i) => (
            <div key={i.id} className="item-row">
              <div className="grow" style={{ fontWeight: 700 }}>{i.name_ar}</div>
              <div className="stepper">
                <button onClick={() => change(i.id, -1)} aria-label={`إنقاص ${i.name_ar}`}><Minus {...ic} /></button>
                <span className="q">{fmtNum(cart[i.id] ?? 0)}</span>
                <button onClick={() => change(i.id, 1)} aria-label={`زيادة ${i.name_ar}`}><Plus {...ic} /></button>
              </div>
            </div>
          ))}
          {p.extra > 0 && (
            <div className="small" style={{ color: p.extra > p.extraLeft ? 'var(--danger)' : 'var(--warn)', fontWeight: 700 }}>
              {worker ? `زيادة ${fmtNum(p.extra)} فوق حصة اليوم · تحتاج موافقة الإدارة` : `زيادة ${fmtNum(p.extra)} فوق الوجبة · المسموح بدون موافقة: ${fmtNum(p.extraLeft)}`}
            </div>
          )}
        </div>
      ))}

      {extra > 0 && (
        <div className="card stack" style={{ gap: 8 }}>
          <ReasonPicker key={saleId} choices={reasons} onChange={setReason} label="سبب الزيادة (مطلوب)" />
          {!worker && <div className="muted small">باقي لك اليوم: {fmtNum(scan.cashier_extra_left)} صنف زيادة بدون موافقة.</div>}
          {needsAdmin && <Notice kind="warn">
            {worker ? 'الزيادة على حصة العامل اليومية.' : !visitValid ? 'لا توجد وجبة سارية لهذا العميل.' : overCashier ? 'تجاوزت حدك اليومي للزيادة.' : `الزيادة أكبر من المسموح في: ${overKind.map((p) => p.kind.name_ar).join('، ')}.`} أرسل الطلب للإدارة.
          </Notice>}
        </div>
      )}

      <div className="total-bar">
        <div><div className="muted small">المطلوب صرفه</div><div className="v">{fmtNum(lines.reduce((s, l) => s + l.qty, 0))} صنف{extra ? ` (زيادة ${fmtNum(extra)})` : ''}</div></div>
        {needsAdmin ? (
          <ActionButton className="btn brand" disabled={!reason.trim() || !lines.length} onClick={async () => {
            setError(undefined);
            setAsked(await foodAskExtra(saleId, scan.qr, lines, reason.trim()));
          }}><Send {...ic} />اطلب موافقة الإدارة</ActionButton>
        ) : (
          <ActionButton className="btn brand" disabled={!lines.length || (extra > 0 && !reason.trim())} onClick={async () => {
            setError(undefined);
            try {
              setReceipt(await foodRedeem(saleId, scan.qr, lines, extra > 0, extra > 0 ? reason.trim() : undefined));
              playSound('success');
            } catch (e: any) {
              setError(e);
              // The balance or limits changed meanwhile: show the person's wallet as it is now.
              if (['FOOD_INSUFFICIENT', 'FOOD_EXTRA_LIMIT', 'FOOD_NO_VISIT', 'WORKER_DAILY_DONE', 'ITEM_UNAVAILABLE'].includes(e?.code)) {
                const s = await foodScan(scan.qr).catch(() => null);
                if (s) setScan({ ...s, qr: scan.qr });
              }
            }
          }}><UtensilsCrossed {...ic} />صرف</ActionButton>
        )}
      </div>
      <button className="btn ghost block" onClick={reset}><ArrowRight {...ic} />إلغاء ومسح عميل آخر</button>
    </div>
  );
}

const STATUS: Record<ExtraRequest['status'], [string, string]> = {
  pending: ['بانتظار الإدارة', 'pending'], approved: ['تمت الموافقة', 'active'], rejected: ['مرفوض', 'rejected'], expired: ['انتهى وقته', 'suspended'],
};

/** The cashier's extra requests of today, updated at once when the administration decides. */
export function ExtraRequests() {
  const list = useLoad(() => api.get<ExtraRequest[]>('/v1/scanner/kitchen/extra-requests'));
  useLive(api.live, ['food_requests'], list.reload);
  if (!list.data?.length) return null;
  return (
    <div className="card">
      <div className="card-head"><h2><Clock {...ic} />طلبات الزيادة اليوم</h2></div>
      <ul className="list">{list.data.map((r) => (
        <li key={r.id}>
          <div className="grow">
            <div className="li-title">{r.driver_name} · {r.lines_text}</div>
            <div className="li-sub">{r.reason} · {fmtDateTime(r.created_at)}{r.status === 'approved' && r.receipt_no ? ` · إيصال ${r.receipt_no}` : ''}{r.reject_reason ? ` · السبب: ${r.reject_reason}` : ''}</div>
          </div>
          <span className={`badge s-${STATUS[r.status][1]}`}>{STATUS[r.status][0]}</span>
        </li>
      ))}</ul>
    </div>
  );
}

