import { useState } from 'react';
import { Smartphone } from 'lucide-react';
import { ErrorBox, Field, ic, Notice } from '@tf/web-common';
import { api, keystore, type Me } from '../lib';

/** A phone without an approved key: register a new key (OTP + admin approval, doc 05 §4.4). */
export function NewDevice({ me, onDone }: { me: Me; onDone: () => void }) {
  const [sent, setSent] = useState<{ dev_code?: string } | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setError(undefined);
    try { await fn(); } catch (e) { setError(e); } finally { setBusy(false); }
  };
  if (me.devices.length === 0) {
    // Registered at the rest stop by staff: this is the first phone, activated at once.
    return (
      <div className="card stack">
        <div className="card-head"><h2><Smartphone {...ic} />تفعيل هذا الهاتف</h2></div>
        <p className="muted">تم تسجيلك في الاستراحة. فعّل هذا الهاتف ليظهر رمز QR الخاص بك. لاحقاً، أي هاتف آخر يحتاج موافقة الإدارة.</p>
        <button className="btn brand block" disabled={busy} onClick={() => run(async () => {
          const { kid, publicJwk } = await keystore.create(me.id);
          await api.post('/v1/driver/devices', { kid, public_jwk: publicJwk });
          onDone();
        })}>تفعيل الهاتف</button>
        <ErrorBox error={error} />
      </div>
    );
  }
  return (
    <div className="card stack">
      <div className="card-head"><h2><Smartphone {...ic} />تسجيل هذا الهاتف</h2></div>
      <p className="muted">هذا الهاتف غير مسجّل لحسابك. لاستخدام رمز QR عليه، أكّد برمز يصلك ثم انتظر موافقة الإدارة. سيتوقف الهاتف القديم عند الموافقة.</p>
      {!sent ? (
        <button className="btn block" disabled={busy} onClick={() => run(async () => setSent(await api.post('/v1/auth/otp/request', { phone: me.phone, purpose: 'device' })))}>إرسال رمز التحقق</button>
      ) : (
        <>
          {sent.dev_code && <Notice>وضع التطوير: الرمز <b className="ltr">{sent.dev_code}</b></Notice>}
          <Field label="رمز التحقق"><input className="code-input" inputMode="numeric" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} /></Field>
          <button className="btn block" disabled={busy || code.length !== 6} onClick={() => run(async () => {
            const { kid, publicJwk } = await keystore.create(me.id);
            await api.post('/v1/driver/devices', { kid, public_jwk: publicJwk, otp: code });
            onDone();
          })}>تسجيل الهاتف</button>
        </>
      )}
      <ErrorBox error={error} />
    </div>
  );
}
