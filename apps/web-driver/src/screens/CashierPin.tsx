import { useState } from 'react';
import { KeyRound, X } from 'lucide-react';
import { ErrorBox, Field, fmtTime, ic, toast, useLive, useLoad } from '@tf/web-common';
import { api } from '../lib';

interface PinState { has_pin: boolean; pin_set_at: string | null; locked_until: string | null }

const digits = (v: string) => v.replace(/\D/g, '').slice(0, 4);
function PinInput({ label, value, onChange, id }: { label: string; value: string; onChange: (v: string) => void; id: string }) {
  return (
    <Field label={label}>
      <input id={id} className="ltr" type="password" inputMode="numeric" autoComplete="off" maxLength={4} value={value}
        onChange={(e) => onChange(digits(e.target.value))} style={{ fontSize: '1.4rem', letterSpacing: '.5rem', textAlign: 'center' }} />
    </Field>
  );
}

/** The PIN typed at the cashier when the phone and the card are not with the driver (migration 015). */
export function CashierPin() {
  const s = useLoad(() => api.get<PinState>('/v1/driver/pin'));
  useLive(api.live, ['account', 'notifications'], s.reload);
  const [open, setOpen] = useState(false);
  if (s.error) return <ErrorBox error={s.error} />;
  if (!s.data) return null;
  const p = s.data;
  return (
    <div className="card tight" data-testid="cashier-pin">
      <div className="row between">
        <div><b><KeyRound {...ic} /> الرقم السري للكاشير</b>
          <div className="muted small">{p.has_pin
            ? (p.locked_until ? `مقفول حتى ${fmtTime(p.locked_until)} بعد محاولات خاطئة` : 'إذا جئت بدون هاتفك وبدون الكارت، اكتبه بنفسك عند الكاشير.')
            : 'ضع رقماً من 4 أرقام لتُخدم بدون هاتف أو كارت.'}</div></div>
        <button className="btn small" onClick={() => setOpen(true)}>{p.has_pin ? 'تغيير' : 'وضع رقم'}</button>
      </div>
      {open && <SetPin hasPin={p.has_pin} onClose={() => setOpen(false)} onDone={() => { setOpen(false); void s.reload(); }} />}
    </div>
  );
}

function SetPin({ hasPin, onClose, onDone }: { hasPin: boolean; onClose: () => void; onDone: () => void }) {
  const [old, setOld] = useState('');
  const [pin, setPin] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const mismatch = again.length === 4 && pin !== again;
  const save = async () => {
    setBusy(true); setError(undefined);
    try {
      await api.put('/v1/driver/pin', { pin, ...(hasPin ? { old_pin: old } : {}) });
      toast('تم حفظ الرقم السري'); onDone();
    } catch (e) { setError(e); } finally { setBusy(false); }
  };
  return (
    <div className="modal-back" role="dialog" aria-modal="true" aria-label="الرقم السري للكاشير">
      <form className="modal stack" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <h2><KeyRound {...ic} color="var(--navy)" />{hasPin ? 'تغيير الرقم السري' : 'وضع رقم سري'}</h2>
        <p className="muted small" style={{ margin: 0 }}>لا تخبر به أحداً، ولا الكاشير. تجنب الأرقام السهلة مثل 1234 أو 1111. إذا نسيته فاطلب من الإدارة مسحه.</p>
        {hasPin && <PinInput id="pin-old" label="الرقم الحالي" value={old} onChange={setOld} />}
        <PinInput id="pin-new" label="الرقم الجديد" value={pin} onChange={setPin} />
        <PinInput id="pin-again" label="أعد كتابة الرقم الجديد" value={again} onChange={setAgain} />
        {mismatch && <p className="muted small" role="alert" style={{ margin: 0 }}>الرقمان غير متطابقين.</p>}
        <ErrorBox error={error} />
        <button className="btn block brand" disabled={busy || pin.length !== 4 || pin !== again || (hasPin && old.length !== 4)}>حفظ</button>
        <button type="button" className="btn ghost block" onClick={onClose}><X {...ic} />إغلاق</button>
      </form>
    </div>
  );
}
