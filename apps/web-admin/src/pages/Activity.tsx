import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Coins, Footprints, Gift, Medal, Package, Receipt, Trophy, Users, UsersRound, X, UtensilsCrossed } from 'lucide-react';
import {
  Badge, Empty, ErrorBox, Field, fmtAsset, fmtDateTime, fmtMoney, fmtNum, fmtPoints, ic, MEMBER_TYPE_AR, MEMBER_TYPES, outcomeText,
  PageHead, Spinner, statusText, useLive, useLoad,
} from '@tf/web-common';
import { BranchFilter } from '../BranchPick';
import { api } from '../lib';

/** Filters live in the address, so a filtered view survives a reload and can be shared. */
export function useParams() {
  const [sp, setSp] = useSearchParams();
  const get = (k: string, d = '') => sp.get(k) ?? d;
  const set = (changes: Record<string, string | undefined>) => setSp((prev) => {
    const n = new URLSearchParams(prev);
    for (const [k, v] of Object.entries(changes)) { if (v) n.set(k, v); else n.delete(k); }
    return n;
  }, { replace: true });
  return { sp, get, set };
}
export type P = ReturnType<typeof useParams>;

const cairoDay = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(d);
const shift = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);
const PRESETS: [string, string][] = [['today', 'اليوم'], ['yesterday', 'أمس'], ['week', 'آخر ٧ أيام'], ['month', 'هذا الشهر'], ['last_month', 'الشهر الماضي'], ['all', 'الكل'], ['custom', 'فترة محددة']];

/** The period as API bounds: local date, or date and time ("2026-12-15T18:00"). */
export function periodOf(p: P, def = 'week'): { from?: string; to?: string } {
  const today = cairoDay(new Date());
  switch (p.get('period', def)) {
    case 'today': return { from: today, to: today };
    case 'yesterday': return { from: shift(today, -1), to: shift(today, -1) };
    case 'week': return { from: shift(today, -6), to: today };
    case 'month': return { from: `${today.slice(0, 8)}01`, to: today };
    case 'last_month': {
      const first = `${today.slice(0, 8)}01`;
      const end = shift(first, -1);
      return { from: `${end.slice(0, 8)}01`, to: end };
    }
    case 'custom': {
      const at = (d: string, t: string) => (d ? (t ? `${d}T${t}` : d) : undefined);
      return { from: at(p.get('from'), p.get('from_time')), to: at(p.get('to'), p.get('to_time')) };
    }
    default: return {};
  }
}

export const query = (o: Record<string, string | undefined>) => new URLSearchParams(Object.entries(o).filter((e): e is [string, string] => !!e[1])).toString();

/** `branch`: with a «الفرع» choice (all branches by default) for reports that cover every branch. */
export function PeriodBar({ p, def = 'week', branch = false }: { p: P; def?: string; branch?: boolean }) {
  const period = p.get('period', def);
  return (
    <div className="card stack" style={{ gap: '.7rem' }}>
      <div className="seg" style={{ flexWrap: 'wrap' }}>
        {PRESETS.map(([k, label]) => <button key={k} className={period === k ? 'on' : ''} onClick={() => p.set({ period: k === def ? undefined : k })}>{label}</button>)}
      </div>
      {branch && <div className="toolbar" style={{ margin: 0 }}><BranchFilter p={p} /></div>}
      {period === 'custom' && (
        <div className="toolbar" style={{ margin: 0 }}>
          <Field label="من يوم"><input type="date" value={p.get('from')} onChange={(e) => p.set({ from: e.target.value })} /></Field>
          <Field label="من الساعة (اختياري)"><input type="time" value={p.get('from_time')} onChange={(e) => p.set({ from_time: e.target.value })} /></Field>
          <Field label="إلى يوم"><input type="date" value={p.get('to')} onChange={(e) => p.set({ to: e.target.value })} /></Field>
          <Field label="إلى الساعة (اختياري)"><input type="time" value={p.get('to_time')} onChange={(e) => p.set({ to_time: e.target.value })} /></Field>
        </div>
      )}
    </div>
  );
}

/** Search box that updates the address after a short pause. */
function SearchField({ p, label }: { p: P; label: string }) {
  const [v, setV] = useState(p.get('q'));
  useEffect(() => { const t = setTimeout(() => { if (v !== p.get('q')) p.set({ q: v.trim() || undefined }); }, 400); return () => clearTimeout(t); }, [v]);
  return <Field label={label}><input type="search" value={v} onChange={(e) => setV(e.target.value)} placeholder="اكتب للبحث" /></Field>;
}

export function Select({ p, k, label, options, all = 'الكل' }: { p: P; k: string; label: string; options: [string, string][]; all?: string | null }) {
  return (
    <Field label={label}>
      <select value={p.get(k)} onChange={(e) => p.set({ [k]: e.target.value || undefined })}>
        {all !== null && <option value="">{all}</option>}
        {options.map(([v, t]) => <option key={v} value={v}>{t}</option>)}
      </select>
    </Field>
  );
}

/** Filter box: open on a computer, folded on a phone so the numbers show first. */
export function Filters({ p, children }: { p: P; children: ReactNode }) {
  const active = [...p.sp.keys()].filter((k) => !KEEP.includes(k) && k !== 'limit').length;
  return (
    <details className="card" open={typeof window === 'undefined' || window.innerWidth >= 900}>
      <summary style={{ cursor: 'pointer', fontWeight: 800 }}>الفلاتر{active ? ` (${fmtNum(active)} مفعّل)` : ''}</summary>
      <div className="toolbar" style={{ margin: '.8rem 0 0' }}>{children}</div>
    </details>
  );
}

export function Kpi({ icon, v, k, on, onClick }: { icon: ReactNode; v: ReactNode; k: string; on?: boolean; onClick?: () => void }) {
  const body = <><span className="ic">{icon}</span><span><span className="v">{v}</span><span className="k">{k}</span></span></>;
  return onClick
    ? <button type="button" aria-pressed={!!on} className="card stat" style={{ cursor: 'pointer', font: 'inherit', textAlign: 'start', border: `2px solid ${on ? 'var(--navy)' : 'transparent'}` }} onClick={onClick}>{body}</button>
    : <div className="card stat">{body}</div>;
}

function useLists() {
  const vehicles = useLoad(() => api.get('/v1/admin/vehicle-classes'));
  const nationalities = useLoad(() => api.get('/v1/admin/nationalities'));
  const staff = useLoad(() => api.get('/v1/admin/staff'));
  const items = useLoad(() => api.get('/v1/admin/catalog-items'));
  useLive(api.live, ['config', 'staff'], () => Promise.all([vehicles.reload(), nationalities.reload(), staff.reload(), items.reload()]));
  return {
    vehicles: (vehicles.data ?? []).filter((v: any) => v.member_type === 'driver').map((v: any): [string, string] => [v.id, v.name_ar]),
    nationalities: (nationalities.data ?? []).map((n: any): [string, string] => [n.id, n.name_ar]),
    cashiers: (staff.data ?? []).filter((s: any) => s.role === 'scanner').map((s: any): [string, string] => [s.id, s.name]),
    items: (items.data ?? []).map((i: any): [string, string] => [i.id, i.name_ar]),
    categories: [...new Set<string>((items.data ?? []).map((i: any) => i.category))].map((c): [string, string] => [c, c]),
  };
}

const TABS: [string, string][] = [['visits', 'الزيارات'], ['sales', 'المبيعات'], ['rank', 'ترتيب السائقين']];
const KEEP = ['tab', 'period', 'from', 'to', 'from_time', 'to_time', 'branch_id'];

export function Activity() {
  const p = useParams();
  const tab = p.get('tab', 'visits');
  const lists = useLists();
  const extra = [...p.sp.keys()].filter((k) => !KEEP.includes(k) && !(tab === 'rank' && k === 'kind'));
  const clear = () => p.set(Object.fromEntries(extra.map((k) => [k, undefined])));
  return (
    <div className="stack">
      <PageHead title="الزيارات والمبيعات" sub="اختر الفترة ثم صفِّ النتائج. الأرقام في الأعلى تُحسب على كل النتائج المطابقة، وليس على الصفوف الظاهرة فقط">
        <div className="seg">
          {TABS.map(([k, label]) => <button key={k} className={tab === k ? 'on' : ''} onClick={() => p.set({ tab: k === 'visits' ? undefined : k, ...Object.fromEntries([...p.sp.keys()].filter((x) => !KEEP.includes(x)).map((x) => [x, undefined])) })}>{label}</button>)}
        </div>
      </PageHead>
      <PeriodBar p={p} branch />
      {extra.length > 0 && tab !== 'rank' && <div><button className="btn small ghost" onClick={clear}><X {...ic} />مسح الفلاتر ({fmtNum(extra.length)})</button></div>}
      {tab === 'visits' && <Visits p={p} lists={lists} />}
      {tab === 'sales' && <Sales p={p} lists={lists} />}
      {tab === 'rank' && <Rank p={p} />}
    </div>
  );
}

type Lists = ReturnType<typeof useLists>;

function Visits({ p, lists }: { p: P; lists: Lists }) {
  const per = periodOf(p);
  const f = { ...per, kind: p.get('kind'), vehicle_class_id: p.get('vehicle'), nationality_id: p.get('nationality'), scanner_id: p.get('cashier'),
    member_type: p.get('member'), source: p.get('source'), q: p.get('q'), branch_id: p.get('branch_id') };
  const q = query(f);
  const limit = p.get('limit', '100');
  const sum = useLoad(() => api.get(`/v1/admin/reports/visits?${q}`), [q]);
  const rows = useLoad(() => api.get(`/v1/admin/visits?${query({ ...f, limit })}`), [q, limit]);
  useLive(api.live, ['visits'], () => Promise.all([sum.reload(), rows.reload()]), { delay: 800 });
  const s = sum.data;
  const kind = p.get('kind');
  const pick = (k: string) => p.set({ kind: kind === k ? undefined : k });
  return (
    <>
      <Filters p={p}>
          <Select p={p} k="kind" label="نوع الوصول" options={[['with_passengers', 'مع وفد (نقاط + نقدي)'], ['alone', 'وحده (نقاط فقط)'], ['none', 'بدون مكافأة']]} />
          <Select p={p} k="vehicle" label="المركبة" options={lists.vehicles} />
          <Select p={p} k="nationality" label="جنسية الوفد" options={lists.nationalities} />
          <Select p={p} k="member" label="الشخص" options={[['driver', 'السائقون'], ['companion', 'كل المرافقين'], ...MEMBER_TYPES.filter((t) => t !== 'driver').map((t): [string, string] => [t, MEMBER_TYPE_AR[t]])]} />
          <Select p={p} k="cashier" label="الكاشير" options={lists.cashiers} />
          <Select p={p} k="source" label="طريقة التسجيل" options={[['online', 'مباشر'], ['offline', 'بدون إنترنت'], ['admin', 'إداري']]} />
          <SearchField p={p} label="بحث بالاسم أو اللوحة أو الهاتف" />
      </Filters>
      <ErrorBox error={sum.error} />
      {s && (
        <div className="stats" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(min(46%, 250px), 1fr))' }}>
          <Kpi icon={<Footprints {...ic} />} v={fmtNum(s.total)} k="كل الزيارات" on={!kind} onClick={() => p.set({ kind: undefined })} />
          <Kpi icon={<UsersRound {...ic} />} v={fmtNum(s.with_passengers)} k="وصل ومعه وفد" on={kind === 'with_passengers'} onClick={() => pick('with_passengers')} />
          <Kpi icon={<Users {...ic} />} v={fmtNum(s.alone)} k="وصل وحده" on={kind === 'alone'} onClick={() => pick('alone')} />
          <Kpi icon={<X {...ic} />} v={fmtNum(s.no_reward)} k="بدون مكافأة" on={kind === 'none'} onClick={() => pick('none')} />
          <Kpi icon={<Gift {...ic} />} v={fmtPoints(s.points)} k={`نقاط ممنوحة · ${fmtNum(s.members)} شخص`} />
          <Kpi icon={<Coins {...ic} />} v={fmtMoney(s.cash_minor)} k="نقدي ممنوح" />
        </div>
      )}
      {s && s.by_group.length > 0 && (
        <div className="card">
          <h2>العدد حسب المركبة والجنسية</h2>
          <p className="muted small" style={{ marginTop: 0 }}>اضغط على أي صف لعرض زياراته فقط.</p>
          <div className="table-wrap"><table>
            <thead><tr><th>المركبة</th><th>الوفد</th><th className="num">العدد</th><th className="num">النقاط</th><th className="num">النقدي</th></tr></thead>
            <tbody>{s.by_group.map((g: any) => {
              const companion = g.member_type !== 'driver';
              const none = g.no_reward === g.total;
              const group = companion ? '—' : g.nationality ?? (g.with_passengers ? 'بلا جنسية' : none ? '—' : 'وحده');
              return (
                <tr key={`${g.member_type}:${g.vehicle_class_id}:${g.nationality_id}`} style={{ cursor: 'pointer' }} onClick={() => p.set(companion
                  ? { member: g.member_type, kind: none ? 'none' : undefined }
                  : {
                    vehicle: g.vehicle_class_id ?? undefined, nationality: g.nationality_id ?? undefined,
                    kind: g.nationality_id ? 'with_passengers' : g.alone === g.total ? 'alone' : none ? 'none' : undefined,
                  })}>
                  <td><b>{companion ? `مرافق: ${MEMBER_TYPE_AR[g.member_type as 'driver']}` : g.vehicle ?? 'بدون مكافأة'}</b></td><td>{group}</td>
                  <td className="num"><b>{fmtNum(g.total)}</b></td><td className="num">{fmtNum(g.points)}</td><td className="num">{g.cash_minor ? fmtMoney(g.cash_minor) : '—'}</td>
                </tr>
              );
            })}</tbody>
          </table></div>
        </div>
      )}
      <div className="card">
        <h2>الزيارات</h2>
        <ErrorBox error={rows.error} />
        {rows.loading && !rows.data ? <Spinner /> : !rows.data?.length ? <Empty>لا توجد زيارات بهذه الفلاتر</Empty> : (
          <>
            <div className="table-wrap"><table>
              <thead><tr><th>الوقت</th><th>الشخص</th><th>الكاشير</th><th>النوع</th><th>المركبة والجنسية</th><th className="num">النقاط</th><th className="num">النقدي</th><th>التسجيل</th></tr></thead>
              <tbody>{rows.data.map((v: any) => (
                <tr key={v.id}>
                  <td>{fmtDateTime(v.occurred_at)}</td>
                  <td><Link to={`/drivers/${v.driver_id}`}>{v.driver_name}</Link><div className="muted small">{v.member_type !== 'driver' ? MEMBER_TYPE_AR[v.member_type as 'driver'] : v.plate}</div></td>
                  <td>{v.scanner_name}</td>
                  <td>{v.outcome === 'POINTS_AND_CASH' ? <span className="chip red">مع وفد</span> : v.outcome === 'POINTS' ? <span className="chip">وحده</span> : outcomeText(v.outcome)}{v.has_evidence ? ' 📷' : ''}{v.manual ? <span className="chip" title="سائق بدون هاتف أو كارت: بحث برقم هاتفه">بدون هاتف</span> : null}</td>
                  <td>{[v.vehicle, v.nationality].filter(Boolean).join(' · ') || '—'}</td>
                  <td className="num">{fmtNum(v.points)}{v.reduced_points > 0 && <div className="small" style={{ color: 'var(--warn)' }}>خُفّض {fmtNum(v.reduced_points)}</div>}</td>
                  <td className="num">{v.cash_minor ? fmtMoney(v.cash_minor) : '—'}{Number(v.reduced_cash_minor) > 0 && <div className="small" style={{ color: 'var(--warn)' }}>خُفّض {fmtMoney(v.reduced_cash_minor)}</div>}</td>
                  <td>{v.source === 'offline' ? 'بدون إنترنت' : v.source === 'admin' ? 'إداري' : 'مباشر'}</td>
                </tr>
              ))}</tbody>
            </table></div>
            <MoreRows p={p} shown={rows.data.length} total={s?.total} />
          </>
        )}
      </div>
    </>
  );
}

function MoreRows({ p, shown, total }: { p: P; shown: number; total?: number }) {
  if (total === undefined || shown >= total) return null;
  return (
    <p className="muted small row between">
      <span>يظهر أحدث {fmtNum(shown)} من {fmtNum(total)}</span>
      {shown < 500 && <button className="btn small ghost" onClick={() => p.set({ limit: '500' })}>عرض حتى ٥٠٠</button>}
    </p>
  );
}

function Sales({ p, lists }: { p: P; lists: Lists }) {
  const per = periodOf(p);
  const status = p.get('status', 'paid');
  const f = { ...per, status: status === 'all' ? undefined : status, pay_asset: p.get('asset'), item_id: p.get('item'), category: p.get('category'),
    station: p.get('station'), scanner_id: p.get('cashier'), q: p.get('q'), food: p.get('food'), branch_id: p.get('branch_id') };
  const q = query(f);
  const limit = p.get('limit', '100');
  const sum = useLoad(() => api.get(`/v1/admin/reports/sales?${q}`), [q]);
  const rows = useLoad(() => api.get(`/v1/admin/orders?${query({ ...f, limit })}`), [q, limit]);
  useLive(api.live, ['orders'], () => Promise.all([sum.reload(), rows.reload()]), { delay: 800 });
  const s = sum.data;
  // From the item lines, so an item or category filter counts only those items, not whole receipts.
  const lines = useMemo(() => (s?.items ?? []).reduce((t: any, i: any) => ({ qty: t.qty + i.qty, points: t.points + Number(i.points), cash: t.cash + Number(i.cash_minor) }), { qty: 0, points: 0, cash: 0 }), [s]);
  return (
    <>
      <Filters p={p}>
          <Field label="الحالة">
            <select value={status} onChange={(e) => p.set({ status: e.target.value === 'paid' ? undefined : e.target.value })}>
              {['paid', 'pending_confirmation', 'cancelled', 'expired'].map((x) => <option key={x} value={x}>{statusText(x)}</option>)}
              <option value="all">الكل</option>
            </select>
          </Field>
          <Select p={p} k="item" label="الصنف" options={lists.items} all="كل الأصناف" />
          <Select p={p} k="category" label="القسم" options={lists.categories} all="كل الأقسام" />
          <Select p={p} k="asset" label="الدفع" options={[['FOOD', 'من وجبة الزيارة'], ['POINTS', 'بالنقاط'], ['EGP', 'بالرصيد النقدي']]} />
          <Select p={p} k="food" label="الوجبات" options={[['meal', 'من الوجبة فقط'], ['extra', 'فيها زيادة']]} />
          <Select p={p} k="station" label="المكان" options={[['gate', 'موظف الإكرامية'], ['kitchen', 'الطعام والمشروبات معاً'], ['food', 'كاشير الطعام'], ['drinks', 'كاشير المشروبات']]} />
          <Select p={p} k="cashier" label="الكاشير" options={lists.cashiers} />
          <SearchField p={p} label="بحث بالاسم أو اللوحة أو رقم الإيصال" />
      </Filters>
      <ErrorBox error={sum.error} />
      {s && (
        <div className="stats" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(min(46%, 250px), 1fr))' }}>
          <Kpi icon={<Receipt {...ic} />} v={fmtNum(s.orders)} k={p.get('item') || p.get('category') ? 'فواتير فيها هذا الاختيار' : 'عدد الفواتير'} />
          <Kpi icon={<Package {...ic} />} v={fmtNum(lines.qty)} k="عدد القطع (بيع وصرف)" />
          <Kpi icon={<UtensilsCrossed {...ic} />} v={fmtNum(Number(s.food_units))} k={`صُرفت من الوجبات · منها ${fmtNum(Number(s.food_extra))} زيادة`} onClick={() => p.set({ asset: 'FOOD' })} on={p.get('asset') === 'FOOD'} />
          <Kpi icon={<Gift {...ic} />} v={fmtPoints(lines.points)} k="قيمتها بالنقاط" />
          <Kpi icon={<Coins {...ic} />} v={fmtMoney(lines.cash)} k="قيمتها من الرصيد النقدي" />
        </div>
      )}
      {s && (
        <div className="card">
          <h2>العدد لكل صنف</h2>
          <p className="muted small" style={{ marginTop: 0 }}>كم قطعة بيعت من كل صنف في الفترة المختارة. اضغط على الصنف لعرض فواتيره فقط.</p>
          {!s.items.length ? <Empty>لا توجد مبيعات بهذه الفلاتر</Empty> : (
            <div className="table-wrap"><table>
              <thead><tr><th>الصنف</th><th>القسم</th><th className="num">الكمية</th><th className="num">عدد الفواتير</th><th className="num">صُرف من الوجبات</th><th className="num">منها زيادة</th><th className="num">بالنقاط</th><th className="num">بالنقدي</th></tr></thead>
              <tbody>{s.items.map((i: any) => (
                <tr key={i.item_id} style={{ cursor: 'pointer' }} onClick={() => p.set({ item: p.get('item') === i.item_id ? undefined : i.item_id })}>
                  <td><b>{i.name}</b></td><td>{i.category ?? '—'}</td><td className="num"><b>{fmtNum(i.qty)}</b></td><td className="num">{fmtNum(i.orders)}</td>
                  <td className="num">{i.food_units ? fmtNum(i.food_units) : '—'}</td><td className="num">{i.food_extra ? fmtNum(i.food_extra) : '—'}</td>
                  <td className="num">{i.points ? fmtNum(i.points) : '—'}</td><td className="num">{i.cash_minor ? fmtMoney(i.cash_minor) : '—'}</td>
                </tr>
              ))}</tbody>
            </table></div>
          )}
        </div>
      )}
      {s?.extras?.length > 0 && (
        <div className="card">
          <h2>الزيادة لكل كاشير مطبخ</h2>
          <p className="muted small" style={{ marginTop: 0 }}>ما صرفه كل كاشير فوق وجبة الزيارة في الفترة المختارة (داخل حدوده أو بموافقتك).</p>
          <div className="table-wrap"><table>
            <thead><tr><th>الكاشير</th><th className="num">أصناف زيادة</th><th className="num">عدد الفواتير</th></tr></thead>
            <tbody>{s.extras.map((x: any) => (
              <tr key={x.scanner_id} style={{ cursor: 'pointer' }} onClick={() => p.set({ cashier: x.scanner_id, food: 'extra' })}>
                <td><b>{x.scanner_name}</b></td><td className="num"><b>{fmtNum(x.units)}</b></td><td className="num">{fmtNum(x.orders)}</td>
              </tr>
            ))}</tbody>
          </table></div>
        </div>
      )}
      <div className="card">
        <h2>الفواتير</h2>
        <ErrorBox error={rows.error} />
        {rows.loading && !rows.data ? <Spinner /> : !rows.data?.length ? <Empty>لا توجد فواتير بهذه الفلاتر</Empty> : (
          <>
            <div className="table-wrap"><table>
              <thead><tr><th>الوقت</th><th>السائق</th><th>الكاشير</th><th>الأصناف</th><th className="num">المبلغ</th><th>الإيصال</th><th>الحالة</th></tr></thead>
              <tbody>{rows.data.map((o: any) => (
                <tr key={o.id}>
                  <td>{fmtDateTime(o.occurred_at)}</td><td><Link to={`/drivers/${o.driver_id}`}>{o.driver_name}</Link></td>
                  <td>{o.scanner_name}<div className="muted small">{o.station === 'food' ? 'الطعام' : o.station === 'drinks' ? 'المشروبات' : 'البوابة'}</div></td>
                  <td>{o.items}{o.manual ? <span className="chip" title="سائق بدون هاتف أو كارت: بحث برقم هاتفه">بدون هاتف</span> : null}{o.extra_units ? <div className="small" style={{ color: 'var(--warn)' }}>منها {fmtNum(o.extra_units)} زيادة</div> : null}</td><td className="num">{fmtAsset(o.total, o.pay_asset)}</td><td>{o.receipt_no ?? '—'}</td><td><Badge status={o.status} /></td>
                </tr>
              ))}</tbody>
            </table></div>
            <MoreRows p={p} shown={rows.data.length} total={s?.orders} />
          </>
        )}
      </div>
    </>
  );
}

function Rank({ p }: { p: P }) {
  return (
    <>
      <p className="muted small" style={{ margin: 0 }}>
        جدولان منفصلان للسائقين فقط. تُحسب الزيارات التي أخذت مكافأة فقط، والمرافقون ليسوا ضمن الترتيب.
        {' '}جدول «وصلوا ومعهم وفد» يراه السائقون أيضاً في الصفحة الرئيسية للتطبيق (الشهر الحالي، والأسماء مختصرة).
      </p>
      <RankTable p={p} kind="with_passengers" />
      <RankTable p={p} kind="alone" />
    </>
  );
}

const RANK_TITLE = { with_passengers: 'وصلوا ومعهم وفد', alone: 'وصلوا وحدهم' } as const;
const RANK_HINT = {
  with_passengers: 'بعدد المرات التي وصل فيها السائق ومعه وفد، أياً كانت جنسيته.',
  alone: 'بعدد المرات التي وصل فيها السائق وحده بدون ركاب.',
} as const;

function RankTable({ p, kind }: { p: P; kind: 'with_passengers' | 'alone' }) {
  const per = periodOf(p);
  const q = query({ ...per, kind, limit: '100', branch_id: p.get('branch_id') });
  const r = useLoad(() => api.get(`/v1/admin/reports/driver-rank?${q}`), [q]);
  useLive(api.live, ['visits'], r.reload, { delay: 800 });
  // Equal counts share a place.
  const places = useMemo(() => {
    let last = -1; let place = 0;
    return (r.data ?? []).map((d: any, i: number) => { if (d[kind] !== last) { place = i + 1; last = d[kind]; } return place; });
  }, [r.data, kind]);
  const medal = (n: number) => (n <= 3 ? <Medal {...ic} style={{ color: ['#d4a017', '#9aa3ad', '#b0703c'][n - 1] }} /> : null);
  const group = kind === 'with_passengers';
  return (
    <div className="card" data-testid={`rank-${kind}`}>
      <h2><Trophy {...ic} />ترتيب السائقين: {RANK_TITLE[kind]}</h2>
      <p className="muted small" style={{ marginTop: 0 }}>{RANK_HINT[kind]}</p>
      <ErrorBox error={r.error} />
      {r.loading && !r.data ? <Spinner /> : !r.data?.length ? <Empty>لا يوجد سائقون في هذه الفترة</Empty> : (
        <div className="table-wrap"><table>
          <thead><tr><th className="num">المركز</th><th>السائق</th>
            <th className="num" style={{ color: 'var(--red)' }}>{group ? 'مرات الوصول مع وفد' : 'مرات الوصول وحده'}</th>
            <th className="num">{group ? 'وحده' : 'مع وفد'}</th>
            <th className="num">النقاط</th>{group && <th className="num">النقدي</th>}<th>آخر وصول</th></tr></thead>
          <tbody>{r.data.map((d: any, i: number) => (
            <tr key={d.driver_id}>
              <td className="num"><b>{fmtNum(places[i])}</b> {medal(places[i])}</td>
              <td><Link to={`/drivers/${d.driver_id}`}><b>{d.driver_name}</b></Link><div className="muted small">{d.plate}</div></td>
              <td className="num"><b>{fmtNum(d[kind])}</b></td>
              <td className="num">{fmtNum(group ? d.alone : d.with_passengers)}</td>
              <td className="num">{fmtNum(d.points)}</td>
              {group && <td className="num">{d.cash_minor ? fmtMoney(d.cash_minor) : '—'}</td>}
              <td>{fmtDateTime(d.last_visit_at)}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </div>
  );
}
