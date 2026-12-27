import { Fragment, useState } from 'react';
import { Link } from 'react-router-dom';
import { Eye, Gift, History, Plus, Search, X } from 'lucide-react';
import {
  ActionButton, askConfirm, Empty, ErrorBox, Field, fmtAsset, fmtDateTime, fmtNum, ic, MEMBER_TYPE_AR, Notice, PageHead, Spinner, toast, toMinor, useLive, useLoad,
} from '@tf/web-common';
import { api, isOwner, latinNumber } from '../lib';

type Asset = 'POINTS' | 'EGP';
type Target = 'drivers' | 'types' | 'list' | 'top';
type Unit = 'day' | 'week' | 'month';

const TYPES = ['driver', 'security', 'photographer', 'trip_leader'] as const;
const UNIT_ONE: Record<Unit, string> = { day: 'يوم', week: 'أسبوع', month: 'شهر' };
const UNIT_MANY: Record<Unit, string> = { day: 'أيام', week: 'أسابيع', month: 'شهور' };
const STATE: Record<string, [string, string]> = { active: ['فعّالة', 's-active'], paused: ['متوقفة مؤقتاً', 's-pending'], ended: ['انتهت', ''] };

const typeName = (t: string) => (MEMBER_TYPE_AR as Record<string, string>)[t] ?? t;
export const everyText = (n: number | null, u: Unit | null) =>
  !n || !u ? 'مرة واحدة' : n === 1 ? `كل ${UNIT_ONE[u]}` : `كل ${fmtNum(n)} ${n <= 10 ? UNIT_MANY[u] : UNIT_ONE[u]}`;
function targetText(b: any): string {
  if (b.target === 'drivers') return 'كل السائقين';
  if (b.target === 'types') return b.member_types.map(typeName).join('، ');
  if (b.target === 'top') return `أول ${fmtNum(b.top_n)} في ترتيب الوصول مع وفد`;
  const names: string[] = b.driver_names ?? [];
  return names.length <= 3 ? names.join('، ') : `${names.slice(0, 3).join('، ')} و${fmtNum(names.length - 3)} آخرين`;
}
const toIso = (local: string) => (local ? new Date(local).toISOString() : null);

/** Bonuses from the administration: to one person or a group, once or every N days / weeks / months. */
export function Bonuses() {
  const owner = isOwner();
  const [status, setStatus] = useState('');
  const list = useLoad(() => api.get<any[]>(`/v1/admin/bonuses${status ? `?status=${status}` : ''}`), [status]);
  useLive(api.live, ['bonuses'], list.reload);
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div className="stack">
      <PageHead title="المكافآت" sub="مكافأة من الإدارة لشخص بعينه أو لمجموعة، تُصرف مرة واحدة أو بشكل دوري. تضاف إلى رصيد كل شخص ويصله إشعار بها." />
      {owner ? <BonusForm onSaved={list.reload} /> : <Notice kind="info">إضافة المكافآت وإيقافها للمالك فقط. يمكنك متابعتها هنا.</Notice>}
      <div className="card">
        <div className="card-head"><h2><Gift {...ic} />المكافآت</h2>
          <select aria-label="الحالة" value={status} onChange={(e) => setStatus(e.target.value)} style={{ width: 'auto' }}>
            <option value="">الكل</option><option value="active">فعّالة</option><option value="paused">متوقفة مؤقتاً</option><option value="ended">انتهت</option>
          </select>
        </div>
        <ErrorBox error={list.error} />
        {list.loading && !list.data ? <Spinner /> : !list.data?.length ? <Empty icon={<Gift {...ic} />}>لا توجد مكافآت بعد</Empty> : (
          <div className="table-wrap"><table data-testid="bonus-list">
            <thead><tr><th>المكافأة</th><th>لمن</th><th className="num">لكل شخص</th><th>التكرار</th><th>الصرف القادم</th><th className="num">ما صُرف</th><th>الحالة</th><th /></tr></thead>
            <tbody>{list.data.map((b) => (<Fragment key={b.id}>
              <tr>
                <td><b>{b.title}</b><div className="muted small">{b.created_by_name} · {fmtDateTime(b.created_at)}</div></td>
                <td>{targetText(b)}</td>
                <td className="num"><b>{fmtAsset(Number(b.amount), b.asset)}</b></td>
                <td>{everyText(b.every_n, b.every_unit)}{b.only_visited && <div className="muted small">لمن وصل في الفترة فقط</div>}{b.ends_at && <div className="muted small">حتى {fmtDateTime(b.ends_at)}</div>}</td>
                <td>{b.next_run_at ? fmtDateTime(b.next_run_at) : '—'}</td>
                <td className="num">{fmtAsset(Number(b.paid_total), b.asset)}<div className="muted small">{fmtNum(b.runs)} مرة{b.last_run ? ` · آخرها لـ ${fmtNum(b.last_run.recipients)} شخص` : ''}</div></td>
                <td><span className={`badge ${STATE[b.status]?.[1] ?? ''}`}>{STATE[b.status]?.[0] ?? b.status}</span></td>
                <td><div className="row" style={{ flexWrap: 'nowrap' }}>
                  <button className="btn small ghost" onClick={() => setOpen(open === b.id ? null : b.id)}><History {...ic} />السجل</button>
                  {owner && b.status === 'active' && b.every_n && <ActionButton className="btn small" onClick={async () => { await api.post(`/v1/admin/bonuses/${b.id}/pause`); toast('تم الإيقاف المؤقت'); await list.reload(); }}>إيقاف مؤقت</ActionButton>}
                  {owner && b.status === 'paused' && <ActionButton className="btn small" onClick={async () => { await api.post(`/v1/admin/bonuses/${b.id}/resume`); toast('تم الاستئناف'); await list.reload(); }}>استئناف</ActionButton>}
                  {owner && b.status !== 'ended' && <ActionButton className="btn small danger" confirm={`إنهاء «${b.title}»؟`} confirmBody="لن تُصرف بعد الآن. ما صُرف قبل ذلك يبقى في أرصدة أصحابه."
                    onClick={async () => { await api.post(`/v1/admin/bonuses/${b.id}/end`); toast('تم إنهاء المكافأة'); await list.reload(); }}>إنهاء</ActionButton>}
                </div></td>
              </tr>
              {open === b.id && <tr><td colSpan={8}><Runs id={b.id} asset={b.asset} /></td></tr>}
            </Fragment>))}</tbody>
          </table></div>
        )}
      </div>
    </div>
  );
}

function Runs({ id, asset }: { id: string; asset: Asset }) {
  const r = useLoad(() => api.get<any[]>(`/v1/admin/bonuses/${id}/runs`), [id]);
  if (r.loading && !r.data) return <Spinner />;
  if (!r.data?.length) return <p className="muted small" style={{ margin: 0 }}>لم تُصرف بعد.</p>;
  return (
    <ul className="list">{r.data.map((x) => (
      <li key={x.id}><div className="grow">
        <div className="li-title">{fmtDateTime(x.created_at)} · {fmtNum(x.recipients)} شخص · {fmtAsset(Number(x.total), asset)}</div>
        <div className="li-sub">{x.people.length ? x.people.map((p: any, i: number) => <span key={p.driver_id}>{i ? '، ' : ''}<Link to={`/drivers/${p.driver_id}`}>{p.name}</Link></span>) : 'لم يستحقها أحد في هذه المرة'}</div>
      </div></li>
    ))}</ul>
  );
}

function BonusForm({ onSaved }: { onSaved: () => unknown }) {
  const blank = { title: '', asset: 'EGP' as Asset, amount: '', target: 'drivers' as Target, types: ['driver'] as string[], people: [] as { id: string; name: string }[],
    top: '3', repeat: false, every: '1', unit: 'month' as Unit, starts: '', ends: '', onlyVisited: false };
  const [f, setF] = useState(blank);
  const [q, setQ] = useState('');
  const [found, setFound] = useState<any[] | null>(null);
  const [preview, setPreview] = useState<{ recipients: number; total: number; names: string[] } | null>(null);
  const [error, setError] = useState<unknown>();
  const set = (p: Partial<typeof f>) => { setF({ ...f, ...p }); setPreview(null); };

  const n = latinNumber(f.amount);
  const amount = !/^\d+(\.\d{1,2})?$/.test(n) ? 0 : f.asset === 'EGP' ? toMinor(n) : n.includes('.') ? 0 : Number(n);
  const body = () => ({
    title: f.title.trim(), asset: f.asset, amount, target: f.target,
    ...(f.target === 'types' ? { member_types: f.asset === 'EGP' ? f.types.filter((t) => t === 'driver') : f.types } : {}),
    ...(f.target === 'list' ? { driver_ids: f.people.map((p) => p.id) } : {}),
    ...(f.target === 'top' ? { top_n: Number(latinNumber(f.top)) || 0 } : {}),
    ...(f.repeat ? { every_n: Number(latinNumber(f.every)) || 0, every_unit: f.unit, only_visited: f.onlyVisited, ends_at: toIso(f.ends) } : {}),
    starts_at: toIso(f.starts),
  });
  const ready = f.title.trim().length >= 2 && amount > 0 && (f.target !== 'list' || f.people.length > 0) && (f.target !== 'types' || body().member_types!.length > 0);

  const search = async () => {
    if (!q.trim()) return;
    setFound((await api.get<any[]>(`/v1/admin/drivers?status=approved&q=${encodeURIComponent(q.trim())}`)).filter((d) => d.member_type !== 'worker').slice(0, 10));
  };
  const save = async () => {
    setError(undefined);
    try {
      const p = await api.post<{ recipients: number; total: number }>('/v1/admin/bonuses/preview', body());
      const now = !f.starts || new Date(f.starts) <= new Date();
      const ok = await askConfirm(`حفظ مكافأة «${f.title.trim()}»؟`, {
        confirmText: now ? 'حفظ وصرف الآن' : 'حفظ',
        body: <div data-testid="bonus-confirm">{fmtAsset(amount, f.asset)} لكل شخص · {everyText(f.repeat ? Number(latinNumber(f.every)) : null, f.repeat ? f.unit : null)}<br />
          {now ? `تُصرف الآن لـ ${fmtNum(p.recipients)} شخص بإجمالي ${fmtAsset(p.total, f.asset)}.` : `أول صرف: ${fmtDateTime(toIso(f.starts)!)}. لو صُرفت الآن لاستحقها ${fmtNum(p.recipients)} شخص.`}</div>,
      });
      if (!ok) return;
      const b = await api.post<any>('/v1/admin/bonuses', body());
      toast(b.runs ? `تم صرف «${b.title}» لـ ${fmtNum(b.last_run?.recipients ?? 0)} شخص` : `تم حفظ «${b.title}»`);
      setF(blank); setPreview(null); setFound(null); setQ('');
      await onSaved();
    } catch (e) { setError(e); }
  };

  return (
    <div className="card stack" data-testid="bonus-form">
      <div className="card-head" style={{ margin: 0 }}><h2><Plus {...ic} />مكافأة جديدة</h2></div>
      <div className="grid-2" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 260px), 1fr))" }}>
        <Field label="عنوان المكافأة (يظهر للسائق)"><input value={f.title} onChange={(e) => set({ title: e.target.value })} placeholder="مثلاً: سائق الشهر" /></Field>
        <div className="field"><span className="field-label">النوع</span>
          <div className="seg" style={{ display: 'flex' }}>
            <button type="button" style={{ flex: 1 }} className={f.asset === 'EGP' ? 'on' : ''} onClick={() => set({ asset: 'EGP', amount: '' })}>مال</button>
            <button type="button" style={{ flex: 1 }} className={f.asset === 'POINTS' ? 'on' : ''} onClick={() => set({ asset: 'POINTS', amount: '' })}>نقاط</button>
          </div></div>
        <Field label={f.asset === 'EGP' ? 'المبلغ لكل شخص (ج.م)' : 'النقاط لكل شخص'}><input inputMode={f.asset === 'EGP' ? 'decimal' : 'numeric'} value={f.amount} onChange={(e) => set({ amount: e.target.value })} /></Field>
        <Field label="لمن"><select value={f.target} onChange={(e) => set({ target: e.target.value as Target })}>
          <option value="drivers">كل السائقين</option><option value="types">حسب نوع الحساب</option><option value="list">أشخاص بأسمائهم</option><option value="top">أوائل ترتيب الوصول مع وفد</option>
        </select></Field>
      </div>

      {f.target === 'types' && (
        <div className="row" style={{ flexWrap: 'wrap', gap: 12 }}>
          {TYPES.map((t) => {
            const off = f.asset === 'EGP' && t !== 'driver';
            return <label key={t} className="check"><input type="checkbox" disabled={off} checked={!off && f.types.includes(t)}
              onChange={(e) => set({ types: e.target.checked ? [...f.types, t] : f.types.filter((x) => x !== t) })} /> {typeName(t)}</label>;
          })}
          {f.asset === 'EGP' && <span className="muted small">المرافقون لهم نقاط فقط، فالمال للسائقين.</span>}
        </div>
      )}
      {f.target === 'list' && (
        <div className="stack" style={{ gap: 8 }}>
          <form className="row" onSubmit={(e) => { e.preventDefault(); void search(); }}>
            <input className="grow" aria-label="بحث بالاسم أو الهاتف أو اللوحة" value={q} onChange={(e) => setQ(e.target.value)} placeholder="ابحث بالاسم أو الهاتف أو اللوحة" />
            <button className="btn"><Search {...ic} />بحث</button>
          </form>
          {found && (found.length ? <ul className="list">{found.map((d) => (
            <li key={d.id}><div className="grow"><div className="li-title">{d.name}</div><div className="li-sub">{typeName(d.member_type)}{d.plate ? ` · ${d.plate}` : ''}</div></div>
              <button className="btn small" disabled={f.people.some((p) => p.id === d.id) || (f.asset === 'EGP' && d.member_type !== 'driver')}
                onClick={() => set({ people: [...f.people, { id: d.id, name: d.name }] })}>إضافة</button></li>
          ))}</ul> : <p className="muted small" style={{ margin: 0 }}>لا يوجد حساب مفعّل بهذا البحث.</p>)}
          {f.people.length > 0 && <div className="row" style={{ flexWrap: 'wrap', gap: 6 }} data-testid="bonus-people">
            {f.people.map((p) => <span key={p.id} className="chip">{p.name}<button type="button" className="btn ghost small icon-only" aria-label={`حذف ${p.name}`} onClick={() => set({ people: f.people.filter((x) => x.id !== p.id) })}><X {...ic} /></button></span>)}
          </div>}
        </div>
      )}
      {f.target === 'top' && (
        <div className="grid-2" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 260px), 1fr))" }}>
          <Field label="عدد الأوائل" hint={f.repeat ? 'حسب عدد مرات الوصول مع وفد في الفترة منذ آخر صرف' : 'حسب عدد مرات الوصول مع وفد هذا الشهر حتى الآن'}>
            <input inputMode="numeric" value={f.top} onChange={(e) => set({ top: e.target.value })} /></Field>
        </div>
      )}

      <div className="field"><span className="field-label">التكرار</span>
        <div className="seg" style={{ display: 'flex', maxWidth: 360 }}>
          <button type="button" style={{ flex: 1 }} className={!f.repeat ? 'on' : ''} onClick={() => set({ repeat: false, ends: '', onlyVisited: false })}>مرة واحدة</button>
          <button type="button" style={{ flex: 1 }} className={f.repeat ? 'on' : ''} onClick={() => set({ repeat: true })}>دورية</button>
        </div></div>
      <div className="grid-2" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 260px), 1fr))" }}>
        {f.repeat && <div className="field"><span className="field-label">تتكرر كل</span>
          <div className="row" style={{ flexWrap: 'nowrap' }}>
            <input aria-label="عدد" inputMode="numeric" value={f.every} onChange={(e) => set({ every: e.target.value })} style={{ width: 90 }} />
            <select aria-label="الوحدة" value={f.unit} onChange={(e) => set({ unit: e.target.value as Unit })}><option value="day">يوم</option><option value="week">أسبوع</option><option value="month">شهر</option></select>
          </div></div>}
        <Field label={f.repeat ? 'أول صرف (فارغ = الآن)' : 'موعد الصرف (فارغ = الآن)'}><input type="datetime-local" value={f.starts} onChange={(e) => set({ starts: e.target.value })} /></Field>
        {f.repeat && <Field label="تنتهي في (اختياري)"><input type="datetime-local" value={f.ends} onChange={(e) => set({ ends: e.target.value })} /></Field>}
      </div>
      {f.repeat && <label className="check"><input type="checkbox" checked={f.onlyVisited} onChange={(e) => set({ onlyVisited: e.target.checked })} /> فقط لمن وصل الاستراحة في الفترة منذ آخر صرف</label>}

      <ErrorBox error={error} />
      {preview && <Notice kind="info">لو صُرفت الآن: {fmtNum(preview.recipients)} شخص بإجمالي {fmtAsset(preview.total, f.asset)}{preview.names.length ? ` (${preview.names.join('، ')}${preview.recipients > preview.names.length ? '، …' : ''})` : ''}</Notice>}
      <div className="row">
        <ActionButton className="btn ghost" disabled={!ready} onClick={async () => { setError(undefined); try { setPreview(await api.post('/v1/admin/bonuses/preview', body())); } catch (e) { setError(e); } }}><Eye {...ic} />معاينة من يستحقها</ActionButton>
        <ActionButton className="btn brand" disabled={!ready} onClick={save}><Gift {...ic} />حفظ المكافأة</ActionButton>
      </div>
    </div>
  );
}
