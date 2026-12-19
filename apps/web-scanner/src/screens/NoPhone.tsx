import { useEffect, useState } from 'react';
import { ArrowRight, Hourglass, KeyRound, Phone, Search, Send } from 'lucide-react';
import { ApiError, ErrorBox, Field, fmtTime, ic, Notice, playSound, ReasonPicker, useLive, useOnline } from '@tf/web-common';
import { useReasons } from '../lib/reasons';
import { api } from '../lib/session';

interface Person {
  driver_id: string; name: string; member_type: string; member_type_ar: string; plate: string | null; vehicle: string | null;
  photo_url: string | null; has_pin: boolean; pin_locked_until: string | null;
}
interface Waiting { id: string; token: string; status: string; reject_reason?: string | null }

/** The cashier makes the token of a request, so sending it twice (lost answer) is the same request. */
function newToken() {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return 'TFMAN-' + btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * A driver or companion who came without phone and without the printed card: full phone number → their card with the
 * license photo → the driver types their own PIN. Forgotten PIN: a request; the administration approves it.
 * `onToken` gets a token the screen uses exactly like a scanned code.
 */
export function NoPhone({ onToken, onCancel }: { onToken: (token: string) => void; onCancel: () => void }) {
  const online = useOnline();
  const [phone, setPhone] = useState('');
  const [person, setPerson] = useState<Person | null>(null);
  const [pin, setPin] = useState('');
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState('');
  const [waiting, setWaiting] = useState<Waiting | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const reasons = useReasons('identify');

  const run = async (f: () => Promise<void>) => {
    setBusy(true); setError(undefined);
    try { await f(); } catch (e) {
      setError(e);
      // No PIN, locked, or over the day's count: the only way left is the administration.
      if (e instanceof ApiError && ['PIN_NOT_SET', 'PIN_LOCKED', 'MANUAL_ID_LIMIT'].includes(e.code)) setAsking(true);
    } finally { setBusy(false); }
  };
  const find = () => run(async () => {
    const p = await api.post<Person>('/v1/scanner/manual/lookup', { phone: phone.trim() });
    setPerson(p); setPin(''); setAsking(!p.has_pin || !!p.pin_locked_until);
  });
  const identify = () => run(async () => {
    const r = await api.post<{ token: string }>('/v1/scanner/manual/identify', { driver_id: person!.driver_id, pin });
    onToken(r.token);
  }).finally(() => setPin(''));
  const ask = () => run(async () => {
    const token = waiting?.token ?? newToken();
    const r = await api.post<{ id: string; status: string }>('/v1/scanner/manual/requests', { client_key: crypto.randomUUID(), token, driver_id: person!.driver_id, reason });
    setWaiting({ id: r.id, token, status: r.status });
  });

  // Follows the request: the administration's decision arrives live (topic `identify`), with a slow check as a fallback.
  const check = async () => {
    if (!waiting || waiting.status !== 'pending') return;
    const r = await api.get<{ status: string; reject_reason: string | null }>(`/v1/scanner/manual/${waiting.id}`).catch(() => null);
    if (!r || r.status === 'pending') return;
    setWaiting({ ...waiting, status: r.status, reject_reason: r.reject_reason });
    if (r.status === 'active') { playSound('success', true); onToken(waiting.token); } else playSound('alert', true);
  };
  useLive(api.live, ['identify'], () => void check());
  useEffect(() => { const t = setInterval(() => void check(), 10_000); return () => clearInterval(t); });

  if (!online) return (
    <div className="stack">
      <Notice kind="warn">خدمة السائق بدون هاتف تحتاج اتصالاً بالإنترنت.</Notice>
      <button className="btn ghost block" onClick={onCancel}><ArrowRight {...ic} />رجوع</button>
    </div>
  );

  if (waiting) return (
    <div className="stack" data-testid="no-phone-waiting">
      {waiting.status === 'pending' && <Notice kind="info"><Hourglass {...ic} /> أُرسل الطلب إلى الإدارة. انتظر هنا: ستكمل خدمة <b>{person?.name}</b> تلقائياً عند الموافقة.</Notice>}
      {waiting.status === 'rejected' && <Notice kind="error">رفضت الإدارة الطلب{waiting.reject_reason ? `: ${waiting.reject_reason}` : ''}.</Notice>}
      {waiting.status === 'expired' && <Notice kind="warn">انتهى الطلب بدون رد. ابدأ من جديد.</Notice>}
      <button className="btn ghost block" onClick={onCancel}><ArrowRight {...ic} />{waiting.status === 'pending' ? 'إلغاء والرجوع للمسح' : 'رجوع'}</button>
    </div>
  );

  return (
    <div className="stack" data-testid="no-phone">
      <div className="card tight">
        <h2 style={{ margin: 0 }}><Phone {...ic} /> سائق بدون هاتف أو كارت</h2>
        <p className="muted small" style={{ margin: '.3rem 0 0' }}>اكتب رقم هاتفه كاملاً، وقارن الصورة بوجهه، ثم يكتب هو رقمه السري.</p>
      </div>
      <ErrorBox error={error} />
      {error instanceof ApiError && error.code === 'PIN_WRONG' && typeof error.body.attempts_left === 'number' && (
        <p className="muted small" style={{ margin: 0 }}>باقي {error.body.attempts_left} محاولات قبل قفل الرقم السري.</p>
      )}
      {!person ? (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); void find(); }}>
          <Field label="رقم هاتف السائق">
            <input className="ltr" type="tel" inputMode="tel" autoComplete="off" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="01xxxxxxxxx" />
          </Field>
          <button className="btn huge brand" disabled={busy || phone.trim().length < 8}><Search {...ic} />بحث</button>
        </form>
      ) : (
        <>
          <div className="card row" data-testid="no-phone-person" style={{ alignItems: 'flex-start' }}>
            {person.photo_url
              ? <a href={person.photo_url} target="_blank" rel="noreferrer"><img src={person.photo_url} alt={`صورة رخصة ${person.name}`} style={{ width: 120, maxHeight: 160, objectFit: 'cover', borderRadius: 12 }} /></a>
              : <span className="muted small">لا توجد صورة</span>}
            <div className="grow">
              <div style={{ fontWeight: 800, fontSize: '1.1rem' }}>{person.name}</div>
              <div className="muted">{person.member_type_ar}{person.vehicle ? ` · ${person.vehicle}` : ''}</div>
              {person.plate && <div className="ltr">{person.plate}</div>}
            </div>
          </div>
          <Notice kind="warn">تأكد أن الشخص أمامك هو صاحب الصورة.</Notice>
          {person.pin_locked_until && <Notice kind="warn">الرقم السري مقفول حتى {fmtTime(person.pin_locked_until)} بعد محاولات خاطئة.</Notice>}
          {person.has_pin && !person.pin_locked_until && (
            <form className="stack" onSubmit={(e) => { e.preventDefault(); void identify(); }}>
              <Field label="الرقم السري (يكتبه السائق بنفسه)">
                <input className="ltr" type="password" inputMode="numeric" autoComplete="off" maxLength={4} pattern="\d{4}" value={pin}
                  onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 4))} style={{ fontSize: '1.6rem', letterSpacing: '.6rem', textAlign: 'center' }} />
              </Field>
              <button className="btn huge brand" disabled={busy || pin.length !== 4}><KeyRound {...ic} />تأكيد</button>
            </form>
          )}
          {!asking && person.has_pin && <button className="btn ghost block" disabled={busy} onClick={() => setAsking(true)}>نسي الرقم السري؟ اطلب موافقة الإدارة</button>}
          {asking && (
            <div className="card stack" data-testid="no-phone-ask">
              <div className="muted small">{person.has_pin ? 'بدون الرقم السري' : 'هذا الحساب ليس له رقم سري بعد'}: تُكمل الخدمة بعد موافقة الإدارة فقط.</div>
              {reasons && <ReasonPicker choices={reasons} onChange={setReason} label="سبب الطلب" id="identify-reason" />}
              <button className="btn block" disabled={busy || !reason} onClick={() => void ask()}><Send {...ic} />اطلب موافقة الإدارة</button>
            </div>
          )}
          <button className="btn ghost block" disabled={busy} onClick={() => { setPerson(null); setAsking(false); setError(undefined); }}>رقم آخر</button>
        </>
      )}
      <button className="btn ghost block" disabled={busy} onClick={onCancel}><ArrowRight {...ic} />رجوع للمسح</button>
    </div>
  );
}
