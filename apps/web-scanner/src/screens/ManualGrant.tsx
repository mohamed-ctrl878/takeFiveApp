import { useState } from 'react';
import { ArrowRight, HandCoins, Send } from 'lucide-react';
import { ErrorBox, Field, fmtAsset, ic, isCompanion, latinNumber, Notice, ReasonPicker, toMinor, uuidv7 } from '@tf/web-common';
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
