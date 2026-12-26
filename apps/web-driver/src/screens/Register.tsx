import { useRef, useState } from 'react';
import { ArrowRight, Camera, Car, Flag, IdCard, Image as ImageIcon, ScanText, Send, ShieldCheck } from 'lucide-react';
import { ApiError, compressImage, ErrorBox, Field, ic, isCompanion, MEMBER_TYPE_AR, Notice, SELF_REGISTER_TYPES, type MemberType } from '@tf/web-common';
import { api, keystore, type Me } from '../lib';

const TYPE_UI: Record<Exclude<MemberType, 'worker'>, { icon: typeof Car; hint: string }> = {
  driver: { icon: Car, hint: 'بيانات الرخصة ورقم اللوحة' },
  photographer: { icon: Camera, hint: 'الاسم وصورة البطاقة فقط' },
  security: { icon: ShieldCheck, hint: 'الاسم وصورة البطاقة فقط' },
  trip_leader: { icon: Flag, hint: 'الاسم وصورة البطاقة فقط' },
};

export function Register({ me, onDone }: { me: Me; onDone: () => void }) {
  const [type, setType] = useState<MemberType | null>(null);
  const companion = isCompanion(type);
  const doc = companion ? 'البطاقة' : 'الرخصة';
  const [f, setF] = useState({ name: me.name ?? '', license_no: '', national_id: '', plate: me.plate ?? '' });
  const latest = useRef(f); latest.current = f; // the read ends seconds later: fill what is still empty then
  const [photo, setPhoto] = useState<Blob | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [preparing, setPreparing] = useState(false);
  /** The photo already uploaded (a driver's license is uploaded at once, to be read). */
  const [imageKey, setImageKey] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [read, setRead] = useState<{ filled: string[]; expired: boolean } | 'failed' | null>(null);
  const pick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // allow choosing the same file again
    if (!file) return;
    setPreparing(true); setError(undefined); setImageKey(null); setRead(null);
    let img: Blob;
    try {
      img = await compressImage(file);
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(img.type)) throw new ApiError('UNSUPPORTED_IMAGE', 0, {});
      setPhoto(img);
      setPreview((old) => { if (old) URL.revokeObjectURL(old); return URL.createObjectURL(img); });
    } catch (err) { setError(err); return; } finally { setPreparing(false); }
    if (!companion) void readLicense(img);
  };
  /** Uploads the license and reads it; fills only the fields still empty. Any failure leaves the form to the driver. */
  const readLicense = async (img: Blob) => {
    setReading(true);
    try {
      const u = await api.post('/v1/driver/uploads/license', { content_type: img.type });
      await api.upload(u.upload_url, img);
      setImageKey(u.key);
      const x = await api.post('/v1/driver/license/read', { key: u.key });
      if (!x.readable) { setRead('failed'); return; }
      const old = latest.current, next = { ...old }, filled: string[] = [];
      if (x.name && !old.name.trim()) { next.name = x.name; filled.push('الاسم'); }
      if (x.license_no && !old.license_no.trim()) { next.license_no = x.license_no; filled.push('رقم الرخصة'); }
      if (x.national_id && !old.national_id.trim()) { next.national_id = x.national_id; filled.push('الرقم القومي'); }
      setF(next);
      setRead({ filled, expired: !!x.expiry_date && x.expiry_date < new Date().toISOString().slice(0, 10) });
    } catch (err) {
      // Turned off on this server: nothing to say. Anything else: the driver types the details.
      if (!(err instanceof ApiError && err.code === 'FEATURE_OFF')) setRead('failed');
    } finally { setReading(false); }
  };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });

  // The photo belongs to one document (license or ID card): changing the type starts it over.
  const choose = (t: MemberType | null) => {
    setType(t); setError(undefined); setPhoto(null); setImageKey(null); setRead(null);
    setPreview((old) => { if (old) URL.revokeObjectURL(old); return null; });
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); if (!type) return;
    setBusy(true); setError(undefined);
    try {
      // Create the phone's signing key first: if this browser cannot (no HTTPS), nothing is sent half-way.
      const existing = await keystore.get();
      const needsKey = !existing || existing.userId !== me.id || !me.devices.some((d) => d.kid === existing.kid);
      const newKey = needsKey ? await keystore.create(me.id) : null;
      let key = imageKey ?? undefined;
      if (photo && !key) {
        const u = await api.post(`/v1/driver/uploads/${companion ? 'id-card' : 'license'}`, { content_type: photo.type });
        await api.upload(u.upload_url, photo);
        key = u.key;
      }
      await api.post('/v1/driver/register', companion ? { member_type: type, name: f.name, id_image_key: key } : {
        member_type: 'driver', name: f.name, license_no: f.license_no, plate: f.plate,
        ...(f.national_id ? { national_id: f.national_id } : {}), ...(key ? { license_image_key: key } : {}),
      });
      // The phone's public key is registered with the profile and activated on approval.
      if (newKey) await api.post('/v1/driver/devices', { kid: newKey.kid, public_jwk: newKey.publicJwk });
      onDone();
    } catch (err) { setError(err); } finally { setBusy(false); }
  };

  const rejected = me.verification_status === 'rejected' && (
    <Notice kind="error">تم رفض الطلب السابق: {me.reject_reason}. صحّح البيانات وأعد الإرسال.</Notice>
  );

  if (!type) {
    return (
      <div className="card">
        <div className="card-head"><h2><IdCard {...ic} />التسجيل كـ</h2></div>
        <p className="muted small" style={{ marginTop: 0 }}>اختر نوع حسابك. لا يمكنك تغييره بعد قبول الطلب.</p>
        {rejected}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '.7rem' }}>
          {/* A place worker is added by the administration, never from here. */}
          {(SELF_REGISTER_TYPES as Exclude<MemberType, 'worker'>[]).map((t) => {
            const I = TYPE_UI[t].icon;
            return (
              <button key={t} type="button" className="btn ghost" onClick={() => choose(t)}
                style={{ flexDirection: 'column', padding: '1.1rem .5rem', height: 'auto', whiteSpace: 'normal' }}>
                <I {...ic} style={{ width: 30, height: 30, color: 'var(--navy)' }} />
                <b>{MEMBER_TYPE_AR[t]}</b>
                <span className="muted small">{TYPE_UI[t].hint}</span>
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  const photoField = (
      <div className="field">
        <span className="field-label">صورة {doc}{companion ? ' (مطلوبة)' : ''}</span>
        <div className="card center" style={{ borderStyle: 'dashed', borderWidth: 2, boxShadow: 'none', padding: preview ? '.6rem' : '1.2rem' }}>
          {preparing ? <div className="muted">جارٍ تجهيز الصورة…</div>
            : preview ? <img src={preview} alt={`صورة ${doc}`} style={{ maxWidth: '100%', maxHeight: 220, borderRadius: 10 }} />
            : <div className="muted small">{companion ? 'صورة واضحة لوجه بطاقة الرقم القومي كاملاً، بدون انعكاس ضوء' : 'صورة واضحة للرخصة كاملة، بدون انعكاس ضوء'}</div>}
        </div>
        <div className="row" style={{ marginTop: '.5rem' }}>
          <label className="btn secondary grow" style={{ flex: 1 }}>
            <Camera {...ic} />{preview ? 'إعادة التصوير' : `تصوير ${doc}`}
            <input type="file" accept="image/*" capture="environment" style={{ display: 'none' }} onChange={pick} />
          </label>
          <label className="btn secondary grow" style={{ flex: 1 }}>
            <ImageIcon {...ic} />من المعرض
            <input type="file" accept="image/*" style={{ display: 'none' }} onChange={pick} />
          </label>
        </div>
        {!companion && <p className="muted small" style={{ margin: '.4rem 0 0' }}>صوّر الرخصة أولاً: تُقرأ آلياً وتُملأ البيانات، ثم راجعها قبل الإرسال.</p>}
        {reading && <p className="muted small row" style={{ margin: '.4rem 0 0' }} data-testid="license-reading"><ScanText {...ic} />جارٍ قراءة الرخصة…</p>}
        {read === 'failed' && <Notice kind="warn">تعذّرت قراءة الرخصة من الصورة. اكتب البيانات بنفسك، أو صوّرها مرة أخرى بإضاءة أفضل.</Notice>}
        {read && read !== 'failed' && <div data-testid="license-read">
          <Notice kind="ok">{read.filled.length ? `تمت قراءة الرخصة وملء: ${read.filled.join('، ')}. راجعها قبل الإرسال.` : 'تمت قراءة الرخصة. راجع بياناتك قبل الإرسال.'}</Notice>
          {read.expired && <Notice kind="warn">تاريخ انتهاء الرخصة في الصورة قد مضى.</Notice>}
        </div>}
      </div>
  );

  return (
    <form className="card" onSubmit={submit}>
      <div className="card-head"><h2><IdCard {...ic} />التسجيل كـ {MEMBER_TYPE_AR[type]}</h2>
        <button type="button" className="btn small ghost" disabled={busy} onClick={() => choose(null)}><ArrowRight {...ic} />تغيير النوع</button></div>
      <p className="muted small" style={{ marginTop: 0 }}>تراجع إدارة الاستراحة بياناتك مرة واحدة، ثم تبدأ في جمع النقاط من أول زيارة.</p>
      {rejected}
      {!companion && photoField}
      <Field label="الاسم بالكامل"><input value={f.name} onChange={set('name')} required minLength={2} /></Field>
      <Field label="رقم الهاتف" hint="تم تأكيده برمز التحقق"><input className="ltr" value={me.phone} readOnly /></Field>
      {!companion && <>
      <Field label="رقم رخصة القيادة"><input value={f.license_no} onChange={set('license_no')} required minLength={4} /></Field>
      <Field label="الرقم القومي" hint="اختياري"><input inputMode="numeric" value={f.national_id} onChange={set('national_id')} /></Field>
      <Field label="رقم لوحة المركبة"><input value={f.plate} onChange={set('plate')} required /></Field>
      </>}
      {companion && photoField}
      <ErrorBox error={error} />
      <button className="btn brand block" disabled={busy || preparing || reading || (companion && !photo)}><Send {...ic} />{busy ? 'جارٍ الإرسال…' : 'إرسال للمراجعة'}</button>
    </form>
  );
}
