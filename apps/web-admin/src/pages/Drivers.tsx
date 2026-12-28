import { useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  ActionButton, askConfirm, askText, Badge, Empty, ErrorBox, Field, ic, PageHead, fmtDateTime, fmtMoney, fmtPoints, outcomeText, Spinner, statusText, toast, toMinor, useLive, useLoad, uuidv7,
  errorText, fmtAsset, ApiError, compressImage, isCompanion, isWorker, MEMBER_TYPE_AR, MEMBER_TYPES, Notice, type MemberType,
} from '@tf/web-common';
import { ArrowRight, Car, Check, Eye, Gift, IdCard, Image as ImageIcon, KeyRound, Scale, ScanText, Smartphone, UserPlus, UtensilsCrossed, X } from 'lucide-react';
import { BranchPick, useBranches, whereText } from '../BranchPick';
import { api, isOwner, latinNumber } from '../lib';
import { MemberCard } from './Cards';

export function Drivers() {
  const [params, setParams] = useSearchParams();
  const status = params.get('status') ?? 'pending';
  const type = params.get('type') ?? '';
  const setFilter = (k: string, v: string) => setParams((p) => { const n = new URLSearchParams(p); if (v) n.set(k, v); else n.delete(k); return n; });
  const [q, setQ] = useState('');
  const [adding, setAdding] = useState(false);
  const decide = async (d: any, action: 'approve' | 'reject') => {
    try {
      if (action === 'approve') {
        if (!(await askConfirm(`قبول ${d.name}؟`, { body: `يُفضّل مراجعة صورة ${isCompanion(d.member_type) ? 'البطاقة' : 'الرخصة'} أولاً من «مراجعة». بعد القبول يعمل رمز QR على هاتفه.`, confirmText: 'قبول' }))) return;
        await api.post(`/v1/admin/drivers/${d.id}/approve`, {});
        toast('تم قبول الطلب');
      } else {
        const reason = await askText(`رفض طلب ${d.name}`, { label: 'سبب الرفض (يظهر لصاحب الطلب)', minLength: 3, confirmText: 'رفض الطلب' });
        if (!reason) return;
        await api.post(`/v1/admin/drivers/${d.id}/reject`, { reason });
        toast('تم رفض الطلب');
      }
      await list.reload();
    } catch (err) { toast(errorText(err), 'error'); }
  };
  const list = useLoad(() => api.get(`/v1/admin/drivers?${new URLSearchParams({ ...(status !== 'all' ? { status } : {}), ...(type ? { member_type: type } : {}), ...(q ? { q } : {}) })}`), [status, type, q]);
  useLive(api.live, ['drivers'], list.reload);
  return (
    <div>
      <PageHead title="السائقون والمرافقون" sub="مراجعة طلبات التسجيل وإدارة حسابات السائقين والمصورين والأمن وقادة الرحلات وعمال المكان">
        <button className="btn brand" onClick={() => setAdding(true)}><UserPlus {...ic} />تسجيل جديد</button>
      </PageHead>
      {adding && <NewDriver onClose={() => setAdding(false)} />}
      <div className="toolbar">
        <Field label="الحالة">
          <select value={status} onChange={(e) => setFilter('status', e.target.value)}>
            {['pending', 'approved', 'rejected', 'suspended', 'all'].map((s) => <option key={s} value={s}>{s === 'all' ? 'الكل' : statusText(s)}</option>)}
          </select>
        </Field>
        <Field label="النوع">
          <select value={type} onChange={(e) => setFilter('type', e.target.value)}>
            <option value="">الكل</option>
            {MEMBER_TYPES.map((t) => <option key={t} value={t}>{MEMBER_TYPE_AR[t]}</option>)}
          </select>
        </Field>
        <Field label="بحث (اسم، لوحة، هاتف)"><input value={q} onChange={(e) => setQ(e.target.value)} /></Field>
      </div>
      <ErrorBox error={list.error} />
      {list.loading && !list.data ? <Spinner /> : !list.data?.length ? <Empty /> : (
        <div className="table-wrap">
          <table>
            <thead><tr><th>الاسم</th><th>النوع</th><th>اللوحة</th><th>الهاتف</th><th>الحالة</th><th>تاريخ التسجيل</th><th>إجراء</th></tr></thead>
            <tbody>
              {list.data.map((d: any) => (
                <tr key={d.id}>
                  <td><Link to={`/drivers/${d.id}`}>{d.name}</Link></td><td>{MEMBER_TYPE_AR[d.member_type as MemberType]}</td><td className="ltr">{d.plate ?? '—'}</td>
                  <td className="ltr">{d.phone}</td><td><Badge status={d.verification_status} /></td><td>{fmtDateTime(d.created_at)}</td>
                  <td>
                    <div className="row" style={{ gap: '.35rem', flexWrap: 'nowrap' }}>
                      <Link to={`/drivers/${d.id}`} className="btn small secondary"><Eye {...ic} />{d.verification_status === 'pending' ? 'مراجعة' : 'عرض'}</Link>
                      {d.verification_status === 'pending' && <>
                        <button className="btn small" onClick={() => decide(d, 'approve')}><Check {...ic} />قبول</button>
                        <button className="btn small danger" onClick={() => decide(d, 'reject')}><X {...ic} />رفض</button>
                      </>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** Register a driver or companion at the counter (documents checked in person). They then sign in with this phone number. */
function NewDriver({ onClose }: { onClose: () => void }) {
  const nav = useNavigate();
  const [f, setF] = useState({ phone: '', name: '', license_no: '', national_id: '', plate: '', approve: true });
  const [type, setType] = useState<MemberType>('driver');
  const companion = isCompanion(type);
  const [photo, setPhoto] = useState<Blob | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const pick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBusy(true); setError(undefined);
    try {
      const img = await compressImage(file);
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(img.type)) throw new ApiError('UNSUPPORTED_IMAGE', 0, {});
      setPhoto(img);
      setPreview((old) => { if (old) URL.revokeObjectURL(old); return URL.createObjectURL(img); });
    } catch (err) { setError(err); } finally { setBusy(false); }
  };
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: e.target.value });
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setError(undefined);
    try {
      let body: object = { ...f, member_type: 'driver', national_id: f.national_id || undefined };
      if (companion) {
        const u = await api.post('/v1/admin/uploads/id-card', { content_type: photo!.type });
        await api.upload(u.upload_url, photo!);
        body = { member_type: type, phone: f.phone, name: f.name, approve: f.approve, id_image_key: u.key };
      }
      const r = await api.post('/v1/admin/drivers', body);
      toast(f.approve ? 'تم التسجيل والتفعيل' : 'تم التسجيل، بانتظار المراجعة');
      nav(`/drivers/${r.id}`);
    } catch (err) { setError(err); } finally { setBusy(false); }
  };
  return (
    <div className="modal-back" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <form className="modal" role="dialog" aria-modal="true" onSubmit={submit}>
        <h2><UserPlus {...ic} color="var(--navy)" />تسجيل {MEMBER_TYPE_AR[type]} جديد</h2>
        <Field label="التسجيل كـ">
          <select value={type} onChange={(e) => setType(e.target.value as MemberType)}>
            {MEMBER_TYPES.map((t) => <option key={t} value={t}>{MEMBER_TYPE_AR[t]}</option>)}
          </select>
        </Field>
        <p className="muted">{isWorker(type)
          ? 'راجع بطاقة الرقم القومي قبل الحفظ. لا يحصل على نقاط ولا رصيد من البوابة: يستلم حصته اليومية من الطعام والمشروبات، وتحددها من «المركبات والجنسيات».'
          : companion ? 'راجع بطاقة الرقم القومي قبل الحفظ. يحصل على نقاط طعام فقط بدون رصيد نقدي.' : 'راجع الرخصة وبطاقة الهوية مع السائق قبل الحفظ.'}</p>
        <Field label="رقم الهاتف" hint="يدخل به إلى التطبيق برمز يصله على هذا الرقم">
          <input className="ltr" inputMode="tel" placeholder="01xxxxxxxxx" value={f.phone} onChange={set('phone')} required autoFocus />
        </Field>
        <Field label="الاسم بالكامل"><input value={f.name} onChange={set('name')} required minLength={2} /></Field>
        {companion && (
          <div className="field">
            <span className="field-label">صورة البطاقة (مطلوبة)</span>
            {preview && <img src={preview} alt="صورة البطاقة" style={{ maxWidth: '100%', maxHeight: 200, borderRadius: 10 }} />}
            <label className="btn secondary"><ImageIcon {...ic} />{preview ? 'تغيير الصورة' : 'اختيار صورة'}
              <input type="file" accept="image/*" style={{ display: 'none' }} onChange={pick} /></label>
          </div>
        )}
        {!companion && <>
        <Field label="رقم الرخصة"><input value={f.license_no} onChange={set('license_no')} required minLength={4} /></Field>
        <Field label="الرقم القومي (اختياري)"><input className="ltr" inputMode="numeric" value={f.national_id} onChange={set('national_id')} minLength={6} /></Field>
        <Field label="رقم اللوحة"><input value={f.plate} onChange={set('plate')} required minLength={2} /></Field>
        </>}
        <label className="row" style={{ gap: '.5rem', marginTop: '.4rem' }}>
          <input type="checkbox" checked={f.approve} onChange={(e) => setF({ ...f, approve: e.target.checked })} style={{ width: 'auto' }} />
          تفعيل الحساب فوراً (تم التحقق من المستندات)
        </label>
        <ErrorBox error={error} />
        <div className="actions">
          <button type="button" className="btn secondary" onClick={onClose}>إلغاء</button>
          <button className="btn brand" disabled={busy || (companion && !photo)}>حفظ</button>
        </div>
      </form>
    </div>
  );
}

export function DriverDetail() {
  const { id } = useParams();
  const d = useLoad(() => api.get(`/v1/admin/drivers/${id}`), [id]);
  useLive(api.live, ['drivers', 'devices', 'wallets', 'visits', 'cards', 'withdrawals'], d.reload, { delay: 800 });
  const [reason, setReason] = useState('');
  if (d.loading && !d.data) return <Spinner />;
  if (d.error) return <ErrorBox error={d.error} />;
  const x = d.data;
  const companion = isCompanion(x.member_type);
  const typeAr = MEMBER_TYPE_AR[x.member_type as MemberType];
  const image = companion ? x.id_image_url : x.license_image_url;
  const imageTitle = companion ? 'صورة البطاقة' : 'صورة الرخصة';
  const act = (action: string) => async () => { await api.post(`/v1/admin/drivers/${id}/${action}`, reason ? { reason } : {}); setReason(''); await d.reload(); };
  return (
    <div className="stack">
      <div className="row between">
        <h1 style={{ margin: 0 }} className="row">{x.name} <span className="chip">{typeAr}</span> <Badge status={x.verification_status} /></h1>
        <Link to="/drivers" className="btn ghost small"><ArrowRight {...ic} />القائمة</Link>
      </div>
      <div className="grid-2">
        <div className="card">
          <div className="card-head"><h2><IdCard {...ic} />البيانات</h2></div>
          <dl className="kv">
            <dt>الهاتف</dt><dd className="ltr">{x.phone}</dd>
            {!companion && <>
            <dt>رقم الرخصة</dt><dd className="ltr">{x.license_no}</dd>
            <dt>الرقم القومي</dt><dd className="ltr">{x.national_id ?? '—'}</dd>
            <dt>اللوحة</dt><dd className="ltr">{x.plate}</dd>
            </>}
            <dt>تاريخ التسجيل</dt><dd>{fmtDateTime(x.created_at)}</dd>
            {x.reject_reason && <><dt>سبب الرفض</dt><dd>{x.reject_reason}</dd></>}
            {!isWorker(x.member_type) && <><dt>النقاط</dt><dd>{fmtPoints(x.balance.points)}</dd></>}
            {!companion && <><dt>النقدي</dt><dd>{fmtMoney(x.balance.cash_minor)}</dd></>}
          </dl>
          {!isWorker(x.member_type) && x.branch_balances?.length > 1 && x.pockets?.length > 0 && (
            <div className="stack" style={{ gap: 4, marginTop: 8 }} data-testid="driver-pockets">
              <b className="small">أين يُستخدم الرصيد</b>
              <ul className="list">{x.pockets.map((p: any, i: number) => (
                <li key={i}><span className="grow">{whereText(p.branch_names)}</span><span className="amount">{fmtAsset(p.amount, p.asset)}</span></li>
              ))}</ul>
              <div className="muted small">ما يكسبه في فرع يُستخدم في نفس الفرع؛ المكافآت في الفروع المحددة لها.</div>
            </div>
          )}
        </div>
        <div className="card">
          <div className="card-head"><h2><ImageIcon {...ic} />{imageTitle}</h2></div>
          {image ? <img src={image} alt={imageTitle} style={{ maxWidth: '100%', borderRadius: 8 }} /> : <Empty>لم تُرفع صورة</Empty>}
        </div>
      </div>
      {x.license_read && <LicenseRead r={x.license_read} />}
      {x.verification_status === 'approved' && !isWorker(x.member_type) && <Grant id={x.id} name={x.name} typeAr={typeAr} pointsOnly={companion} onDone={d.reload} />}
      {x.verification_status === 'approved' && <FoodWallet userId={x.id} name={x.name} />}
      {x.verification_status === 'approved' && <MemberCard userId={x.id} name={x.name} />}
      <div className="card stack">
        <div className="card-head"><h2><Scale {...ic} />القرار</h2></div>
        <Field label="السبب (اختياري هنا)" hint="مطلوب للرفض والإيقاف، ويظهر لصاحب الحساب عند الرفض. إن تركته فارغاً سيُطلب عند الرفض"><input value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
        <div className="row">
          {x.verification_status === 'pending' && <>
            <ActionButton className="btn brand" done="تم قبول الطلب" confirm={`قبول ${x.name} (${typeAr})؟`} confirmBody="بعد القبول يعمل رمز QR على هاتفه في الاستراحة." onClick={act('approve')}>قبول</ActionButton>
            <button className="btn danger" onClick={async () => {
              const r = reason.trim() || await askText('رفض طلب التسجيل', { label: 'سبب الرفض (يظهر لصاحب الطلب ويمكنه تصحيح بياناته)', minLength: 3, confirmText: 'رفض الطلب' });
              if (!r) return;
              try { await api.post(`/v1/admin/drivers/${id}/reject`, { reason: r }); setReason(''); toast('تم رفض الطلب'); await d.reload(); }
              catch (err) { toast(errorText(err), 'error'); }
            }}>رفض</button>
          </>}
          {x.verification_status === 'approved' && <ActionButton className="btn danger" disabled={!reason} confirm={`إيقاف ${x.name}؟`} confirmBody="لن يتمكن من استخدام رمز QR حتى إعادة التفعيل. رصيده يبقى محفوظاً." done="تم إيقاف الحساب" onClick={act('suspend')}>إيقاف</ActionButton>}
          {x.verification_status === 'suspended' && <ActionButton done="تمت إعادة التفعيل" onClick={act('reinstate')}>إعادة التفعيل</ActionButton>}
        </div>
      </div>
      <div className="card">
        <div className="card-head"><h2><Smartphone {...ic} />الهواتف المسجلة</h2></div>
        <ul className="list">
          {x.devices.map((dv: any) => (
            <li key={dv.id}>
              <span className="grow ltr">{dv.kid}</span><span className="muted small">{fmtDateTime(dv.registered_at)}</span><Badge status={dv.status} />
              {dv.status === 'active' && <ActionButton className="btn small danger" confirm="إلغاء هذا الجهاز؟ لن يعمل رمز QR منه."
                onClick={async () => { await api.post(`/v1/admin/driver-devices/${dv.id}/revoke`); await d.reload(); }}>إلغاء</ActionButton>}
            </li>
          ))}
        </ul>
      </div>
      {x.pin && <div className="card" data-testid="driver-pin">
        <div className="card-head"><h2><KeyRound {...ic} />الرقم السري للخدمة بدون هاتف</h2></div>
        <div className="row between">
          <span>{!x.pin.has_pin ? 'لم يضع رقماً سرياً بعد' : x.pin.locked_until ? `مقفول حتى ${fmtDateTime(x.pin.locked_until)} بعد محاولات خاطئة` : `موجود منذ ${fmtDateTime(x.pin.pin_set_at)}`}</span>
          {x.pin.has_pin && <ActionButton className="btn small danger" confirm={`مسح الرقم السري لـ ${x.name}؟`}
            confirmBody="استخدمه إذا نسيه السائق أو قُفل. يضع رقماً جديداً من تطبيقه، ويصله إشعار بالمسح." done="تم مسح الرقم السري"
            onClick={async () => { await api.post(`/v1/admin/drivers/${x.id}/pin-clear`); await d.reload(); }}>مسح الرقم السري</ActionButton>}
          {!x.pin.has_pin && x.verification_status === 'approved' && <ActionButton className="btn small" onClick={async () => {
            const pin = await askText(`رقم سري لـ ${x.name}`, { label: '4 أرقام يكتبها السائق بنفسه', type: 'password', minLength: 4, confirmText: 'حفظ',
              body: 'لسائق بلا هاتف ذكي: يكتب رقمه أمامك. من له التطبيق يضعه بنفسه من «حسابي».' });
            if (!pin) return;
            await api.put(`/v1/admin/drivers/${x.id}/pin`, { pin }); toast('تم حفظ الرقم السري'); await d.reload();
          }}>وضع رقم سري بحضوره</ActionButton>}
        </div>
      </div>}
      <div className="card">
        <div className="card-head"><h2><Car {...ic} />آخر الزيارات</h2></div>
        {!x.recent_visits.length ? <Empty /> : (
          <ul className="list">{x.recent_visits.map((v: any) => (
            <li key={v.id}><span className="grow">{fmtDateTime(v.occurred_at)} · {outcomeText(v.outcome)}{v.vehicle ? ` · ${v.vehicle}` : ''}{v.nationality ? ` · ${v.nationality}` : ''}{v.source !== 'online' ? ` · ${v.source === 'offline' ? 'بدون إنترنت' : 'إداري'}` : ''}</span>
              <span>{fmtPoints(v.points)}{v.cash_minor ? ` + ${fmtMoney(v.cash_minor)}` : ''}</span></li>
          ))}</ul>
        )}
      </div>
      {isOwner() && !isWorker(x.member_type) && <Adjustment driverId={x.id} pointsOnly={companion} onDone={d.reload} />}
    </div>
  );
}

const FOOD_REASON: Record<string, string> = { grant: 'وجبة زيارة', redeem: 'صُرف من المطبخ', extra: 'زيادة من المطبخ', expire: 'انتهى وقته', adjust: 'تعديل إداري', bonus: 'مكافأة' };

/** The person's food wallet, its movements, and a correction (owner/admin, with a reason, audited). */
function FoodWallet({ userId, name }: { userId: string; name: string }) {
  const f = useLoad(() => api.get(`/v1/admin/drivers/${userId}/food`), [userId]);
  useLive(api.live, ['food', 'config'], f.reload, { delay: 500 });
  const [kind, setKind] = useState('');
  const [qty, setQty] = useState('');
  const [why, setWhy] = useState('');
  const [where, setWhere] = useState<string[]>([]);
  if (!f.data) return f.error ? <ErrorBox error={f.error} /> : null;
  const { wallet, history } = f.data;
  const n = Number(latinNumber(qty));
  const valid = /^-?\d{1,2}$/.test(latinNumber(qty)) && n !== 0 && !!kind && why.trim().length >= 3;
  return (
    <div className="card">
      <div className="card-head"><h2><UtensilsCrossed {...ic} />وجبة الزيارة</h2>
        {wallet.valid_until && <span className="chip">صالحة حتى {fmtDateTime(wallet.valid_until)}</span>}</div>
      <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
        {wallet.kinds.map((k: any) => <span key={k.id} className={`badge ${k.available ? 's-active' : ''}`}>{k.name_ar}: {k.available}{k.extra_used ? ` (زيادة ${k.extra_used})` : ''}</span>)}
        {!wallet.kinds.length && <span className="muted small">لا توجد بنود طعام بعد.</span>}
      </div>
      {wallet.kinds.length > 0 && (
        <div className="toolbar" style={{ marginTop: 10 }}>
          <Field label="البند"><select value={kind} onChange={(e) => setKind(e.target.value)}><option value="">اختر</option>{wallet.kinds.map((k: any) => <option key={k.id} value={k.id}>{k.name_ar}</option>)}</select></Field>
          <Field label="العدد (سالب للخصم)"><input inputMode="numeric" style={{ width: 90 }} value={qty} onChange={(e) => setQty(e.target.value)} /></Field>
          <Field label="السبب"><input value={why} maxLength={300} onChange={(e) => setWhy(e.target.value)} /></Field>
          <ActionButton disabled={!valid} confirm={`${n > 0 ? 'إضافة' : 'خصم'} ${Math.abs(n)} ${wallet.kinds.find((k: any) => k.id === kind)?.name_ar ?? ''} ${n > 0 ? 'إلى' : 'من'} ${name}؟`}
            done="تم تعديل الوجبة" onClick={async () => {
              await api.post(`/v1/admin/drivers/${userId}/food-adjust`, { food_kind_id: kind, qty: n, reason: why.trim(), ...(n > 0 ? { branch_ids: where } : {}) });
              setQty(''); setWhy(''); setWhere([]); await f.reload();
            }}>تعديل</ActionButton>
        </div>
      )}
      {wallet.kinds.length > 0 && n > 0 && <BranchPick value={where} onChange={setWhere} label="تُستلم في" hint="بدون اختيار = كل الفروع" />}
      {history.length > 0 && (
        <details style={{ marginTop: 8 }}>
          <summary className="muted">آخر الحركات</summary>
          <ul className="list">{history.map((e: any) => (
            <li key={e.id}><span className="grow">{e.kind} · {FOOD_REASON[e.reason] ?? e.reason}{e.note ? ` · ${e.note}` : ''}{e.receipt_no ? ` · إيصال ${e.receipt_no}` : ''}<div className="muted small">{fmtDateTime(e.created_at)}</div></span>
              <b className={e.qty > 0 ? 'pos' : 'neg'}>{e.qty > 0 ? '+' : '−'}{Math.abs(e.qty)}</b></li>
          ))}</ul>
        </details>
      )}
    </div>
  );
}

/** Owner and admins: give points (or cash, drivers only). Add-only; audited as giver, recipient, asset and amount. */
function Grant({ id, name, typeAr, pointsOnly, onDone }: { id: string; name: string; typeAr: string; pointsOnly: boolean; onDone: () => void }) {
  const [asset, setAsset] = useState<'POINTS' | 'EGP'>('POINTS');
  const [value, setValue] = useState('');
  const [note, setNote] = useState('');
  const [where, setWhere] = useState<string[]>([]);
  const branches = useBranches();
  const whereNames = whereText(branches.filter((b) => where.includes(b.id)).map((b) => b.name_ar));
  const [key, setKey] = useState(uuidv7); // renewed after each success, so a retry never pays twice but a new grant always counts
  const v = latinNumber(value);
  const valid = (asset === 'POINTS' ? /^\d{1,8}$/ : /^\d{1,6}(\.\d{1,2})?$/).test(v) && Number(v) > 0;
  const amount = !valid ? 0 : asset === 'EGP' ? toMinor(v) : Number(v);
  const what = fmtAsset(amount, asset);
  return (
    <div className="card">
      <div className="card-head"><h2><Gift {...ic} />{pointsOnly ? 'منح نقاط' : 'منح نقاط أو رصيد مالي'}</h2></div>
      <p className="muted small">تُضاف فوراً إلى حسابه ويصله إشعار، وتُسجَّل في سجل التدقيق باسمك.</p>
      <div className="toolbar">
        {!pointsOnly && <Field label="النوع"><select value={asset} onChange={(e) => setAsset(e.target.value as 'POINTS' | 'EGP')}><option value="POINTS">نقاط</option><option value="EGP">رصيد مالي (ج.م)</option></select></Field>}
        <Field label={asset === 'POINTS' ? 'عدد النقاط' : 'المبلغ بالجنيه'}><input inputMode={asset === 'POINTS' ? 'numeric' : 'decimal'} value={value} onChange={(e) => setValue(e.target.value)} /></Field>
        <Field label="ملاحظة (اختياري)"><input value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} /></Field>
        <ActionButton className="btn brand" disabled={!valid} confirm={`منح ${what} إلى ${name}؟`} confirmBody={`الممنوح: ${name} (${typeAr}) · ${asset === 'POINTS' ? 'نقاط' : 'رصيد مالي'}: ${what}${branches.length > 1 ? ` · يُستخدم في: ${whereNames}` : ''}`}
          onClick={async () => {
            await api.post(`/v1/admin/drivers/${id}/grants`, { asset, amount, note: note.trim() || undefined, branch_ids: where }, { 'Idempotency-Key': `${key}-${asset}-${amount}-${where.join(',')}` });
            toast(`تم منح ${what} إلى ${name}`); setKey(uuidv7()); setValue(''); setNote(''); setWhere([]); onDone();
          }}>منح</ActionButton>
      </div>
      <BranchPick value={where} onChange={setWhere} />
      {value !== '' && !valid && <p className="inline-error">{asset === 'POINTS' ? 'اكتب رقماً صحيحاً أكبر من صفر' : 'اكتب مبلغاً صحيحاً أكبر من صفر'}</p>}
    </div>
  );
}

/** Owner-only manual adjustment with a mandatory reason (T8); always audited and alerted. */
function Adjustment({ driverId, pointsOnly, onDone }: { driverId: string; pointsOnly: boolean; onDone: () => void }) {
  const [f, setF] = useState({ asset: 'POINTS', amount: '', reason: '', from: '' });
  const [where, setWhere] = useState<string[]>([]);
  const branches = useBranches();
  const minus = latinNumber(f.amount).trim().startsWith('-');
  const [key, setKey] = useState(uuidv7);
  const [error, setError] = useState<unknown>();
  return (
    <div className="card">
      <div className="card-head"><h2>تعديل يدوي للرصيد</h2><span className="chip red">المالك فقط</span></div>
      <p className="muted small">يُسجَّل في السجل المحاسبي وسجل التدقيق ويُنشئ تنبيهاً. استخدم قيمة سالبة للخصم.</p>
      <div className="toolbar">
        <Field label="النوع"><select value={f.asset} onChange={(e) => setF({ ...f, asset: e.target.value })}><option value="POINTS">نقاط</option>{!pointsOnly && <option value="EGP">نقدي (ج.م)</option>}</select></Field>
        <Field label="القيمة"><input inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Field>
        <Field label="السبب"><input value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} /></Field>
        <ActionButton disabled={!f.amount || f.reason.length < 5} confirm="تأكيد التعديل اليدوي؟" onClick={async () => {
          setError(undefined);
          const amount = f.asset === 'EGP' ? toMinor(f.amount) : Math.round(Number(f.amount));
          try {
            await api.post('/v1/admin/adjustments', { driver_id: driverId, asset: f.asset, amount, reason: f.reason, ...(amount > 0 ? { branch_ids: where } : { branch_id: f.from || null }) },
              { 'Idempotency-Key': `${key}-${f.asset}-${amount}` });
            toast('تم تنفيذ التعديل'); setKey(uuidv7()); setF({ ...f, amount: '', reason: '' }); setWhere([]); onDone();
          } catch (e) { setError(e); }
        }}>تنفيذ</ActionButton>
      </div>
      {minus ? branches.length > 1 && (
        <Field label="يُخصم من رصيد" hint="من أي فرع: يبدأ بما يخص فرعاً واحداً، وآخره ما يُستخدم في كل الفروع">
          <select value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })}>
            <option value="">أي فرع</option>{branches.map((b) => <option key={b.id} value={b.id}>{b.name_ar}</option>)}
          </select>
        </Field>
      ) : <BranchPick value={where} onChange={setWhere} />}

      <ErrorBox error={error} />
    </div>
  );
}

const MATCH = (m: boolean | null) => m === null ? null
  : <span className={`badge ${m ? 's-active' : 's-suspended'}`}>{m ? 'مطابق' : 'مختلف عما كتبه'}</span>;

/** What the photo of the license says (read automatically at registration), beside what the driver typed. */
function LicenseRead({ r }: { r: any }) {
  const differs = Object.values(r.matches).some((m) => m === false);
  return (
    <div className="card" data-testid="license-read">
      <div className="card-head"><h2><ScanText {...ic} />مقروء من صورة الرخصة</h2><span className="muted small">{fmtDateTime(r.read_at)}</span></div>
      {!r.readable ? <Notice kind="warn">لم تُقرأ الصورة كرخصة قيادة واضحة. راجع الصورة بنفسك.</Notice> : <>
        {differs && <Notice kind="warn">بعض ما كتبه يختلف عن الرخصة. راجع الصورة قبل القبول.</Notice>}
        {r.expired && <Notice kind="warn">الرخصة منتهية حسب الصورة.</Notice>}
        <dl className="kv">
          <dt>الاسم</dt><dd>{r.name ?? '—'} {MATCH(r.matches.name)}</dd>
          <dt>رقم الرخصة</dt><dd><span className="ltr">{r.license_no ?? '—'}</span> {MATCH(r.matches.license_no)}</dd>
          <dt>الرقم القومي</dt><dd><span className="ltr">{r.national_id ?? '—'}</span> {MATCH(r.matches.national_id)}</dd>
          <dt>نهاية الترخيص</dt><dd className="ltr">{r.expiry_date ?? '—'}</dd>
        </dl>
      </>}
      <p className="muted small" style={{ marginBottom: 0 }}>قراءة آلية للمساعدة فقط، وقد تخطئ. القرار للإدارة بعد مراجعة الصورة.</p>
    </div>
  );
}
