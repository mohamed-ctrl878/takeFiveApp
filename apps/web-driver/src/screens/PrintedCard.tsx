import { useRef, useState } from 'react';
import { Ban, CreditCard, X } from 'lucide-react';
import { cardLinkMessage, isCardCode } from '@tf/qr-protocol';
import { ActionButton, askConfirm, Camera, ErrorBox, ic, toast, useLive, useLoad } from '@tf/web-common';
import { api, signText, type DeviceKey } from '../lib';

const serialText = (n: number) => String(n).padStart(5, '0');

/** A permanent printed QR: link it by scanning, cancel it when lost or damaged. */
export function PrintedCard({ deviceKey }: { deviceKey: DeviceKey }) {
  const card = useLoad(() => api.get<{ id: string; serial: number } | null>('/v1/driver/card'));
  useLive(api.live, ['card'], card.reload);
  const [open, setOpen] = useState(false);
  if (card.error) return <ErrorBox error={card.error} />;
  if (card.data === undefined) return null;
  const k = card.data;
  return (
    <div className="card tight">
      <div className="row between">
        <div><b><CreditCard {...ic} /> الكارت المطبوع</b>
          <div className="muted small">{k ? <>كارت رقم <b className="ltr">{serialText(k.serial)}</b> مربوط بحسابك</> : 'استخدمه بدل الهاتف. خذ كارتاً من الإدارة واربطه هنا.'}</div></div>
        {k ? <ActionButton className="btn small danger" done="تم إلغاء الكارت" confirm="إلغاء الكارت نهائياً؟"
          confirmBody="استخدمه إذا ضاع الكارت أو سُرق أو تلف. يتوقف فوراً ولا يعمل مرة أخرى، ورصيدك يبقى كما هو. يمكنك بعدها ربط كارت جديد."
          onClick={async () => { await api.post(`/v1/driver/card/${k.id}/cancel`); await card.reload(); }}><Ban {...ic} />إلغاء</ActionButton>
          : <button className="btn small" onClick={() => setOpen(true)}>ربط كارت</button>}
      </div>
      {k && <p className="muted small" style={{ margin: '.5rem 0 0' }}>من يحمله يستطيع استخدام رصيدك. إذا ضاع فألغه فوراً.</p>}
      {open && <LinkCard deviceKey={deviceKey} onClose={() => setOpen(false)} onDone={() => { setOpen(false); void card.reload(); }} />}
    </div>
  );
}

function LinkCard({ deviceKey, onClose, onDone }: { deviceKey: DeviceKey; onClose: () => void; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const working = useRef(false); // the camera may report twice before React re-renders
  const [error, setError] = useState<unknown>();
  const [manual, setManual] = useState('');
  const onCode = async (text: string) => {
    const code = text.trim();
    if (working.current) return;
    if (!isCardCode(code)) { setError({ code: 'CARD_UNKNOWN' }); return; }
    working.current = true; setBusy(true); setError(undefined);
    try {
      if (!(await askConfirm('ربط هذا الكارت بحسابك؟', { body: 'بعد الربط يستطيع حامله أخذ نقاطك وسحب رصيدك في الاستراحة، فاحتفظ به كالمال.', confirmText: 'ربط' }))) return;
      await api.post('/v1/driver/card', { code, kid: deviceKey.kid, signature: await signText(deviceKey, cardLinkMessage(code)) });
      toast('تم ربط الكارت بحسابك'); onDone();
    } catch (e) { setError(e); } finally { working.current = false; setBusy(false); }
  };
  return (
    <div className="modal-back" role="dialog" aria-modal="true">
      <div className="modal stack">
        <h2><CreditCard {...ic} color="var(--navy)" />ربط كارت مطبوع</h2>
        <Camera onCode={(t) => void onCode(t)} paused={busy} hint="وجّه الكاميرا إلى رمز الكارت" />
        <ErrorBox error={error} />
        <details>
          <summary className="muted">الكاميرا لا تعمل؟</summary>
          <p className="muted small">أعطِ رقم الكارت للإدارة لتربطه لك، أو الصق نص الرمز هنا.</p>
          <form className="row" onSubmit={(e) => { e.preventDefault(); void onCode(manual); }}>
            <input className="grow ltr" value={manual} onChange={(e) => setManual(e.target.value)} placeholder="نص الرمز" /><button className="btn" disabled={busy}>ربط</button>
          </form>
        </details>
        <button className="btn ghost block" onClick={onClose}><X {...ic} />إغلاق</button>
      </div>
    </div>
  );
}
