import { AlertTriangle, ArrowDownToLine, ArrowUpFromLine, CheckCircle2, ClipboardList, Coins, HandCoins, Package, ShoppingBag, Star, UtensilsCrossed, Wallet } from 'lucide-react';
import { Empty, ErrorBox, Field, fmtDateTime, fmtMoney, fmtNum, ic, Notice, PageHead, Spinner, useLive, useLoad } from '@tf/web-common';
import { ByProduct, FromItems } from './RecipeCheck';
import { api } from '../lib';
import { BranchSelect } from '../BranchPick';
import { Filters, Kpi, PeriodBar, periodOf, query, Select, useParams } from './Activity';

const STATIONS: [string, string][] = [['food', 'الطعام'], ['drinks', 'المشروبات'], ['gate', 'النقدية (البوابة)']];
const MODES: [string, string][] = [['shift', 'حسب الوردية'], ['period', 'حسب المدة']];
const MOVE_AR: Record<string, string> = { cash_in: 'استلام من الإدارة', cash_out: 'تسليم للإدارة', paid_cash: 'سحب نقدي لسائق' };
const qty = (q: number | null, m: any) => (q === null ? '—' : m.measure === 'weight' ? `${fmtNum(q)} كجم` : `${fmtNum(q)} ${m.unit_ar}`);

/**
 * One counter over a shift or a period. Food and drinks: what the cashier received, what the administration delivered,
 * what the sales take by the recipes, what should be left and what was left; and what was made. Gate: the cash received,
 * minus what was paid to drivers and handed back, is what the cashier should hold.
 */
export function ShiftAnalysis() {
  const p = useParams();
  const station = p.get('station', 'food');
  const mode = p.get('mode', 'shift');
  const staff = useLoad(() => api.get<any[]>('/v1/admin/staff'));
  const cashiers = (staff.data ?? []).filter((s) => s.role === 'scanner' && s.station === station).map((s): [string, string] => [s.id, s.name]);
  const list = useLoad(() => api.get<any[]>(`/v1/admin/shift-analysis/shifts?${query({ station, scanner_id: p.get('scanner_id'), branch_id: p.get('branch_id') })}`), [station, p.get('scanner_id'), p.get('branch_id')]);

  // A shift: the chosen one, else the latest (of the chosen cashier, when one is chosen).
  const shiftId = mode === 'shift' ? (p.get('shift_id') || list.data?.[0]?.id) : undefined;
  const ready = mode === 'period' || !!list.data;
  const noShift = mode === 'shift' && !!list.data && !shiftId;
  const f = mode === 'shift'
    ? { station, mode, shift_id: shiftId, branch_id: p.get('branch_id') }
    : { station, mode, ...periodOf(p), scanner_id: p.get('scanner_id'), branch_id: p.get('branch_id') };
  const data = useLoad(() => (ready && !noShift
    ? api.get<any>(`/v1/admin/shift-analysis?${query(f as Record<string, string | undefined>)}`)
    : Promise.resolve(null)), [JSON.stringify(f), ready, noShift]);
  useLive(api.live, ['staff_reports', 'orders', 'withdrawals', 'config'], () => Promise.all([list.reload(), data.reload()]));
  useLive(api.live, ['staff'], staff.reload);

  const pickStation = (k: string) => p.set({ station: k === 'food' ? undefined : k, shift_id: undefined, scanner_id: undefined });
  const pickMode = (k: string) => p.set({ mode: k === 'shift' ? undefined : k, shift_id: undefined });

  return (
    <div className="stack">
      <PageHead title="تحليل الورديات" sub="ما استلمه الكاشير وما أُنتج وما كان يجب أن يتبقى، أو النقدية التي يجب أن تكون معه. اختر وردية بعينها أو مدة بالأيام" />
      <div className="seg" role="group" aria-label="المكان">
        {STATIONS.map(([k, t]) => <button key={k} className={station === k ? 'on' : ''} onClick={() => pickStation(k)}>{t}</button>)}
      </div>
      <div className="seg" role="group" aria-label="مدة التحليل">
        {MODES.map(([k, t]) => <button key={k} className={mode === k ? 'on' : ''} onClick={() => pickMode(k)}>{t}</button>)}
      </div>

      {mode === 'shift' ? (
        <div className="card">
          <div className="toolbar" style={{ margin: 0 }}>
            <BranchSelect p={p} />
            <Select p={p} k="scanner_id" label="الكاشير" options={cashiers} all="كل الكاشيرات" />
            <Field label="الوردية">
              <select value={p.get('shift_id')} onChange={(e) => p.set({ shift_id: e.target.value || undefined })}>
                <option value="">{p.get('scanner_id') ? 'آخر وردية لهذا الكاشير' : 'آخر وردية (آخر من استلم)'}</option>
                {(list.data ?? []).map((s) => (
                  <option key={s.id} value={s.id}>{s.scanner_name} · {fmtDateTime(s.start_at)} ← {s.open ? 'مستمرة الآن' : fmtDateTime(s.end_at)}</option>
                ))}
              </select>
            </Field>
          </div>
        </div>
      ) : <>
        <PeriodBar p={p} />
        <Filters p={p}><BranchSelect p={p} /><Select p={p} k="scanner_id" label={station === 'gate' ? 'موظف الإكرامية' : 'مبيعات كاشير معيّن'} options={cashiers} /></Filters>
      </>}

      <ErrorBox error={list.error ?? data.error} />
      {!noShift && (!ready || (data.loading && !data.data)) ? <Spinner /> : noShift || !data.data?.window ? (
        <Empty>{station === 'gate'
          ? 'لا توجد ورديات بعد. تبدأ وردية موظف الإكرامية عندما يستلم نقدية من الإدارة'
          : 'لا توجد ورديات بعد. تبدأ الوردية عندما يسجّل الكاشير «ما استلمته» عند استلام المكان'}</Empty>
      ) : <>
        <WindowCard d={data.data} />
        {station === 'gate' ? <Cash d={data.data} /> : <Stock d={data.data} />}
      </>}
    </div>
  );
}

function WindowCard({ d }: { d: any }) {
  const w = d.window;
  return (
    <div className="card">
      <div className="card-head">
        <h2><ClipboardList {...ic} />{d.mode === 'shift' ? `وردية ${w.scanner_name}` : w.scanner_name ? `${w.scanner_name} في المدة` : 'كل الكاشيرات في المدة'}</h2>
        {w.open && <span className="chip">مستمرة الآن</span>}
      </div>
      <p style={{ margin: 0 }}>من <b>{fmtDateTime(w.from)}</b> إلى <b>{w.open ? 'الآن' : fmtDateTime(w.to)}</b></p>
      {d.counts && d.mode === 'period' && (
        <p className="muted small" style={{ margin: '.4rem 0 0' }}>
          {d.counts.from
            ? <>الخامات محسوبة من جرد {fmtDateTime(d.counts.from.at)} إلى {d.counts.to ? `جرد ${fmtDateTime(d.counts.to.at)}` : 'الآن (لا جرد بعده في المدة)'}.</>
            : 'لا يوجد جرد معتمد في بداية المدة أو داخلها، فلا يمكن حساب ما يجب أن يتبقى.'}
        </p>
      )}
    </div>
  );
}

function Diff({ m, pct }: { m: any; pct: number }) {
  if (m.diff === null) {
    return <span className="muted small">{m.left === null ? 'لم يُجرد بعد' : m.expected_use === null ? 'لا تدخل في وصفة' : '—'}</span>;
  }
  if (m.diff === 0) return <span style={{ color: 'var(--ok)', fontWeight: 700 }}><CheckCircle2 {...ic} /> مطابق</span>;
  const short = m.diff < 0;
  return (
    <span style={{ color: short ? (m.over_limit ? 'var(--red)' : 'var(--warn)') : undefined, fontWeight: 700 }}>
      {short ? <><AlertTriangle {...ic} /> عجز </> : 'زيادة '}{qty(Math.abs(m.diff), m)}
      {m.diff_pct !== null && <span className="small"> ({fmtNum(Math.abs(m.diff_pct))}٪)</span>}
      {m.over_limit && <div className="small">أكثر من {fmtNum(pct)}٪</div>}
    </span>
  );
}

function Stock({ d }: { d: any }) {
  const t = d.totals;
  return <>
    <div className="stats">
      <Kpi icon={<ShoppingBag {...ic} />} v={fmtNum(t.units)} k={`صنف تم إنتاجه (${fmtNum(t.orders)} طلب)`} />
      <Kpi icon={<UtensilsCrossed {...ic} />} v={fmtNum(t.units_food)} k="من حصص الطعام" />
      <Kpi icon={<Wallet {...ic} />} v={fmtMoney(t.egp_minor)} k={`بالرصيد (${fmtNum(t.units_egp)} صنف)`} />
      <Kpi icon={<Star {...ic} />} v={fmtNum(t.points)} k={`نقطة (${fmtNum(t.units_points)} صنف)`} />
      <Kpi icon={<AlertTriangle {...ic} />} v={<span style={{ color: t.short_materials ? 'var(--red)' : undefined }}>{fmtNum(t.short_materials)}</span>} k="خامات بها عجز" />
    </div>
    <Notice>
      المفروض يتبقى = ما استلمه في البداية + ما استُلم من الإدارة − ما استهلكته المبيعات حسب الوصفات. ثم يُقارن بما تُرك فعلاً في الجرد.
      العجز بالأحمر إذا زاد عن {fmtNum(d.variance_alert_pct)}٪ من المتوقع. استلامات الإدارة غير المعتمدة لا تدخل في الحساب.
    </Notice>
    {t.units_without_recipe > 0 && (
      <Notice kind="warn">{fmtNum(t.units_without_recipe)} صنف أُنتج بدون وصفة، فلا يدخل في حساب الخامات. أضف الوصفة من «الأصناف والأسعار» ← «الوصفة».</Notice>
    )}

    <div className="card">
      <div className="card-head"><h2><Package {...ic} />الخامات</h2></div>
      {!d.materials.length ? <Empty>لا توجد خامات لهذا المكان. أضفها من «تقارير الكاشيرات» ← «قائمة احتياجات الكاشير»</Empty> : (
        <div className="table-wrap" tabIndex={0} role="region" aria-label="الخامات"><table>
          <thead><tr>
            <th>الخامة</th><th>استلمه في البداية</th><th>استُلم من الإدارة</th><th>المستهلك حسب الوصفات</th>
            <th>المفروض يتبقى</th><th>المتبقي فعلاً</th><th>الاستهلاك الفعلي</th><th>الفرق</th>
          </tr></thead>
          <tbody>{d.materials.map((m: any) => (
            <tr key={m.material_id}>
              <td><b>{m.name_ar}</b></td>
              <td>{qty(m.opening, m)}</td>
              <td>{qty(m.received, m)}{m.pending_received > 0 && <div className="muted small">+ {qty(m.pending_received, m)} بانتظار الاعتماد</div>}</td>
              <td>{m.expected_use === null ? <span className="muted small">لا تدخل في وصفة</span> : qty(m.expected_use, m)}<FromItems items={m.by_item} /></td>
              <td><b>{qty(m.should_be_left, m)}</b></td>
              <td>{qty(m.left, m)}</td>
              <td>{qty(m.used, m)}</td>
              <td data-testid={`diff-${m.name_ar}`}><Diff m={m} pct={d.variance_alert_pct} /></td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </div>

    {d.materials.length > 0 && <ByProduct materials={d.materials} pct={d.variance_alert_pct} />}

    <div className="card">
      <div className="card-head"><h2><ShoppingBag {...ic} />ما تم إنتاجه</h2></div>
      {!d.made.length ? <Empty>لم يُنتج شيء في هذه المدة</Empty> : (
        <div className="table-wrap"><table>
          <thead><tr><th>الصنف</th><th>العدد</th><th>من حصص الطعام</th><th>بالرصيد</th><th>بالنقاط</th><th>الوصفة</th></tr></thead>
          <tbody>{d.made.map((r: any) => (
            <tr key={r.item_id}>
              <td><b>{r.name_ar}</b></td>
              <td><b>{fmtNum(r.qty)}</b></td>
              <td>{r.qty_food ? <>{fmtNum(r.qty_food)}{r.qty_extra > 0 && <span className="muted small"> (منها {fmtNum(r.qty_extra)} إضافي)</span>}</> : '—'}</td>
              <td>{r.qty_egp ? <>{fmtNum(r.qty_egp)} <span className="muted small">({fmtMoney(r.egp_minor)})</span></> : '—'}</td>
              <td>{r.qty_points ? <>{fmtNum(r.qty_points)} <span className="muted small">({fmtNum(r.points)} نقطة)</span></> : '—'}</td>
              <td>{r.has_recipe ? <CheckCircle2 {...ic} aria-label="لها وصفة" /> : <span className="small" style={{ color: 'var(--red)' }}>بدون وصفة</span>}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </div>
  </>;
}

function Cash({ d }: { d: any }) {
  const c = d.cash;
  const end = d.window.open ? 'الآن' : 'في النهاية';
  return <>
    <div className="stats">
      <Kpi icon={<Coins {...ic} />} v={fmtMoney(c.opening_minor)} k="كان معه في البداية" />
      <Kpi icon={<ArrowDownToLine {...ic} />} v={fmtMoney(c.received_minor)} k="استلم من الإدارة" />
      <Kpi icon={<HandCoins {...ic} />} v={fmtMoney(c.paid_cash_minor)} k={`صرف للسائقين نقداً (${fmtNum(c.paid_count)} سحب)`} />
      <Kpi icon={<ArrowUpFromLine {...ic} />} v={fmtMoney(c.returned_minor)} k="سلّم للإدارة" />
      <Kpi icon={<Wallet {...ic} />} v={<b>{fmtMoney(c.should_hold_minor)}</b>} k={`المفروض معه ${end}`} />
    </div>
    <Notice>المفروض معه = ما كان معه في البداية + ما استلمه من الإدارة − ما صرفه للسائقين نقداً − ما سلّمه للإدارة. التقارير غير المعتمدة لا تدخل في الحساب.</Notice>
    {(c.pending_in_minor > 0 || c.pending_out_minor > 0) && (
      <Notice kind="warn">بانتظار الاعتماد: {c.pending_in_minor > 0 && <>استلام {fmtMoney(c.pending_in_minor)} </>}{c.pending_out_minor > 0 && <>تسليم {fmtMoney(c.pending_out_minor)}</>}. اعتمدها من «تقارير الكاشيرات».</Notice>
    )}
    <div className="card">
      <div className="card-head"><h2><ClipboardList {...ic} />العمليات</h2></div>
      {!c.movements.length ? <Empty>لا عمليات في هذه المدة</Empty> : (
        <div className="table-wrap"><table>
          <thead><tr><th>التاريخ</th><th>العملية</th><th>الموظف</th><th>رقم</th><th>التفاصيل</th><th>المبلغ</th><th>معه بعدها</th></tr></thead>
          <tbody>{c.movements.map((m: any) => (
            <tr key={`${m.kind}-${m.id}`}>
              <td>{fmtDateTime(m.at)}</td><td>{MOVE_AR[m.kind]}</td><td>{m.scanner_name}</td><td className="ltr">{m.ref}</td>
              <td className="small">{m.driver_name ?? m.note ?? '—'}</td>
              <td className="ltr"><b>{m.delta_minor > 0 ? '+' : '−'}{fmtMoney(Math.abs(m.delta_minor))}</b></td>
              <td>{fmtMoney(m.balance_minor)}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </div>
  </>;
}

