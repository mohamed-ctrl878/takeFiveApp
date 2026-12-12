import { useState } from 'react';
import { Camera, IdCard, Image as ImageIcon, Send } from 'lucide-react';
import { ApiError, compressImage, ErrorBox, Field, ic, Notice, useLoad } from '@tf/web-common';
import { api, keystore, type Me } from '../lib';

export function Register({ me, onDone }: { me: Me; onDone: () => void }) {
  const classes = useLoad(() => api.get<{ id: string; name_ar: string }[]>('/v1/driver/vehicle-classes'));
  const [f, setF] = useState({ name: me.name ?? '', license_no: '', national_id: '', plate: me.plate ?? '', vehicle_class_id: '' });
  const [photo, setPhoto] = useState<Blob | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [preparing, setPreparing] = useState(false);
  const pick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // allow choosing the same file again
    if (!file) return;
    setPreparing(true); setError(undefined);
    try {
      const img = await compressImage(file);
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(img.type)) throw new ApiError('UNSUPPORTED_IMAGE', 0, {});
      setPhoto(img);
      setPreview((old) => { if (old) URL.revokeObjectURL(old); return URL.createObjectURL(img); });
    } catch (err) { setError(err); } finally { setPreparing(false); }
  };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: e.target.value });

  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setError(undefined);
    try {
      // Create the phone's signing key first: if this browser cannot (no HTTPS), nothing is sent half-way.
      const existing = await keystore.get();
      const needsKey = !existing || existing.userId !== me.id || !me.devices.some((d) => d.kid === existing.kid);
      const newKey = needsKey ? await keystore.create(me.id) : null;
      let license_image_key: string | undefined;
      if (photo) {
        const u = await api.post('/v1/driver/uploads/license', { content_type: photo.type });
        await api.upload(u.upload_url, photo);
        license_image_key = u.key;
      }
      await api.post('/v1/driver/register', {
        name: f.name, license_no: f.license_no, plate: f.plate, vehicle_class_id: f.vehicle_class_id,
        ...(f.national_id ? { national_id: f.national_id } : {}), ...(license_image_key ? { license_image_key } : {}),
      });
      // The phone's public key is registered with the profile and activated on approval.
      if (newKey) await api.post('/v1/driver/devices', { kid: newKey.kid, public_jwk: newKey.publicJwk });
      onDone();
    } catch (err) { setError(err); } finally { setBusy(false); }
  };

  return (
    <form className="card" onSubmit={submit}>
      <div className="card-head"><h2><IdCard {...ic} />بيانات السائق</h2><span className="chip">خطوة واحدة</span></div>
      <p className="muted small" style={{ marginTop: 0 }}>تراجع إدارة الاستراحة بياناتك مرة واحدة، ثم تبدأ في جمع النقاط من أول زيارة.</p>
      {me.verification_status === 'rejected' && (
        <Notice kind="error">تم رفض الطلب السابق: {me.reject_reason}. صحّح البيانات وأعد الإرسال.</Notice>
      )}
      <Field label="الاسم بالكامل"><input value={f.name} onChange={set('name')} required minLength={2} /></Field>
      <Field label="رقم رخصة القيادة"><input value={f.license_no} onChange={set('license_no')} required minLength={4} /></Field>
      <Field label="الرقم القومي" hint="اختياري"><input inputMode="numeric" value={f.national_id} onChange={set('national_id')} /></Field>
      <Field label="رقم لوحة المركبة"><input value={f.plate} onChange={set('plate')} required /></Field>
      <Field label="فئة المركبة">
        <select value={f.vehicle_class_id} onChange={set('vehicle_class_id')} required>
          <option value="">اختر…</option>
          {classes.data?.map((c) => <option key={c.id} value={c.id}>{c.name_ar}</option>)}
        </select>
      </Field>
      <div className="field">
        <span className="field-label">صورة الرخصة</span>
        <div className="card center" style={{ borderStyle: 'dashed', borderWidth: 2, boxShadow: 'none', padding: preview ? '.6rem' : '1.2rem' }}>
          {preparing ? <div className="muted">جارٍ تجهيز الصورة…</div>
            : preview ? <img src={preview} alt="صورة الرخصة" style={{ maxWidth: '100%', maxHeight: 220, borderRadius: 10 }} />
            : <div className="muted small">صورة واضحة للرخصة كاملة، بدون انعكاس ضوء</div>}
        </div>
        <div className="row" style={{ marginTop: '.5rem' }}>
          <label className="btn secondary grow" style={{ flex: 1 }}>
            <Camera {...ic} />{preview ? 'إعادة التصوير' : 'تصوير الرخصة'}
            <input type="file" accept="image/*" capture="environment" style={{ display: 'none' }} onChange={pick} />
          </label>
          <label className="btn secondary grow" style={{ flex: 1 }}>
            <ImageIcon {...ic} />من المعرض
            <input type="file" accept="image/*" style={{ display: 'none' }} onChange={pick} />
          </label>
        </div>
      </div>
      <ErrorBox error={error ?? classes.error} />
      <button className="btn brand block" disabled={busy || preparing}><Send {...ic} />{busy ? 'جارٍ الإرسال…' : 'إرسال للمراجعة'}</button>
    </form>
  );
}
