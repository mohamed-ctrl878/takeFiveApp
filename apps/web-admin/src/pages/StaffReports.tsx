import { useState } from 'react';
import { AlertTriangle, ArrowDownToLine, ArrowUpFromLine, CheckCircle2, ClipboardList, Clock, Coins, Plus, XCircle } from 'lucide-react';
import {
  ActionButton, askText, Badge, Empty, ErrorBox, Field, fmtDateTime, fmtMoney, fmtNum, ic, Notice, PageHead, Spinner, toast, useLive, useLoad,
} from '@tf/web-common';
import { ByProduct, FromItems } from './RecipeCheck';
import { api } from '../lib';
import { BranchFilter, BranchPick, BranchSelect, useBranches, whereText } from '../BranchPick';
import { Filters, Kpi, PeriodBar, periodOf, query, Select, useParams, type P } from './Activity';

const KIND_AR: Record<string, string> = {
  cash_in: 'استلام نقدية', cash_out: 'تسليم نقدية', stock_in: 'استلام خامات من الإدارة', stock_count: 'تسليم وردية (ما تركه)', shift_in: 'استلام وردية (ما استلمه)',
};
const STATION_AR: Record<string, string> = { gate: 'البوابة', food: 'الطعام', drinks: 'المشروبات' };
const MOVE_AR: Record<string, string> = { cash_in: 'استلام من الإدارة', cash_out: 'تسليم للإدارة', paid_cash: 'سحب نقدي لسائق' };
const qtyText = (q: number, measure: string, unit: string) => (measure === 'weight' ? `${fmtNum(q)} كجم` : `${fmtNum(q)} ${unit}`);
const TABS: [string, string][] = [['log', 'سجل التقارير'], ['cash', 'نقدية موظفي الإكرامية'], ['stock', 'خامات الطعام والمشروبات'], ['materials', 'قائمة احتياجات الكاشير']];

/**
 * What cashiers received: cash from the administration (gate) and materials (food and drinks counters), with counts of
 * what is left. Review pending reports, read the log for any period, and compare what came in with what went out.
 */
export function StaffReports() {
  const p = useParams();
  const tab = p.get('tab', 'log');
  return (
    <div className="stack">
      <PageHead title="تقارير الكاشيرات" sub="ما استلمه كل كاشير من الإدارة (نقدية أو خامات)، وتسليم واستلام الورديات. استلام الوردية المطابق يُعتمد وحده، وعدم المطابقة يصلك إشعاراً" />
      <div className="seg">
        {TABS.map(([k, t]) => <button key={k} className={tab === k ? 'on' : ''} onClick={() => p.set({ tab: k === 'log' ? undefined : k, scanner_id: undefined, material_id: undefined, kind: undefined, status: undefined })}>{t}</button>)}
      </div>
      {tab === 'log' ? <Log p={p} /> : tab === 'cash' ? <Cash p={p} /> : tab === 'stock' ? <Stock p={p} /> : <Materials />}
    </div>
  );
}

function useCashiers() {
  const staff = useLoad(() => api.get<any[]>('/v1/admin/staff'));
  useLive(api.live, ['staff'], staff.reload);
  return (staff.data ?? []).filter((s) => s.role === 'scanner').map((s): [string, string] => [s.id, `${s.name} (${STATION_AR[s.station] ?? s.station})`]);
}
function useMaterials() {
  const m = useLoad(() => api.get<any[]>('/v1/admin/stock-materials'));
  useLive(api.live, ['config'], m.reload);
  return m;
}

function Log({ p }: { p: P }) {
  const cashiers = useCashiers();
  const materials = useMaterials();
  const f = { ...periodOf(p), kind: p.get('kind'), status: p.get('status'), station: p.get('station'), scanner_id: p.get('scanner_id'), material_id: p.get('material_id'), branch_id: p.get('branch_id') };
  const list = useLoad(() => api.get<any>(`/v1/admin/staff-reports?${query({ ...f, limit: '300' })}`), [JSON.stringify(f)]);
  useLive(api.live, ['staff_reports'], list.reload);
  const t = list.data?.totals;

  const approve = async (r: any) => { await api.post(`/v1/admin/staff-reports/${r.id}/approve`, {}); toast('تم اعتماد التقرير'); await list.reload(); };
  const reject = async (r: any) => {
    const note = await askText(`رفض تقرير ${r.scanner_name} رقم ${r.ref}`, { label: 'سبب الرفض (يصل للكاشير)', minLength: 2 });
    if (!note) return;
    await api.post(`/v1/admin/staff-reports/${r.id}/reject`, { note }); toast('تم رفض التقرير'); await list.reload();
  };
  const setStatus = (s: string) => p.set({ status: p.get('status') === s ? undefined : s });

  return <>
    <PeriodBar p={p} />
    <Filters p={p}>
      <BranchFilter p={p} />
      <Select p={p} k="status" label="الحالة" options={[['pending', 'بانتظار المراجعة'], ['approved', 'معتمد'], ['rejected', 'مرفوض']]} />
      <Select p={p} k="kind" label="النوع" options={[['cash', 'كل النقدية'], ['cash_in', 'استلام نقدية'], ['cash_out', 'تسليم نقدية'], ['stock', 'كل الخامات'], ['stock_in', 'استلام خامات من الإدارة'], ['stock_count', 'تسليم وردية'], ['shift_in', 'استلام وردية'], ['mismatch', 'عدم مطابقة فقط']]} />
      <Select p={p} k="station" label="المكان" options={[['gate', 'البوابة'], ['food', 'الطعام'], ['drinks', 'المشروبات']]} />
      <Select p={p} k="scanner_id" label="الكاشير" options={cashiers} />
      <Select p={p} k="material_id" label="الخامة" options={(materials.data ?? []).map((m) => [m.id, `${m.name_ar} (${STATION_AR[m.station]})`])} />
    </Filters>
    {t && <div className="stats">
      <Kpi icon={<ClipboardList {...ic} />} v={fmtNum(t.total)} k="كل التقارير" on={!f.status} onClick={() => p.set({ status: undefined })} />
      <Kpi icon={<Clock {...ic} />} v={fmtNum(t.pending)} k="بانتظار المراجعة" on={f.status === 'pending'} onClick={() => setStatus('pending')} />
      <Kpi icon={<CheckCircle2 {...ic} />} v={fmtNum(t.approved)} k="معتمد" on={f.status === 'approved'} onClick={() => setStatus('approved')} />
      <Kpi icon={<XCircle {...ic} />} v={fmtNum(t.rejected)} k="مرفوض" on={f.status === 'rejected'} onClick={() => setStatus('rejected')} />
      <Kpi icon={<ArrowDownToLine {...ic} />} v={fmtMoney(t.cash_in_minor)} k="نقدية استلمها الكاشيرات (معتمد)" />
      <Kpi icon={<ArrowUpFromLine {...ic} />} v={fmtMoney(t.cash_out_minor)} k="نقدية سلّموها للإدارة (معتمد)" />
    </div>}
    <ErrorBox error={list.error} />
    {list.loading && !list.data ? <Spinner /> : !list.data?.items.length ? <Empty>لا توجد تقارير بهذه الفلاتر</Empty> : (
      <div className="table-wrap"><table>
        <thead><tr><th>رقم</th><th>التاريخ</th><th>الكاشير</th><th>النوع</th><th>المحتوى</th><th>ملاحظة الكاشير</th><th>الحالة</th><th /></tr></thead>
        <tbody>{list.data.items.map((r: any) => (
          <tr key={r.id}>
            <td className="ltr">{r.ref}</td>
            <td>{fmtDateTime(r.created_at)}</td>
            <td><b>{r.scanner_name}</b><div className="muted small">{STATION_AR[r.station]}{r.device_name ? ` · ${r.device_name}` : ''}</div></td>
            <td>{KIND_AR[r.kind]}
              {r.mismatch && <div className="small" style={{ color: 'var(--red)', fontWeight: 700 }}><AlertTriangle {...ic} /> عدم مطابقة</div>}
              {r.handover && <div className="muted small">من {r.handover.scanner_name} (رقم {r.handover.ref})</div>}
              {r.kind === 'stock_count' && (r.received_by
                ? <div className="muted small">استلمه {r.received_by.scanner_name} (رقم {r.received_by.ref}){r.received_by.mismatch ? ' بفرق' : ''}</div>
                : r.status === 'pending' && <div className="muted small">بانتظار الكاشير التالي</div>)}
            </td>
            <td>{r.amount_minor ? <b>{fmtMoney(r.amount_minor)}</b> : (
              <ul className="plain small">{r.lines.map((l: any) => {
                const d = r.diff?.find((x: any) => x.material_id === l.material_id);
                return <li key={l.material_id} style={d ? { color: 'var(--red)' } : undefined}>{l.name_ar}: <b>{qtyText(l.qty, l.measure, l.unit_ar)}</b>
                  {d && <> (تُرك {qtyText(d.left, d.measure, d.unit_ar)}، الفرق {d.diff > 0 ? '+' : '−'}{qtyText(Math.abs(d.diff), d.measure, d.unit_ar)})</>}</li>;
              })}</ul>
            )}</td>
            <td className="small">{r.note ?? '—'}</td>
            <td><Badge status={r.status} />{r.auto_approved && <div className="muted small">تلقائي: {r.decision_note}</div>}{r.decided_by_name && <div className="muted small">{r.decided_by_name} · {fmtDateTime(r.decided_at)}{r.decision_note ? `: ${r.decision_note}` : ''}</div>}</td>
            <td>{r.status === 'pending' && <div className="row" style={{ flexWrap: 'nowrap' }}>
              <ActionButton className="btn small" confirm={`اعتماد ${KIND_AR[r.kind]} من ${r.scanner_name}؟`}
                confirmBody={r.amount_minor ? `المبلغ: ${fmtMoney(r.amount_minor)}` : 'تأكد أن الكميات مطابقة لما سُلّم فعلاً.'} onClick={() => approve(r)}>اعتماد</ActionButton>
              <ActionButton className="btn small danger" onClick={() => reject(r)}>رفض</ActionButton>
            </div>}</td>
          </tr>
        ))}</tbody>
      </table></div>
    )}
  </>;
}

function Cash({ p }: { p: P }) {
  const cashiers = useCashiers();
  const f = { ...periodOf(p), scanner_id: p.get('scanner_id'), branch_id: p.get('branch_id') };
  const data = useLoad(() => api.get<any>(`/v1/admin/staff-reports/cash?${query(f)}`), [JSON.stringify(f)]);
  useLive(api.live, ['staff_reports', 'withdrawals'], data.reload);
  const t = data.data?.totals;
  const one = f.scanner_id && data.data?.cashiers[0];
  return <>
    <PeriodBar p={p} />
    <Filters p={p}><BranchFilter p={p} /><Select p={p} k="scanner_id" label="موظف الإكرامية" options={cashiers} /></Filters>
    <Notice>النقدية مع موظف الإكرامية = ما استلمه من الإدارة − ما سلّمه لها − ما صرفه للسائقين نقداً (السحوبات بطريقة «نقدي» فقط). التقارير غير المعتمدة لا تدخل في الحساب.</Notice>
    <ErrorBox error={data.error} />
    {!data.data ? <Spinner /> : !data.data.cashiers.length ? <Empty>لا يوجد موظف إكرامية</Empty> : <>
      {t && !f.scanner_id && <div className="stats">
        <Kpi icon={<Coins {...ic} />} v={fmtMoney(t.closing_minor)} k="مع كل موظفي الإكرامية في نهاية الفترة" />
        <Kpi icon={<ArrowDownToLine {...ic} />} v={fmtMoney(t.received_minor)} k="استلموه في الفترة" />
        <Kpi icon={<ArrowUpFromLine {...ic} />} v={fmtMoney(t.paid_cash_minor)} k="صرفوه للسائقين في الفترة" />
      </div>}
      <div className="table-wrap"><table>
        <thead><tr><th>موظف الإكرامية</th><th>في بداية الفترة</th><th>استلم من الإدارة</th><th>سلّم للإدارة</th><th>صرف للسائقين نقداً</th><th>معه في نهاية الفترة</th><th>بانتظار المراجعة</th></tr></thead>
        <tbody>{data.data.cashiers.map((c: any) => (
          <tr key={c.scanner_id} style={{ cursor: 'pointer' }} onClick={() => p.set({ scanner_id: f.scanner_id === c.scanner_id ? undefined : c.scanner_id })}>
            <td><b>{c.name}</b>{c.status !== 'active' && <div className="muted small">موقوف</div>}</td>
            <td>{fmtMoney(c.opening_minor)}</td>
            <td>{fmtMoney(c.received_minor)}</td>
            <td>{fmtMoney(c.returned_minor)}</td>
            <td>{fmtMoney(c.paid_cash_minor)} <span className="muted small">({fmtNum(c.paid_count)} سحب)</span></td>
            <td><b>{fmtMoney(c.closing_minor)}</b></td>
            <td>{c.pending ? fmtNum(c.pending) : '—'}</td>
          </tr>
        ))}</tbody>
      </table></div>
      {one ? (
        <div className="card">
          <div className="card-head"><h2><ClipboardList {...ic} />حركات {one.name} في الفترة</h2></div>
          {!data.data.movements?.length ? <Empty>لا حركات في هذه الفترة</Empty> : (
            <div className="table-wrap"><table>
              <thead><tr><th>التاريخ</th><th>الحركة</th><th>رقم</th><th>التفاصيل</th><th>المبلغ</th><th>الرصيد بعدها</th></tr></thead>
              <tbody>{data.data.movements.map((m: any) => (
                <tr key={`${m.kind}-${m.id}`}>
                  <td>{fmtDateTime(m.at)}</td><td>{MOVE_AR[m.kind]}</td><td className="ltr">{m.ref}</td>
                  <td className="small">{m.driver_name ?? m.note ?? '—'}</td>
                  <td className="ltr"><b>{m.delta_minor > 0 ? '+' : '−'}{fmtMoney(Math.abs(m.delta_minor))}</b></td>
                  <td>{fmtMoney(m.balance_minor)}</td>
                </tr>
              ))}</tbody>
            </table></div>
          )}
        </div>
      ) : <p className="muted small">اضغط على موظف لعرض حركاته واحدة واحدة.</p>}
    </>}
  </>;
}

function Stock({ p }: { p: P }) {
  const f = { ...periodOf(p), station: p.get('station'), branch_id: p.get('branch_id') };
  const data = useLoad(() => api.get<any>(`/v1/admin/staff-reports/stock?${query(f)}`), [JSON.stringify(f)]);
  useLive(api.live, ['staff_reports', 'config'], data.reload);
  return <>
    <PeriodBar p={p} />
    <Filters p={p}><BranchSelect p={p} /><Select p={p} k="station" label="المكان" options={[['food', 'الطعام'], ['drinks', 'المشروبات']]} /></Filters>
    <Notice>
      الاستهلاك = جرد البداية + ما استُلم بعده − جرد النهاية، بين آخر جرد معتمد قبل بداية الفترة (أو أول جرد فيها) وآخر جرد معتمد فيها. تسليم الوردية واستلامها كلاهما جرد.
      إذا رُبطت الخامة ببند طعام، يظهر بجانبها عدد ما صُرف من هذا البند بين الجردين، ونصيب الوحدة الواحدة.
      المتوقع = ما بيع وصُرف بين الجردين × وصفة كل صنف (من «الأصناف والأسعار» ← «الوصفة»). الفرق بالأحمر إذا زاد عن {data.data?.variance_alert_pct ?? 10}٪.
    </Notice>
    <ErrorBox error={data.error} />
    {!data.data ? <Spinner /> : !data.data.materials.length ? <Empty>لا توجد خامات. أضفها من «قائمة احتياجات الكاشير»</Empty> : (
      // A wide table: focusable so it scrolls from the keyboard too.
      <div className="table-wrap" tabIndex={0} role="region" aria-label="استهلاك الخامات"><table>
        <thead><tr><th>الخامة</th><th>المكان</th><th>استُلم في الفترة</th><th>آخر جرد</th><th>بين الجردين</th><th>الاستهلاك</th><th>المتوقع حسب الوصفات</th><th>الفرق</th><th>المصروف للسائقين</th><th>لكل وحدة مصروفة</th></tr></thead>
        <tbody>{data.data.materials.map((m: any) => (
          <tr key={m.material_id}>
            <td><b>{m.name_ar}</b>{m.food_kind && <div className="muted small">مرتبط بـ {m.food_kind}</div>}</td>
            <td>{STATION_AR[m.station]}</td>
            <td>{qtyText(m.received, m.measure, m.unit_ar)}</td>
            <td>{m.last_count ? <>{qtyText(m.last_count.qty, m.measure, m.unit_ar)}<div className="muted small">{fmtDateTime(m.last_count.at)}</div></> : '—'}</td>
            <td className="small">{m.use ? <>
              {fmtDateTime(m.use.from)} ← {fmtDateTime(m.use.to)}
              <div className="muted">{qtyText(m.use.start_qty, m.measure, m.unit_ar)} + {qtyText(m.use.received, m.measure, m.unit_ar)} − {qtyText(m.use.end_qty, m.measure, m.unit_ar)}</div>
            </> : <span className="muted">يحتاج جردين معتمدين</span>}</td>
            <td>{m.use ? <b style={{ color: m.use.used < 0 ? 'var(--red)' : undefined }}>{qtyText(m.use.used, m.measure, m.unit_ar)}</b> : '—'}
              {m.use && m.use.used < 0 && <div className="small" style={{ color: 'var(--red)' }}>الجرد أكبر من المتوقع: استلام لم يُسجَّل؟</div>}</td>
            <td>{m.use?.expected != null ? <>{qtyText(m.use.expected, m.measure, m.unit_ar)}<FromItems items={m.use.by_item} /></> : <span className="muted small">{m.use ? 'لا تدخل في وصفة' : '—'}</span>}</td>
            <td data-testid={`variance-${m.name_ar}`}>{m.use?.variance != null ? (() => {
              const over = m.use.variance > 0 && (m.use.variance_pct === null || m.use.variance_pct > (data.data.variance_alert_pct || Infinity));
              return <b style={{ color: over ? 'var(--red)' : undefined }}>
                {m.use.variance > 0 ? '+' : ''}{qtyText(m.use.variance, m.measure, m.unit_ar)}{m.use.variance_pct !== null && ` (${m.use.variance > 0 ? '+' : ''}${m.use.variance_pct}٪)`}
              </b>;
            })() : '—'}</td>
            <td>{m.use?.served ?? (m.use && m.food_kind ? 0 : '—')}</td>
            <td>{m.per_served !== null ? qtyText(m.per_served, m.measure, m.unit_ar) : '—'}</td>
          </tr>
        ))}</tbody>
      </table></div>
    )}
    {data.data?.materials.length > 0 && (
      <ByProduct materials={data.data.materials.map((m: any) => ({ ...m, by_item: m.use?.by_item }))} pct={data.data.variance_alert_pct} />
    )}
  </>;
}

/** Shown only when there is more than one branch. */
function BranchesButton({ onClick }: { onClick: () => void }) {
  const many = useBranches().length > 1;
  return many ? <button type="button" className="btn small ghost" onClick={onClick}>الفروع</button> : null;
}

function Materials() {
  const list = useMaterials();
  const food = useLoad(() => api.get<any>('/v1/admin/food'));
  const kinds: any[] = food.data?.kinds ?? [];
  const empty = { name_ar: '', station: 'drinks', measure: 'weight', unit_ar: '', food_kind_id: '', branch_ids: [] as string[] };
  const [m, setM] = useState(empty);
  const [where, setWhere] = useState<{ id: string; ids: string[] } | null>(null);
  const add = async () => {
    await api.post('/v1/admin/stock-materials', {
      name_ar: m.name_ar.trim(), station: m.station, measure: m.measure, ...(m.measure === 'count' ? { unit_ar: m.unit_ar.trim() || 'قطعة' } : {}),
      food_kind_id: m.food_kind_id || null, sort: (list.data?.length ?? 0) + 1, branch_ids: m.branch_ids,
    });
    toast('أُضيفت الخامة'); setM(empty); await list.reload();
  };
  const patch = async (id: string, body: object) => { await api.patch(`/v1/admin/stock-materials/${id}`, body); await list.reload(); };
  const rename = async (x: any) => {
    const name = await askText(`اسم «${x.name_ar}»`, { label: 'الاسم الجديد' });
    if (name) await patch(x.id, { name_ar: name.trim() });
  };
  return <>
    <div className="card stack">
      <div className="card-head"><h2><Plus {...ic} />صنف جديد في قائمة احتياجات الكاشير</h2></div>
      <p className="muted small" style={{ margin: 0 }}>ما يستلمه ويسلّمه كاشير الطعام (عيش، جبن، فول...) وكاشير المشروبات (سكر، بن، لبن...) كل وردية.</p>
      <div className="toolbar" style={{ margin: 0 }}>
        <Field label="الاسم"><input value={m.name_ar} onChange={(e) => setM({ ...m, name_ar: e.target.value })} placeholder="مثلاً: سكر" /></Field>
        <Field label="المكان"><select value={m.station} onChange={(e) => setM({ ...m, station: e.target.value })}><option value="drinks">المشروبات</option><option value="food">الطعام</option></select></Field>
        <Field label="تُقاس"><select value={m.measure} onChange={(e) => setM({ ...m, measure: e.target.value })}><option value="weight">بالوزن (كجم)</option><option value="count">بالعدد</option></select></Field>
        {m.measure === 'count' && <Field label="وحدة العد"><input value={m.unit_ar} onChange={(e) => setM({ ...m, unit_ar: e.target.value })} placeholder="قطعة، زجاجة، كيس…" /></Field>}
        <Field label="تُستخدم في (اختياري)"><select value={m.food_kind_id} onChange={(e) => setM({ ...m, food_kind_id: e.target.value })}>
          <option value="">— لا شيء —</option>{kinds.map((k) => <option key={k.id} value={k.id}>{k.name_ar}</option>)}
        </select></Field>
      </div>
      <BranchPick value={m.branch_ids} onChange={(branch_ids) => setM({ ...m, branch_ids })} label="موجودة في" hint="بدون اختيار = كل الفروع. كل فرع له جرده واستلامه." />
      <div><ActionButton className="btn" disabled={m.name_ar.trim().length < 1} onClick={add}>إضافة</ActionButton></div>
      <p className="muted small" style={{ margin: 0 }}>المكان وطريقة القياس لا يتغيران بعد الإضافة، لأن التقارير السابقة كُتبت بهما. للتغيير أوقف الخامة وأضف واحدة جديدة.</p>
    </div>
    <ErrorBox error={list.error} />
    {!list.data ? <Spinner /> : !list.data.length ? <Empty>لا توجد خامات بعد</Empty> : (
      <div className="table-wrap"><table>
        <thead><tr><th>الخامة</th><th>المكان</th><th>القياس</th><th>تُستخدم في</th><th>الحالة</th><th /></tr></thead>
        <tbody>{list.data.map((x: any) => (
          <tr key={x.id} className={x.active ? undefined : 'off'}>
            <td><b>{x.name_ar}</b>{x.branch_names?.length > 0 && <div className="muted small">في: {whereText(x.branch_names)}</div>}
              {where?.id === x.id && <div className="stack" style={{ gap: 6, marginTop: 6 }}>
                <BranchPick value={where!.ids} onChange={(ids) => setWhere({ id: x.id, ids })} label="موجودة في" hint="بدون اختيار = كل الفروع" />
                <div className="row"><ActionButton className="btn small" done="تم الحفظ" onClick={async () => { await patch(x.id, { branch_ids: where!.ids }); setWhere(null); }}>حفظ الفروع</ActionButton>
                  <button type="button" className="btn small ghost" onClick={() => setWhere(null)}>إلغاء</button></div>
              </div>}</td>
            <td>{STATION_AR[x.station]}</td>
            <td>{x.measure === 'weight' ? 'وزن (كجم)' : `عدد (${x.unit_ar})`}</td>
            <td><select value={x.food_kind_id ?? ''} aria-label={`بند ${x.name_ar}`} onChange={(e) => void patch(x.id, { food_kind_id: e.target.value || null })}>
              <option value="">—</option>{kinds.map((k) => <option key={k.id} value={k.id}>{k.name_ar}</option>)}
            </select></td>
            <td>{x.active ? 'مفعّلة' : 'موقوفة'}</td>
            <td><div className="row" style={{ flexWrap: 'nowrap' }}>
              <ActionButton className="btn small ghost" onClick={() => rename(x)}>تعديل الاسم</ActionButton>
              <BranchesButton onClick={() => setWhere({ id: x.id, ids: x.branch_ids ?? [] })} />
              <ActionButton className="btn small ghost" onClick={() => patch(x.id, { active: !x.active })}>{x.active ? 'إيقاف' : 'تفعيل'}</ActionButton>
            </div></td>
          </tr>
        ))}</tbody>
      </table></div>
    )}
  </>;
}
