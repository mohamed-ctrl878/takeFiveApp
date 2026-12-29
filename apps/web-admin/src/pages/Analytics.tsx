import { useEffect, useMemo, useRef, useState } from 'react';
import { Clock, Footprints, Search, Truck, UsersRound, User, X } from 'lucide-react';
import { Empty, ErrorBox, Field, fmtNum, ic, PageHead, Spinner, useLive, useLoad } from '@tf/web-common';
import { api } from '../lib';
import { Kpi, PeriodBar, periodOf, query, useParams } from './Activity';

/**
 * Driver flow: arrivals over time, split into «with passengers» and «alone», for all drivers, one, or a group.
 * Two series, colors validated for color-blind readers; every number is also in the tables below the charts.
 */
export const WITH = '#257de0'; // series 1: arrived with passengers
export const ALONE = '#f47230'; // series 2: arrived alone (empty)
const GRID = '#e4e7f1';
const TEXT2 = '#646b8a';

type Counts = { with_passengers: number; alone: number };
type Flow = {
  bucket: 'hour' | 'day' | 'week' | 'month';
  from: string | null; to: string | null;
  totals: Counts & { total: number; drivers: number };
  series: (Counts & { t: string })[];
  by_hour: (Counts & { hour: number })[];
  by_weekday: (Counts & { day: number })[];
  by_driver: (Counts & { driver_id: string; driver_name: string; plate: string | null; total: number; last_at: string })[];
  selected: { driver_id: string; driver_name: string; plate: string | null }[];
};

const AR = 'ar-EG';
const pct = (part: number, whole: number) => (whole ? Math.round((part / whole) * 1000) / 10 : 0);
const fmtPct = (n: number) => `${n.toLocaleString(AR, { maximumFractionDigits: 1 })}٪`;
const WEEKDAYS = ['السبت', 'الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة'];
const WEEKDAYS_SHORT = ['سبت', 'أحد', 'اثنين', 'ثلاثاء', 'أربعاء', 'خميس', 'جمعة'];
export const hourText = (h: number) => `${((h + 11) % 12 + 1).toLocaleString(AR)} ${h < 12 ? 'ص' : 'م'}`;
const BUCKET_AR = { hour: 'كل ساعة', day: 'كل يوم', week: 'كل أسبوع', month: 'كل شهر' } as const;

/** Label of a time column, in the rest's local time ("2026-12-16T14:00"). */
export function bucketLabel(t: string, b: Flow['bucket'], long = false) {
  const [d, time] = t.split('T');
  const [y, m, day] = d!.split('-').map(Number);
  const date = new Date(Date.UTC(y!, m! - 1, day!));
  const dm = date.toLocaleDateString(AR, { day: 'numeric', month: long ? 'long' : 'numeric', timeZone: 'UTC' });
  if (b === 'hour') { const h = Number(time!.slice(0, 2)); return long ? `${dm} · ${hourText(h)}` : hourText(h); }
  if (b === 'day') return long ? `${WEEKDAYS[(date.getUTCDay() + 1) % 7]} ${dm}` : dm;
  if (b === 'week') return long ? `أسبوع يبدأ ${dm}` : dm;
  return date.toLocaleDateString(AR, { month: long ? 'long' : 'short', year: 'numeric', timeZone: 'UTC' });
}

/** About four clean steps (1, 2, 5 × 10ⁿ, whole numbers) from zero to just above the largest column. */
export function countScale(v: number) {
  if (v <= 0) return { max: 1, ticks: [0, 1] };
  const raw = v / 4, p = 10 ** Math.floor(Math.log10(raw));
  const step = Math.max(1, [1, 2, 5, 10].find((x) => x * p >= raw)! * p);
  const max = Math.ceil(v / step) * step;
  return { max, ticks: Array.from({ length: max / step + 1 }, (_, i) => i * step) };
}

export function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [w, setW] = useState(600);
  useEffect(() => {
    if (!ref.current) return;
    const o = new ResizeObserver(([e]) => setW(Math.max(260, Math.floor(e!.contentRect.width))));
    o.observe(ref.current);
    return () => o.disconnect();
  }, []);
  return [ref, w] as const;
}

type Col = Counts & { key: string; label: string; short?: string; tip: string };

/**
 * Stacked columns: «with passengers» on the baseline, «alone» above it. Count or share (100%). Hover or focus a column for its numbers.
 * Drawn right to left like the page: the first period is on the right, the value axis on the right edge.
 */
function StackedColumns({ cols, mode, height = 260, maxLabels = 8 }: { cols: Col[]; mode: 'count' | 'share'; height?: number; maxLabels?: number }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const left = 8, right = 40, top = 10, bottom = 28;
  const plotW = width - left - right, plotH = height - top - bottom;
  const { max, ticks } = mode === 'share' ? { max: 100, ticks: [0, 25, 50, 75, 100] } : countScale(Math.max(0, ...cols.map((c) => c.with_passengers + c.alone)));
  const slot = plotW / Math.max(1, cols.length);
  const barW = Math.max(1, Math.min(24, slot * 0.72));
  const gap = slot >= 6 ? 2 : 0;
  const y = (v: number) => top + plotH - (v / max) * plotH;
  const slotX = (i: number) => left + (cols.length - 1 - i) * slot; // right to left
  const every = Math.max(1, Math.ceil(cols.length / maxLabels));
  const h = hover !== null ? cols[hover] : null;

  // A column: square at the baseline, 4px rounded top on the upper segment.
  const seg = (x: number, y0: number, y1: number, round: boolean) => {
    const hgt = y0 - y1;
    if (hgt <= 0) return '';
    const r = round ? Math.min(4, barW / 2, hgt) : 0;
    return `M${x},${y0}V${y1 + r}${r ? `Q${x},${y1} ${x + r},${y1}` : ''}H${x + barW - r}${r ? `Q${x + barW},${y1} ${x + barW},${y1 + r}` : ''}V${y0}Z`;
  };

  return (
    <div ref={ref} style={{ position: 'relative', direction: 'ltr' }} onMouseLeave={() => setHover(null)}>
      <svg width={width} height={height} role="group" aria-label="عدد الوصول عبر الوقت: معه ركاب وفارغ" style={{ display: 'block', fontFamily: 'inherit' }}>
        {ticks.map((v) => (
          <g key={v}>
            <line x1={left} x2={width - right} y1={y(v)} y2={y(v)} stroke={GRID} strokeWidth={1} />
            <text x={width - right + 6} y={y(v) + 4} textAnchor="start" fontSize={11} fill={TEXT2} style={{ fontVariantNumeric: 'tabular-nums' }}>
              {mode === 'share' ? `${v.toLocaleString(AR)}٪` : v.toLocaleString(AR)}
            </text>
          </g>
        ))}
        {cols.map((c, i) => {
          const total = c.with_passengers + c.alone;
          const a = mode === 'share' ? pct(c.with_passengers, total) : c.with_passengers;
          const b = mode === 'share' ? (total ? 100 - a : 0) : c.alone;
          const x = slotX(i) + (slot - barW) / 2;
          const base = y(0), mid = y(a), topY = y(a + b);
          const dim = hover !== null && hover !== i ? 0.45 : 1;
          return (
            <g key={c.key} opacity={dim}>
              <path d={seg(x, base, mid, b === 0)} fill={WITH} />
              {b > 0 && <path d={seg(x, a > 0 ? mid - gap : base, topY, true)} fill={ALONE} />}
              {i % every === 0 && (
                <text x={slotX(i) + slot / 2} y={height - 8} textAnchor="middle" fontSize={11} fill={TEXT2}>{c.short && slot < 52 ? c.short : c.label}</text>
              )}
            </g>
          );
        })}
        {/* Hit targets: the whole column slot, bigger than the bar. */}
        {cols.map((c, i) => (
          <rect key={`hit-${c.key}`} x={slotX(i)} y={top} width={slot} height={plotH} fill="transparent" tabIndex={0} role="img"
            aria-label={`${c.tip}: معه ركاب ${c.with_passengers}، فارغ ${c.alone}`}
            onMouseMove={() => setHover(i)} onFocus={() => setHover(i)} onBlur={() => setHover(null)} style={{ outline: 'none' }} />
        ))}
        <line x1={left} x2={width - right} y1={y(0)} y2={y(0)} stroke="#c9cede" strokeWidth={1} />
      </svg>
      {h && hover !== null && <Tooltip col={h} x={slotX(hover) + slot / 2} width={width} />}
    </div>
  );
}

function Tooltip({ col, x, width }: { col: Col; x: number; width: number }) {
  const total = col.with_passengers + col.alone;
  const w = 190;
  const leftPx = Math.min(Math.max(4, x - w / 2), width - w - 4);
  const row = (color: string, name: string, v: number) => (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
      <span style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--muted)', fontSize: '.8rem' }}>
        <span style={{ width: 12, height: 2, background: color, borderRadius: 1, display: 'inline-block' }} />{name}
      </span>
      <b style={{ fontVariantNumeric: 'tabular-nums' }}>{fmtNum(v)} <span className="muted small">({fmtPct(pct(v, total))})</span></b>
    </div>
  );
  return (
    <div role="status" style={{ position: 'absolute', top: 0, left: leftPx, width: w, direction: 'rtl', pointerEvents: 'none', background: 'var(--surface)', border: '1px solid var(--line)', borderRadius: 10, boxShadow: 'var(--shadow)', padding: '.5rem .65rem', fontSize: '.85rem', zIndex: 2 }}>
      <div style={{ fontWeight: 800, marginBottom: 4 }}>{col.tip}</div>
      {row(WITH, 'معه ركاب', col.with_passengers)}
      {row(ALONE, 'فارغ (وحده)', col.alone)}
      <div style={{ borderTop: '1px solid var(--line)', marginTop: 4, paddingTop: 4, display: 'flex', justifyContent: 'space-between' }}>
        <span className="muted small">الإجمالي</span><b>{fmtNum(total)}</b>
      </div>
    </div>
  );
}

function Legend() {
  const key = (c: string, t: string) => <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><span style={{ width: 12, height: 12, borderRadius: 3, background: c }} />{t}</span>;
  return <div className="row small" style={{ gap: 16, color: 'var(--ink)', flexWrap: 'wrap' }}>{key(WITH, 'معه ركاب')}{key(ALONE, 'فارغ (وحده)')}</div>;
}

/** One whole split in two: the share of each kind printed inside its block when it fits. */
function SplitBar({ c }: { c: Counts }) {
  const total = c.with_passengers + c.alone;
  if (!total) return null;
  const a = pct(c.with_passengers, total), b = Math.round((100 - a) * 10) / 10;
  // The percentages sit under the bar in the text colour: white on these series colours is below 4.5:1 contrast.
  const block = (v: number, color: string, label: string) => v > 0 && (
    <div title={`${label}: ${fmtPct(v)}`} style={{ flex: `${v} 1 0`, background: color, borderRadius: 4, minWidth: 0 }} />
  );
  const value = (v: number) => v > 0 && (
    <div style={{ flex: `${v} 1 0`, minWidth: 0, paddingInline: 2, fontWeight: 800, fontSize: '.85rem', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
      {v >= 12 ? fmtPct(v) : ''}
    </div>
  );
  return (
    <div role="img" aria-label={`معه ركاب ${fmtPct(a)}، فارغ ${fmtPct(b)}`}>
      <div style={{ display: 'flex', gap: 2, height: 20 }}>{block(a, WITH, 'معه ركاب')}{block(b, ALONE, 'فارغ')}</div>
      <div style={{ display: 'flex', gap: 2, marginTop: 4 }} aria-hidden>{value(a)}{value(b)}</div>
    </div>
  );
}

/** Thin share bar for a table row. */
function MiniSplit({ c }: { c: Counts }) {
  const total = c.with_passengers + c.alone;
  const a = pct(c.with_passengers, total);
  return (
    <div style={{ display: 'flex', gap: 2, height: 8, minWidth: 90 }} aria-hidden>
      {a > 0 && <div style={{ flex: `${a} 1 0`, background: WITH, borderRadius: 4 }} />}
      {a < 100 && total > 0 && <div style={{ flex: `${100 - a} 1 0`, background: ALONE, borderRadius: 4 }} />}
    </div>
  );
}

/** Pick one driver or a group: search by name, plate or phone. */
function DriverPicker({ ids, selected, onChange }: { ids: string[]; selected: Flow['selected']; onChange: (ids: string[]) => void }) {
  const [q, setQ] = useState('');
  const [found, setFound] = useState<{ id: string; name: string; plate: string | null }[]>([]);
  useEffect(() => {
    if (q.trim().length < 2) { setFound([]); return; }
    const t = setTimeout(() => {
      void api.get<any[]>(`/v1/admin/drivers?${query({ q: q.trim(), member_type: 'driver' })}`)
        .then((r) => setFound(r.filter((d) => !ids.includes(d.id)).slice(0, 8))).catch(() => setFound([]));
    }, 300);
    return () => clearTimeout(t);
  }, [q, ids.join(',')]);
  const name = (id: string) => selected.find((s) => s.driver_id === id);
  return (
    <div className="stack" style={{ gap: 8, flex: '1 1 320px' }}>
      <div style={{ position: 'relative' }}>
        <Field label="السائقون (واحد أو مجموعة)">
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={ids.length ? 'أضف سائقاً آخر…' : 'كل السائقين · اكتب اسماً أو لوحة لاختيار سائق'} />
        </Field>
          {found.length > 0 && (
            <div className="card" style={{ position: 'absolute', insetInline: 0, top: '100%', zIndex: 5, padding: 4, marginTop: 4, boxShadow: 'var(--shadow-lg)' }}>
              {found.map((d) => (
                <button key={d.id} type="button" className="btn ghost block" style={{ justifyContent: 'flex-start', minHeight: 40 }}
                  onClick={() => { onChange([...ids, d.id]); setQ(''); setFound([]); }}>
                  <b>{d.name}</b><span className="muted small">{d.plate ?? ''}</span>
                </button>
              ))}
            </div>
          )}
      </div>
      {ids.length > 0 && (
        <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
          {ids.map((id) => (
            <span key={id} className="chip" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              {name(id)?.driver_name ?? '…'}{name(id)?.plate ? <span className="muted"> · {name(id)!.plate}</span> : null}
              <button type="button" aria-label={`إزالة ${name(id)?.driver_name ?? ''}`} onClick={() => onChange(ids.filter((x) => x !== id))}
                style={{ border: 0, background: 'none', cursor: 'pointer', padding: 2, display: 'inline-flex' }}><X {...ic} width={14} height={14} /></button>
            </span>
          ))}
          <button type="button" className="btn small ghost" onClick={() => onChange([])}>كل السائقين</button>
        </div>
      )}
    </div>
  );
}

export function Analytics() {
  const p = useParams();
  const per = periodOf(p);
  const ids = p.get('drivers').split(',').filter(Boolean);
  const bucket = p.get('bucket', 'auto');
  const mode = (p.get('mode', 'count') === 'share' ? 'share' : 'count') as 'count' | 'share';
  const q = query({ ...per, driver_ids: ids.join(',') || undefined, bucket: bucket === 'auto' ? undefined : bucket, branch_id: p.get('branch_id') });
  const flow = useLoad(() => api.get<Flow>(`/v1/admin/reports/flow?${q}`), [q]);
  useLive(api.live, ['visits'], flow.reload, { delay: 1000 });
  const f = flow.data;
  const t = f?.totals;

  const series = useMemo<Col[]>(() => (f?.series ?? []).map((s) => ({ ...s, key: s.t, label: bucketLabel(s.t, f!.bucket), tip: bucketLabel(s.t, f!.bucket, true) })), [f]);
  const hours = useMemo<Col[]>(() => (f?.by_hour ?? []).map((h) => ({ ...h, key: String(h.hour), label: hourText(h.hour), tip: `الساعة ${hourText(h.hour)}` })), [f]);
  const days = useMemo<Col[]>(() => (f?.by_weekday ?? []).map((d) => ({ ...d, key: String(d.day), label: WEEKDAYS[d.day]!, short: WEEKDAYS_SHORT[d.day]!, tip: WEEKDAYS[d.day]! })), [f]);
  const peak = (cs: Col[]) => cs.reduce<Col | null>((m, c) => (c.with_passengers + c.alone > (m ? m.with_passengers + m.alone : 0) ? c : m), null);
  const peakHour = peak(hours), peakDay = peak(days);

  const segBtn = (k: string, v: string, label: string, def: string) => (
    <button key={v} type="button" aria-pressed={p.get(k, def) === v} className={p.get(k, def) === v ? 'on' : ''} onClick={() => p.set({ [k]: v === def ? undefined : v })}>{label}</button>
  );

  return (
    <div className="stack">
      <PageHead title="تحليل حركة السائقين" sub="متى يصل السائقون، ومن يأتي ومعه ركاب ومن يأتي فارغاً، لكل السائقين أو لسائق أو مجموعة تختارها" />
      <PeriodBar p={p} branch />
      <div className="card">
        <div className="toolbar" style={{ margin: 0, alignItems: 'flex-end' }}>
          <DriverPicker ids={ids} selected={f?.selected ?? []} onChange={(n) => p.set({ drivers: n.join(',') || undefined })} />
          <div className="stack" style={{ gap: 6 }}>
            <span className="field-label" id="flow-bucket">تقسيم الوقت</span>
            <div className="seg" role="group" aria-labelledby="flow-bucket">{[['auto', 'تلقائي'], ['hour', 'ساعة'], ['day', 'يوم'], ['week', 'أسبوع'], ['month', 'شهر']].map(([v, l]) => segBtn('bucket', v!, l!, 'auto'))}</div>
          </div>
          <div className="stack" style={{ gap: 6 }}>
            <span className="field-label" id="flow-mode">العرض</span>
            <div className="seg" role="group" aria-labelledby="flow-mode">{segBtn('mode', 'count', 'العدد', 'count')}{segBtn('mode', 'share', 'النسبة ٪', 'count')}</div>
          </div>
        </div>
      </div>
      <ErrorBox error={flow.error} />
      {!f ? <Spinner /> : (
        <div className="stack" style={{ opacity: flow.loading ? 0.6 : 1, transition: 'opacity .2s' }}>
          <div className="stats">
            <Kpi icon={<Footprints {...ic} />} v={fmtNum(t!.total)} k={`مرة وصول · ${fmtNum(t!.drivers)} سائق`} />
            <Kpi icon={<UsersRound {...ic} />} v={fmtPct(pct(t!.with_passengers, t!.total))} k={`معه ركاب · ${fmtNum(t!.with_passengers)} مرة`} />
            <Kpi icon={<User {...ic} />} v={fmtPct(pct(t!.alone, t!.total))} k={`فارغ (وحده) · ${fmtNum(t!.alone)} مرة`} />
            <Kpi icon={<Clock {...ic} />} v={peakHour ? hourText(Number(peakHour.key)) : '—'} k={peakHour ? `أكثر ساعة وصولاً · ${peakDay ? `أكثر يوم: ${peakDay.label}` : ''}` : 'أكثر ساعة وصولاً'} />
          </div>

          {!t!.total ? <Empty icon={<Truck {...ic} />}>لا يوجد وصول لسائقين بهذه الفلاتر</Empty> : (
            <>
              <div className="card stack" style={{ gap: 10 }}>
                <div className="card-head" style={{ margin: 0 }}><h2>توزيع الوصول</h2><Legend /></div>
                <SplitBar c={t!} />
              </div>

              <div className="card stack" style={{ gap: 10 }}>
                <div className="card-head" style={{ margin: 0 }}>
                  <h2>الحركة عبر الوقت</h2>
                  <span className="muted small">{BUCKET_AR[f.bucket]}{bucket !== 'auto' && bucket !== f.bucket ? ' (الفترة طويلة على التقسيم المختار)' : ''}</span>
                </div>
                <Legend />
                <StackedColumns cols={series} mode={mode} />
                <details>
                  <summary className="muted">عرض كجدول</summary>
                  <div className="table-wrap" style={{ maxHeight: 360, overflow: 'auto' }}><table>
                    <thead><tr><th>الوقت</th><th className="num">معه ركاب</th><th className="num">فارغ</th><th className="num">الإجمالي</th><th className="num">نسبة معه ركاب</th></tr></thead>
                    <tbody>{series.filter((c) => c.with_passengers + c.alone > 0).map((c) => (
                      <tr key={c.key}><td>{c.tip}</td><td className="num">{fmtNum(c.with_passengers)}</td><td className="num">{fmtNum(c.alone)}</td>
                        <td className="num"><b>{fmtNum(c.with_passengers + c.alone)}</b></td><td className="num">{fmtPct(pct(c.with_passengers, c.with_passengers + c.alone))}</td></tr>
                    ))}</tbody>
                  </table></div>
                </details>
              </div>

              <div className="grid-2" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 420px), 1fr))', gap: '1rem' }}>
                <div className="card stack" style={{ gap: 10, marginTop: 0 }}>
                  <div className="card-head" style={{ margin: 0 }}><h2>ساعات اليوم</h2></div>
                  <StackedColumns cols={hours} mode={mode} height={220} maxLabels={6} />
                </div>
                <div className="card stack" style={{ gap: 10, marginTop: 0 }}>
                  <div className="card-head" style={{ margin: 0 }}><h2>أيام الأسبوع</h2></div>
                  <StackedColumns cols={days} mode={mode} height={220} />
                </div>
              </div>

              <div className="card">
                <div className="card-head"><h2>{ids.length ? 'السائقون المختارون' : 'كل سائق'}</h2><span className="muted small">اضغط على سائق لإضافته للمقارنة أو إزالته</span></div>
                <div className="table-wrap"><table>
                  <thead><tr><th>السائق</th><th className="num">مرات الوصول</th><th className="num">معه ركاب</th><th className="num">فارغ</th><th>نسبة معه ركاب</th><th className="num">من كل الحركة</th></tr></thead>
                  <tbody>{f.by_driver.map((d) => {
                    const on = ids.includes(d.driver_id);
                    return (
                      <tr key={d.driver_id} style={{ cursor: 'pointer', background: on ? 'var(--navy-soft)' : undefined }}
                        onClick={() => p.set({ drivers: (on ? ids.filter((x) => x !== d.driver_id) : [...ids, d.driver_id]).join(',') || undefined })}>
                        <td><b>{d.driver_name}</b><div className="muted small">{d.plate ?? ''}</div></td>
                        <td className="num"><b>{fmtNum(d.total)}</b></td>
                        <td className="num">{fmtNum(d.with_passengers)}</td>
                        <td className="num">{fmtNum(d.alone)}</td>
                        <td><div className="row" style={{ gap: 8 }}><MiniSplit c={d} /><span className="small" style={{ minWidth: 44 }}>{fmtPct(pct(d.with_passengers, d.total))}</span></div></td>
                        <td className="num">{fmtPct(pct(d.total, t!.total))}</td>
                      </tr>
                    );
                  })}</tbody>
                </table></div>
                {f.by_driver.length >= 100 && <p className="muted small">يظهر أكثر ١٠٠ سائق وصولاً. ابحث عن سائق بالاسم لاختياره.</p>}
              </div>
            </>
          )}
        </div>
      )}
      <p className="muted small" style={{ margin: 0 }}><Search {...ic} width={14} height={14} /> السائقون فقط (المرافقون لا يُحسبون). «فارغ» = وصل وحده وأخذ نقاطاً فقط، «معه ركاب» = وصل بوفد وأخذ نقاطاً ونقدياً. الزيارات المسجلة بدون مكافأة لا تدخل هنا.</p>
    </div>
  );
}
