import { Fragment, useState } from 'react';
import { Building2, MapPin, Pencil, Phone, Plus } from 'lucide-react';
import { ActionButton, askText, Empty, ErrorBox, Field, fmtNum, ic, PageHead, Spinner, toast, useLive, useLoad } from '@tf/web-common';
import { api, type Branch } from '../lib';
import { BranchSettings } from './BranchSettings';
import { BranchRewards } from './BranchRewards';

/**
 * Branches of the rest (owner only). Each cashier and tablet works in one branch, and what they record belongs to it.
 * An admin can be tied to one branch from «الموظفون والأجهزة»: they then see and decide only that branch.
 */
export function Branches() {
  const list = useLoad(() => api.get<Branch[]>('/v1/admin/branches'));
  useLive(api.live, ['branches', 'staff'], () => list.reload());
  const blank = { name_ar: '', address: '', phone: '' };
  const [f, setF] = useState(blank);
  const [error, setError] = useState<unknown>();
  const [open, setOpen] = useState<string | null>(null);

  const edit = async (b: Branch, key: 'name_ar' | 'address' | 'phone', label: string) => {
    const v = await askText(`${label}: ${b.name_ar}`, { label, value: b[key] ?? '', confirmText: 'حفظ', minLength: key === 'name_ar' ? 2 : 0 });
    if (v === null || v === undefined) return;
    try { await api.patch(`/v1/admin/branches/${b.id}`, { [key]: key === 'name_ar' ? v : v.trim() || null }); toast('تم الحفظ'); await list.reload(); } catch (e) { setError(e); }
  };

  return (
    <div className="stack">
      <PageHead title="الفروع" sub="كل كاشير وجهاز يعمل في فرع واحد، وما يسجله يتبع فرعه. رصيد السائق في كل فرع منفصل." />
      <div className="card" data-testid="branch-form">
        <div className="card-head"><h2><Plus {...ic} />فرع جديد</h2></div>
        <div className="grid-2" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '.8rem' }}>
          <Field label="اسم الفرع"><input value={f.name_ar} onChange={(e) => setF({ ...f, name_ar: e.target.value })} placeholder="مثال: فرع الطور" /></Field>
          <Field label="العنوان (اختياري)"><input value={f.address} onChange={(e) => setF({ ...f, address: e.target.value })} /></Field>
          <Field label="هاتف الفرع (اختياري)"><input type="tel" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} /></Field>
        </div>
        <ActionButton disabled={f.name_ar.trim().length < 2} done="تمت إضافة الفرع" onClick={async () => {
          setError(undefined);
          try {
            await api.post('/v1/admin/branches', { name_ar: f.name_ar.trim(), ...(f.address.trim() ? { address: f.address.trim() } : {}), ...(f.phone.trim() ? { phone: f.phone.trim() } : {}) });
            setF(blank); await list.reload();
          } catch (e) { setError(e); throw e; }
        }}><Plus {...ic} />إضافة الفرع</ActionButton>
      </div>
      <ErrorBox error={error} />
      <div className="card">
        <div className="card-head"><h2><Building2 {...ic} />الفروع</h2></div>
        {list.loading && !list.data ? <Spinner /> : list.error ? <ErrorBox error={list.error} /> : !list.data?.length ? <Empty>لا توجد فروع</Empty> : (
          <div className="table-wrap"><table data-testid="branch-list">
            <thead><tr><th>الفرع</th><th>العنوان والهاتف</th><th className="num">كاشيرات</th><th className="num">مديرون</th><th className="num">أجهزة</th><th>الحالة</th><th /></tr></thead>
            <tbody>{list.data.map((b) => (
              <Fragment key={b.id}>
              <tr>
                <td><b>{b.name_ar}</b>{b.main && <div className="muted small">فيه كل ما سُجّل قبل الفروع</div>}</td>
                <td className="small">
                  {b.address && <div><MapPin {...ic} /> {b.address}</div>}
                  {b.phone && <div className="ltr" style={{ textAlign: 'end' }}><Phone {...ic} /> {b.phone}</div>}
                  {!b.address && !b.phone && <span className="muted">—</span>}
                </td>
                <td className="num">{fmtNum(b.cashiers)}</td><td className="num">{fmtNum(b.admins)}</td><td className="num">{fmtNum(b.devices)}</td>
                <td><span className={`chip ${b.active ? '' : 'red'}`}>{b.active ? 'يعمل' : 'موقوف'}</span></td>
                <td><div className="row" style={{ flexWrap: 'nowrap' }}>
                  <button type="button" className="btn small secondary" onClick={() => edit(b, 'name_ar', 'اسم الفرع')}><Pencil {...ic} />الاسم</button>
                  <button type="button" className="btn small secondary" onClick={() => edit(b, 'address', 'العنوان')}>العنوان</button>
                  <button type="button" className="btn small secondary" onClick={() => edit(b, 'phone', 'الهاتف')}>الهاتف</button>
                  <button type="button" className={`btn small ${open === b.id ? '' : 'secondary'}`} aria-expanded={open === b.id} onClick={() => setOpen(open === b.id ? null : b.id)}>الإعدادات</button>
                  <ActionButton className={`btn small ${b.active ? 'danger' : 'secondary'}`}
                    confirm={b.active ? `إيقاف «${b.name_ar}»؟` : undefined}
                    confirmBody="يتوقف كاشيرات هذا الفرع وأجهزته فوراً حتى تعيد تشغيله. لا يُحذف شيء من سجلاته."
                    done={b.active ? 'تم إيقاف الفرع' : 'عاد الفرع للعمل'}
                    onClick={async () => { await api.patch(`/v1/admin/branches/${b.id}`, { active: !b.active }); await list.reload(); }}>
                    {b.active ? 'إيقاف' : 'تشغيل'}</ActionButton>
                </div></td>
              </tr>
              {open === b.id && <tr><td colSpan={7}><div className="stack"><BranchSettings branchId={b.id} name={b.name_ar} /><BranchRewards branchId={b.id} /></div></td></tr>}
              </Fragment>
            ))}</tbody>
          </table></div>
        )}
      </div>
    </div>
  );
}
