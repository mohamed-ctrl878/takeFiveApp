import { useState } from 'react';
import { ErrorBox, Field, useLoad } from '@tf/web-common';
import { api, keystore, type Me } from '../lib';

export function Register({ me, onDone }: { me: Me; onDone: () => void }) {
  const classes = useLoad(() => api.get<{ id: string; name_ar: string }[]>('/v1/driver/vehicle-classes'));
  const [f, setF] = useState({ name: me.name ?? '', license_no: '', national_id: '', plate: me.plate ?? '', vehicle_class_id: '' });
  const [photo, setPhoto] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: e.target.value });

  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setError(undefined);
    try {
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
      // The phone's signing key is registered with the profile and activated on approval.
      const existing = await keystore.get();
      if (!existing || existing.userId !== me.id || !me.devices.some((d) => d.kid === existing.kid)) {
        const { kid, publicJwk } = await keystore.create(me.id);
        await api.post('/v1/driver/devices', { kid, public_jwk: publicJwk });
      }
      onDone();
    } catch (err) { setError(err); } finally { setBusy(false); }
  };

  return (
    <form className="card" onSubmit={submit}>
      <h2>بيانات السائق</h2>
      {me.verification_status === 'rejected' && (
        <div className="alert error">تم رفض الطلب السابق: {me.reject_reason}. صحّح البيانات وأعد الإرسال.</div>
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
      <Field label="صورة الرخصة" hint="صورة واضحة للرخصة (JPG أو PNG)">
        <input type="file" accept="image/jpeg,image/png,image/webp" capture="environment" onChange={(e) => setPhoto(e.target.files?.[0] ?? null)} />
      </Field>
      <ErrorBox error={error ?? classes.error} />
      <button className="btn block" disabled={busy}>{busy ? 'جارٍ الإرسال…' : 'إرسال للمراجعة'}</button>
    </form>
  );
}
