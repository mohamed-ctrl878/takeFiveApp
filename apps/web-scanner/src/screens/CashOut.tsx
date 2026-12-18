import { useState } from 'react';
import { ArrowRight, Banknote, Building2, Car, CheckCircle2, Smartphone, Zap } from 'lucide-react';
import { ActionButton, ErrorBox, Field, fmtMoney, ic, isCompanion, latinNumber, Notice, toMinor, uuidv7, WITHDRAWAL_METHODS } from '@tf/web-common';
import type { DriverCard } from '../lib/actions';
import { api } from '../lib/session';

const METHODS = [['cash', Banknote], ['instapay', Zap], ['wallet', Smartphone], ['bank', Building2]] as const;

/** After the scan: who it is and what they have → amount → method → confirm. The money leaves the balance at once. Online only. */
export function CashOut({ card, onDone }: { card: DriverCard; onDone: (text?: string) => void }) {
  const [amount, setAmount] = useState('');
  const methods = METHODS.filter(([k]) => !card.withdrawal_methods || card.withdrawal_methods.includes(k));
  const [method, setMethod] = useState<string>(methods[0]?.[0] ?? 'cash');
  const [bankRef, setBankRef] = useState('');
  const [key] = useState(uuidv7); // one scan = one withdrawal, also when the answer is lost and the cashier tries again
  const [error, setError] = useState<unknown>();
  const balance = card.balance.cash_minor;
  const n = latinNumber(amount);
  const value = /^\d+(\.\d{1,2})?$/.test(n) ? toMinor(n) : 0;
  const min = card.min_withdrawal_minor ?? 0;
  const cash = method === 'cash';
  const blocked = card.offline ? 'السحب يحتاج اتصالاً بالإنترنت. اتصل ثم امسح رمزاً جديداً.'
    : isCompanion(card.member_type) ? 'هذا الحساب له نقاط طعام فقط، ولا يملك رصيداً نقدياً.'
    : !methods.length ? 'كل طرق صرف المال للسائق متوقفة حالياً من الإدارة.'
    : balance < Math.max(1, min) ? `الرصيد أقل من الحد الأدنى للسحب (${fmtMoney(min)}).` : null;

  const confirm = async () => {
    setError(undefined);
    try {
      const w = await api.post('/v1/scanner/cash-outs', {
        client_event_id: key, qr: card.qr, amount_minor: value, method, ...(!cash && bankRef.trim() ? { bank_reference: bankRef.trim() } : {}),
      });
      onDone(`تم سحب ${fmtMoney(w.amount_minor)} من رصيد ${w.driver_name} (${WITHDRAWAL_METHODS[w.method]}) · مرجع ${w.reference}`);
    } catch (e) { setError(e); }
  };

  return (
    <div className="stack">
      <div className="hero">
        <div style={{ position: 'relative', zIndex: 1 }}>
          <div className="k">الرصيد المتاح للسحب</div>
          <div className="v">{fmtMoney(balance)}</div>
        </div>
      </div>
      <div className="card">
        <div className="card-head"><h2><Car {...ic} />{card.name}</h2></div>
        <dl className="kv">
          {card.plate && <><dt>اللوحة</dt><dd className="ltr">{card.plate}</dd></>}
          {card.phone && <><dt>الهاتف</dt><dd className="ltr">{card.phone}</dd></>}
        </dl>
      </div>
      {blocked ? <Notice kind="warn">{blocked}</Notice> : (
        <div className="card stack">
          <Field label="المبلغ المسحوب (ج.م)" hint={min ? `الحد الأدنى ${fmtMoney(min)}` : undefined}>
            <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} style={{ fontSize: '1.5rem', fontWeight: 800 }} />
          </Field>
          {value > balance && <Notice kind="error">المبلغ أكبر من الرصيد المتاح.</Notice>}
          <div className="field">
            <span className="field-label">طريقة السحب</span>
            <div className="choice-grid">
              {methods.map(([k, I]) => <button key={k} type="button" className={`btn ${method === k ? '' : 'ghost'}`} onClick={() => setMethod(k)}><I {...ic} />{WITHDRAWAL_METHODS[k]}</button>)}
            </div>
          </div>
          {!cash && <Field label="رقم عملية التحويل (اختياري)"><input className="ltr" maxLength={100} value={bankRef} onChange={(e) => setBankRef(e.target.value)} /></Field>}
          <ErrorBox error={error} />
          <ActionButton className="btn huge brand" disabled={value < Math.max(1, min) || value > balance}
            confirm={`سحب ${fmtMoney(value)} من رصيد ${card.name}؟`}
            confirmBody={`${cash ? 'سلّم المبلغ للسائق نقداً' : `حوّل المبلغ للسائق (${WITHDRAWAL_METHODS[method]})`}. يُخصم من رصيده فوراً ويُسجَّل باسمك، ولا يمكن التراجع.`}
            onClick={confirm}><CheckCircle2 {...ic} />تأكيد السحب{value > 0 ? ` (${fmtMoney(value)})` : ''}</ActionButton>
        </div>
      )}
      <button className="btn ghost block" onClick={() => onDone()}><ArrowRight {...ic} />رجوع بدون سحب</button>
    </div>
  );
}
