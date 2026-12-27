import { useState } from 'react';
import { ArrowRight, HandCoins, MinusCircle, Send } from 'lucide-react';
import { askConfirm, ErrorBox, Field, fmtAsset, ic, isCompanion, latinNumber, Notice, ReasonPicker, toMinor, uuidv7 } from '@tf/web-common';
import type { DriverCard } from '../lib/actions';
import { api } from '../lib/session';
import { useReasons } from '../lib/reasons';

/** Asks the admin to add points or cash. The balance changes only after an owner/admin approves. */
export function ManualGrant({ card, onDone }: { card: DriverCard; onDone: (text?: string) => void }) {
  const cashAllowed = !isCompanion(card.member_type);
  const [asset, setAsset] = useState<'POINTS' | 'EGP'>(cashAllowed ? 'EGP' : 'POINTS');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const reasons = useReasons('grant');
  const [key] = useState(uuidv7);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const n = latinNumber(amount);
  const value = !/^\d+(\.\d{1,2})?$/.test(n) ? 0 : asset === 'EGP' ? toMinor(n) : n.includes('.') ? 0 : Number(n);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setError(undefined);
    try {
      const r = await api.post('/v1/scanner/grant-requests', { client_key: key, driver_id: card.driver_id, asset, amount: value, reason });
      onDone(r.status === 'approved'
        ? `تمت إضافة ${fmtAsset(value, asset)} إلى ${card.name} مباشرة (ضمن الحد المسموح بدون موافقة)`
        : `تم إرسال طلب إضافة ${fmtAsset(value, asset)} إلى ${card.name}. ستُضاف بعد موافقة الإدارة`);
    } catch (err) { setError(err); } finally { setBusy(false); }
  };
  return (
    <form className="card stack" onSubmit={submit}>
      <div className="card-head"><h2><HandCoins {...ic} />إضافة رصيد إلى {card.name}</h2></div>
      <Notice kind="warn">يُرسل الطلب للإدارة ويُضاف الرصيد بعد موافقتها، إلا المبلغ الصغير الذي حددته الإدارة فيُضاف مباشرة.</Notice>
      {cashAllowed && (
        <div className="seg" style={{ display: 'flex' }}>
          <button type="button" style={{ flex: 1 }} className={asset === 'EGP' ? 'on' : ''} onClick={() => { setAsset('EGP'); setAmount(''); }}>مال</button>
          <button type="button" style={{ flex: 1 }} className={asset === 'POINTS' ? 'on' : ''} onClick={() => { setAsset('POINTS'); setAmount(''); }}>نقاط</button>
        </div>
      )}
      <Field label={asset === 'EGP' ? 'المبلغ (ج.م)' : 'عدد النقاط'}><input inputMode={asset === 'EGP' ? 'decimal' : 'numeric'} value={amount} onChange={(e) => setAmount(e.target.value)} required /></Field>
      <ReasonPicker choices={reasons} onChange={setReason} hint="يظهر للإدارة وفي سجل التدقيق" />
      <ErrorBox error={error} />
      <button className="btn huge" disabled={busy || value <= 0 || !reason}><Send {...ic} />إرسال{value > 0 ? ` (${fmtAsset(value, asset)})` : ''}</button>
      <button type="button" className="btn ghost block" disabled={busy} onClick={() => onDone()}><ArrowRight {...ic} />رجوع</button>
    </form>
  );
}

/** Takes points or cash off the balance (a correction). Within the cashier's daily limit it is done at once; above it the administration decides. */
export function ManualDeduct({ card, onDone }: { card: DriverCard; onDone: (text?: string, done?: boolean) => void }) {
  const cashAllowed = !isCompanion(card.member_type);
  const [asset, setAsset] = useState<'POINTS' | 'EGP'>(cashAllowed ? 'EGP' : 'POINTS');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const reasons = useReasons('deduct');
  const [key] = useState(uuidv7);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const n = latinNumber(amount);
  const value = !/^\d+(\.\d{1,2})?$/.test(n) ? 0 : asset === 'EGP' ? toMinor(n) : n.includes('.') ? 0 : Number(n);
  const balance = asset === 'EGP' ? card.balance.cash_minor : card.balance.points;
  const left = card.deduct_left ? (asset === 'EGP' ? card.deduct_left.cash_minor : card.deduct_left.points) : 0;
  const atOnce = value > 0 && value <= left;
  const over = value > balance;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const ok = await askConfirm(`خصم ${fmtAsset(value, asset)} من رصيد ${card.name}؟`, {
      danger: true, confirmText: atOnce ? 'خصم الآن' : 'إرسال للإدارة',
      body: <div data-testid="deduct-confirm">رصيده الآن {fmtAsset(balance, asset)}، ويبقى {fmtAsset(balance - value, asset)}.<br />السبب: {reason}<br />
        {atOnce ? 'يُخصم مباشرة ضمن حدك اليومي.' : 'أكبر من المتبقي من حدك اليومي: يُرسل للإدارة ولا يُخصم قبل موافقتها.'}</div>,
    });
    if (!ok) return;
    setBusy(true); setError(undefined);
    try {
      const r = await api.post('/v1/scanner/grant-requests', { client_key: key, direction: 'deduct', driver_id: card.driver_id, asset, amount: value, reason });
      if (r.status === 'approved') onDone(`تم خصم ${fmtAsset(value, asset)} من ${card.name} · رصيده الآن ${fmtAsset(balance - value, asset)}`, true);
      else onDone(`تم إرسال طلب خصم ${fmtAsset(value, asset)} من ${card.name} للإدارة. لا يُخصم قبل موافقتها`);
    } catch (err) { setError(err); } finally { setBusy(false); }
  };
  return (
    <form className="card stack" onSubmit={submit}>
      <div className="card-head"><h2><MinusCircle {...ic} />خصم من رصيد {card.name}</h2></div>
      <p className="muted small" style={{ margin: 0 }}>لتصحيح رصيد أُضيف بالخطأ. يصل للسائق إشعار بالخصم وسببه، ويُسجَّل باسمك.</p>
      {cashAllowed && (
        <div className="seg" style={{ display: 'flex' }}>
          <button type="button" style={{ flex: 1 }} className={asset === 'EGP' ? 'on' : ''} onClick={() => { setAsset('EGP'); setAmount(''); }}>مال</button>
          <button type="button" style={{ flex: 1 }} className={asset === 'POINTS' ? 'on' : ''} onClick={() => { setAsset('POINTS'); setAmount(''); }}>نقاط</button>
        </div>
      )}
      <div className="muted small">رصيده الآن: <b>{fmtAsset(balance, asset)}</b> · باقي لك اليوم بدون موافقة: <b>{fmtAsset(left, asset)}</b></div>
      <Field label={asset === 'EGP' ? 'المبلغ (ج.م)' : 'عدد النقاط'}><input inputMode={asset === 'EGP' ? 'decimal' : 'numeric'} value={amount} onChange={(e) => setAmount(e.target.value)} required /></Field>
      {over && <Notice kind="warn">المبلغ أكبر من رصيده.</Notice>}
      {value > 0 && !over && !atOnce && <Notice kind="info">أكبر من المتبقي من حدك اليومي: سيُرسل للإدارة للموافقة.</Notice>}
      <ReasonPicker choices={reasons} onChange={setReason} label="سبب الخصم (مطلوب)" hint="يظهر للسائق وللإدارة وفي سجل التدقيق" />
      <ErrorBox error={error} />
      <button className="btn huge danger" disabled={busy || value <= 0 || over || !reason}><MinusCircle {...ic} />{atOnce ? 'خصم' : 'إرسال للإدارة'}{value > 0 ? ` (${fmtAsset(value, asset)})` : ''}</button>
      <button type="button" className="btn ghost block" disabled={busy} onClick={() => onDone()}><ArrowRight {...ic} />رجوع</button>
    </form>
  );
}
