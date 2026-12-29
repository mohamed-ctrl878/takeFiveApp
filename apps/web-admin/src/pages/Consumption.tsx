import { useEffect, useState } from 'react';
import { Coffee, Package, PlusCircle, Receipt, UsersRound, UtensilsCrossed, X } from 'lucide-react';
import { Empty, ErrorBox, Field, fmtDateTime, fmtNum, ic, MEMBER_TYPE_AR, PageHead, Spinner, useLive, useLoad } from '@tf/web-common';
import { api } from '../lib';
import { Kpi, PeriodBar, periodOf, query, Select, useParams } from './Activity';
import { ALONE, bucketLabel, countScale, hourText, useWidth, WITH } from './Analytics';

/**
 * What left the kitchen and the cafe: finished items (bottles of water, cups of coffee), not raw materials.
 * Who got them, who gave them, when; filter by counter (food / drinks), item, cashier, person and how it was given.
 * Two series, the colours validated for colour-blind readers on the drivers page; every number is also in a table.
 */
const FOOD = WITH; // series 1: food counter
const DRINKS = ALONE; // series 2: drinks counter
const GRID = '#e4e7f1';
const TEXT2 = '#646b8a';

type Station = 'food' | 'drinks';
type Split = { meal: number; extra: number; points: number; cash: number };
type Report = {
  bucket: 'hour' | 'day' | 'week' | 'month';
  totals: Split & { units: number; orders: number; people: number; items: number; cashiers: number; food: number; drinks: number };
  series: { t: string; food: number; drinks: number }[];
  by_hour: { hour: number; food: number; drinks: number }[];
  items: (Split & { item_id: string; name: string; station: Station; units: number; people: number; orders: number; last_at: string })[];
  cashiers: (Split & { scanner_id: string; name: string; units: number; food: number; drinks: number; orders: number; people: number; last_at: string })[];
  people: { driver_id: string; name: string; member_type: string | null; plate: string | null; units: number; orders: number; extra: number; last_at: string; items: string }[];
  lines: (Split & { order_id: string; at: string; receipt_no: number | null; item_id: string; item: string; station: Station; units: number;
    driver_id: string; person: string; member_type: string | null; plate: string | null; scanner_id: string; cashier: string })[];
};

const STATION_AR: Record<Station, string> = { food: 'الطعام', drinks: 'المشروبات' };
const HOW: [string, string][] = [['meal', 'من الوجبة'], ['extra', 'زيادة فوق الوجبة'], ['points', 'بالنقاط'], ['cash', 'نقداً']];
/** «لوقت محلي» "2026-12-28T14:05" → readable. */
const localText = (t: string) => bucketLabel(t, 'hour', true).replace(/ · .*/, '') + ' ' + t.slice(11, 16);

function howText(l: Split) {
  const parts: string[] = [];
  if (l.meal) parts.push(`من الوجبة ${fmtNum(l.meal)}`);
  if (l.extra) parts.push(`زيادة ${fmtNum(l.extra)}`);
  if (l.points) parts.push(`بالنقاط ${fmtNum(l.points)}`);
  if (l.cash) parts.push(`نقداً ${fmtNum(l.cash)}`);
  return parts.join(' · ');
}

/** A name that filters the page by itself. */
const LINK = { background: 'none', border: 0, padding: 0, font: 'inherit', color: 'var(--navy)', cursor: 'pointer', textAlign: 'start' } as const;

const Dot = ({ s }: { s: Station }) => <span aria-hidden style={{ width: 10, height: 10, borderRadius: 3, background: s === 'food' ? FOOD : DRINKS, display: 'inline-block', marginInlineEnd: 6 }} />;

export function Consumption() {
  const p = useParams();
  const station = p.get('station') as Station | '';
  const f = { ...periodOf(p, 'today'), station: station || undefined, item_id: p.get('item_id'), scanner_id: p.get('scanner_id'), driver_id: p.get('driver_id'), how: p.get('how'), q: p.get('q'), branch_id: p.get('branch_id') };
  const q = query(f);
  const r = useLoad(() => api.get<Report>(`/v1/admin/reports/consumption?${q}`), [q]);
  const staff = useLoad(() => api.get<{ id: string; name: string; station: string }[]>('/v1/admin/staff'));
  const items = useLoad(() => api.get<{ id: string; name_ar: string; food_kind_id: string | null }[]>('/v1/admin/catalog-items'));
  useLive(api.live, ['orders'], () => r.reload(), { delay: 800 });
  useLive(api.live, ['staff', 'config'], () => Promise.all([staff.reload(), items.reload()]));
  const d = r.data;
  const person = p.get('driver_id') ? d?.people.find((x) => x.driver_id === p.get('driver_id'))?.name ?? d?.lines[0]?.person : null;

  return (
    <>
      <PageHead title="استهلاك المطبخ والكافيه" sub="المنتجات التي خرجت (وليس الخامات): كم خرج من كل صنف، لمن، ومن أخرجه، ومتى." />
      <div className="stack">
        <PeriodBar p={p} def="today" branch />
        <div className="card stack" style={{ gap: '.7rem' }} data-testid="consumption-filters">
          <div className="seg" role="group" aria-label="المكان" style={{ display: 'flex', maxWidth: 420 }}>
            {([['', 'الكل'], ['food', 'الطعام'], ['drinks', 'المشروبات']] as const).map(([k, t]) => (
              <button key={k} type="button" style={{ flex: 1 }} className={station === k ? 'on' : ''} onClick={() => p.set({ station: k || undefined })}>{t}</button>
            ))}
          </div>
          <div className="toolbar" style={{ margin: 0 }}>
            <Select p={p} k="item_id" label="الصنف" options={(items.data ?? []).filter((i) => i.food_kind_id || (d?.items ?? []).some((x) => x.item_id === i.id)).map((i) => [i.id, i.name_ar])} />
            <Select p={p} k="scanner_id" label="من أخرجه (الكاشير)" options={(staff.data ?? []).filter((s) => s.station === 'food' || s.station === 'drinks').map((s) => [s.id, `${s.name} (${STATION_AR[s.station as Station]})`])} />
            <Select p={p} k="how" label="طريقة الخروج" options={HOW} />
            <SearchBox p={p} />
          </div>
          {person && (
            <div className="row"><span className="chip">لـ {person}</span><button type="button" style={LINK} onClick={() => p.set({ driver_id: undefined })}><X {...ic} /> إلغاء</button></div>
          )}
        </div>

        {r.loading && !d ? <Spinner /> : r.error ? <ErrorBox error={r.error} /> : d && (
          <>
            <div className="grid stats" data-testid="consumption-kpis">
              <Kpi icon=<Package {...ic} /> v={fmtNum(d.totals.units)} k="قطعة خرجت" />
              <Kpi icon=<UtensilsCrossed {...ic} /> v={fmtNum(d.totals.food)} k="من الطعام" on={station === 'food'} onClick={() => p.set({ station: station === 'food' ? undefined : 'food' })} />
              <Kpi icon=<Coffee {...ic} /> v={fmtNum(d.totals.drinks)} k="من المشروبات" on={station === 'drinks'} onClick={() => p.set({ station: station === 'drinks' ? undefined : 'drinks' })} />
              <Kpi icon=<UsersRound {...ic} /> v={fmtNum(d.totals.people)} k="شخص استلم" />
              <Kpi icon=<Receipt {...ic} /> v={fmtNum(d.totals.orders)} k="مرة صرف" />
              <Kpi icon=<PlusCircle {...ic} /> v={fmtNum(d.totals.extra)} k="زيادة فوق الوجبة" on={p.get('how') === 'extra'} onClick={() => p.set({ how: p.get('how') === 'extra' ? undefined : 'extra' })} />
            </div>

            {!d.totals.units ? <div className="card"><Empty>لم يخرج شيء في هذه الفترة.</Empty></div> : (
              <>
                <div className="card stack">
                  <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
                    <b>ما خرج عبر الوقت ({d.bucket === 'hour' ? 'كل ساعة' : d.bucket === 'day' ? 'كل يوم' : d.bucket === 'week' ? 'كل أسبوع' : 'كل شهر'})</b>
                    <Legend station={station} />
                  </div>
                  <Columns cols={d.series.map((s) => ({ key: s.t, label: bucketLabel(s.t, d.bucket), tip: bucketLabel(s.t, d.bucket, true), food: s.food, drinks: s.drinks }))} />
                </div>

                <div className="card stack" data-testid="consumption-items">
                  <b>الأصناف التي خرجت</b>
                  <ItemBars items={d.items} onPick={(id) => p.set({ item_id: p.get('item_id') === id ? undefined : id })} />
                  <div className="table-wrap"><table>
                    <thead><tr><th>الصنف</th><th>المكان</th><th className="num">العدد</th><th className="num">من الوجبة</th><th className="num">زيادة</th><th className="num">بالنقاط</th><th className="num">نقداً</th><th className="num">لكم شخص</th><th>آخر مرة</th></tr></thead>
                    <tbody>{d.items.map((i) => (
                      <tr key={`${i.item_id}-${i.station}`}>
                        <td><button type="button" style={LINK} onClick={() => p.set({ item_id: i.item_id })}><b>{i.name}</b></button></td>
                        <td><Dot s={i.station} />{STATION_AR[i.station]}</td>
                        <td className="num"><b>{fmtNum(i.units)}</b></td>
                        <td className="num">{fmtNum(i.meal)}</td><td className="num">{fmtNum(i.extra)}</td>
                        <td className="num">{fmtNum(i.points)}</td><td className="num">{fmtNum(i.cash)}</td>
                        <td className="num">{fmtNum(i.people)}</td><td className="muted small">{localText(i.last_at)}</td>
                      </tr>))}</tbody>
                  </table></div>
                </div>

                <div className="grid-2" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', gap: '1rem' }}>
                  <div className="card stack" data-testid="consumption-cashiers">
                    <b>من أخرجها</b>
                    <div className="table-wrap"><table>
                      <thead><tr><th>الكاشير</th><th className="num">العدد</th><th className="num">طعام</th><th className="num">مشروبات</th><th className="num">زيادة</th><th className="num">مرات</th></tr></thead>
                      <tbody>{d.cashiers.map((c) => (
                        <tr key={c.scanner_id}>
                          <td><button type="button" style={LINK} onClick={() => p.set({ scanner_id: c.scanner_id })}><b>{c.name}</b></button><div className="muted small">آخرها {localText(c.last_at)}</div></td>
                          <td className="num"><b>{fmtNum(c.units)}</b></td><td className="num">{fmtNum(c.food)}</td><td className="num">{fmtNum(c.drinks)}</td>
                          <td className="num">{c.extra ? <b style={{ color: 'var(--warn, #a15c00)' }}>{fmtNum(c.extra)}</b> : '٠'}</td><td className="num">{fmtNum(c.orders)}</td>
                        </tr>))}</tbody>
                    </table></div>
                  </div>
                  <div className="card stack">
                    <b>أوقات الذروة (مجموع الفترة لكل ساعة)</b>
                    <Columns height={200} maxLabels={8} cols={d.by_hour.map((h) => ({ key: String(h.hour), label: hourText(h.hour), tip: `من ${hourText(h.hour)}`, food: h.food, drinks: h.drinks }))} />
                  </div>
                </div>

                <div className="card stack" data-testid="consumption-people">
                  <b>لمن خرجت {d.people.length >= 100 ? '(أعلى ١٠٠)' : ''}</b>
                  <div className="table-wrap"><table>
                    <thead><tr><th>الشخص</th><th>ما استلمه</th><th className="num">العدد</th><th className="num">زيادة</th><th className="num">مرات</th><th>آخر مرة</th></tr></thead>
                    <tbody>{d.people.map((x) => (
                      <tr key={x.driver_id}>
                        <td><button type="button" style={LINK} onClick={() => p.set({ driver_id: x.driver_id })}><b>{x.name}</b></button>
                          <div className="muted small">{x.member_type ? MEMBER_TYPE_AR[x.member_type as keyof typeof MEMBER_TYPE_AR] : ''}{x.plate ? ` · ${x.plate}` : ''}</div></td>
                        <td className="small">{x.items}</td>
                        <td className="num"><b>{fmtNum(x.units)}</b></td><td className="num">{fmtNum(x.extra)}</td><td className="num">{fmtNum(x.orders)}</td>
                        <td className="muted small">{localText(x.last_at)}</td>
                      </tr>))}</tbody>
                  </table></div>
                </div>

                <div className="card stack" data-testid="consumption-lines">
                  <b>السجل: كل ما خرج {d.lines.length >= 200 ? '(آخر ٢٠٠)' : ''}</b>
                  <div className="table-wrap"><table>
                    <thead><tr><th>الوقت</th><th>الصنف</th><th className="num">العدد</th><th>الطريقة</th><th>لمن</th><th>من أخرجه</th><th className="num">الإيصال</th></tr></thead>
                    <tbody>{d.lines.map((l) => (
                      <tr key={`${l.order_id}-${l.item_id}`}>
                        <td className="small">{fmtDateTime(l.at)}</td>
                        <td><Dot s={l.station} />{l.item}</td>
                        <td className="num"><b>{fmtNum(l.units)}</b></td>
                        <td className="small">{howText(l)}</td>
                        <td><button type="button" style={LINK} onClick={() => p.set({ driver_id: l.driver_id })}>{l.person}</button>{l.plate ? <div className="muted small">{l.plate}</div> : null}</td>
                        <td>{l.cashier}</td>
                        <td className="num muted">{l.receipt_no ? fmtNum(l.receipt_no) : '—'}</td>
                      </tr>))}</tbody>
                  </table></div>
                </div>
              </>
            )}
          </>
        )}
      </div>
    </>
  );
}

function SearchBox({ p }: { p: ReturnType<typeof useParams> }) {
  const [v, setV] = useState(p.get('q'));
  useEffect(() => { const t = setTimeout(() => { if (v !== p.get('q')) p.set({ q: v.trim() || undefined }); }, 400); return () => clearTimeout(t); }, [v]);
  return <Field label="بحث عن شخص (الاسم أو الهاتف أو اللوحة أو رقم الإيصال)"><input type="search" value={v} onChange={(e) => setV(e.target.value)} placeholder="اكتب للبحث" /></Field>;
}

function Legend({ station }: { station: Station | '' }) {
  const key = (c: string, t: string) => <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><span style={{ width: 12, height: 12, borderRadius: 3, background: c }} />{t}</span>;
  return <div className="row small" style={{ gap: 16, flexWrap: 'wrap' }}>{station !== 'drinks' && key(FOOD, 'الطعام')}{station !== 'food' && key(DRINKS, 'المشروبات')}</div>;
}

/** One bar per item, longest first; the number sits beside the bar in the text colour. Click an item to filter by it. */
function ItemBars({ items, onPick }: { items: Report['items']; onPick: (id: string) => void }) {
  const max = Math.max(1, ...items.map((i) => i.units));
  return (
    <div className="stack" style={{ gap: 6 }} role="list" aria-label="عدد ما خرج من كل صنف">
      {items.slice(0, 15).map((i) => (
        <button key={`${i.item_id}-${i.station}`} role="listitem" type="button" onClick={() => onPick(i.item_id)} title={`${i.name}: ${fmtNum(i.units)} — ${howText(i)}`}
          style={{ display: 'grid', gridTemplateColumns: 'minmax(90px, 160px) 1fr 56px', alignItems: 'center', gap: 10, background: 'none', border: 0, padding: 0, font: 'inherit', cursor: 'pointer', textAlign: 'start', color: 'var(--ink)' }}>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{i.name}</span>
          <span style={{ height: 14, background: 'var(--line, #eef0f6)', borderRadius: 4, overflow: 'hidden' }}>
            <span style={{ display: 'block', height: '100%', width: `${(i.units / max) * 100}%`, background: i.station === 'food' ? FOOD : DRINKS, borderRadius: 4 }} />
          </span>
          <b style={{ fontVariantNumeric: 'tabular-nums' }}>{fmtNum(i.units)}</b>
        </button>
      ))}
    </div>
  );
}

type Col = { key: string; label: string; tip: string; food: number; drinks: number };

/** Stacked columns: food on the baseline, drinks above it, drawn right to left like the page. Hover or focus for the numbers. */
function Columns({ cols, height = 240, maxLabels = 8 }: { cols: Col[]; height?: number; maxLabels?: number }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const left = 8, right = 40, top = 10, bottom = 28;
  const plotW = width - left - right, plotH = height - top - bottom;
  const { max, ticks } = countScale(Math.max(0, ...cols.map((c) => c.food + c.drinks)));
  const slot = plotW / Math.max(1, cols.length);
  const barW = Math.max(1, Math.min(24, slot * 0.72));
  const gap = slot >= 6 ? 2 : 0;
  const y = (v: number) => top + plotH - (v / max) * plotH;
  const slotX = (i: number) => left + (cols.length - 1 - i) * slot;
  const every = Math.max(1, Math.ceil(cols.length / maxLabels));
  const seg = (x: number, y0: number, y1: number, round: boolean) => {
    const hgt = y0 - y1;
    if (hgt <= 0) return '';
    const r = round ? Math.min(4, barW / 2, hgt) : 0;
    return `M${x},${y0}V${y1 + r}${r ? `Q${x},${y1} ${x + r},${y1}` : ''}H${x + barW - r}${r ? `Q${x + barW},${y1} ${x + barW},${y1 + r}` : ''}V${y0}Z`;
  };
  const h = hover !== null ? cols[hover] : null;
  const tipW = 170;
  return (
    <div ref={ref} style={{ position: 'relative', direction: 'ltr' }} onMouseLeave={() => setHover(null)}>
      <svg width={width} height={height} role="group" aria-label="ما خرج عبر الوقت: طعام ومشروبات" style={{ display: 'block', fontFamily: 'inherit' }}>
        {ticks.map((v) => (
          <g key={v}>
            <line x1={left} x2={width - right} y1={y(v)} y2={y(v)} stroke={GRID} strokeWidth={1} />
            <text x={width - right + 6} y={y(v) + 4} fontSize={11} fill={TEXT2} style={{ fontVariantNumeric: 'tabular-nums' }}>{v.toLocaleString('ar-EG')}</text>
          </g>
        ))}
        {cols.map((c, i) => {
          const x = slotX(i) + (slot - barW) / 2;
          const base = y(0), mid = y(c.food), topY = y(c.food + c.drinks);
          return (
            <g key={c.key} opacity={hover !== null && hover !== i ? 0.45 : 1}>
              <path d={seg(x, base, mid, c.drinks === 0)} fill={FOOD} />
              {c.drinks > 0 && <path d={seg(x, c.food > 0 ? mid - gap : base, topY, true)} fill={DRINKS} />}
              {i % every === 0 && <text x={slotX(i) + slot / 2} y={height - 8} textAnchor="middle" fontSize={11} fill={TEXT2}>{c.label}</text>}
            </g>
          );
        })}
        {cols.map((c, i) => (
          <rect key={`hit-${c.key}`} x={slotX(i)} y={top} width={slot} height={plotH} fill="transparent" tabIndex={0} role="img"
            aria-label={`${c.tip}: طعام ${c.food}، مشروبات ${c.drinks}`}
            onMouseMove={() => setHover(i)} onFocus={() => setHover(i)} onBlur={() => setHover(null)} style={{ outline: 'none' }} />
        ))}
        <line x1={left} x2={width - right} y1={y(0)} y2={y(0)} stroke="#c9cede" strokeWidth={1} />
      </svg>
      {h && hover !== null && (
        <div role="status" style={{ position: 'absolute', top: 0, left: Math.min(Math.max(4, slotX(hover) + slot / 2 - tipW / 2), width - tipW - 4), width: tipW, direction: 'rtl', pointerEvents: 'none', background: 'var(--surface)', border: '1px solid var(--line)', borderRadius: 10, boxShadow: 'var(--shadow)', padding: '.5rem .65rem', fontSize: '.85rem', zIndex: 2 }}>
          <div style={{ fontWeight: 800, marginBottom: 4 }}>{h.tip}</div>
          <div className="row" style={{ justifyContent: 'space-between' }}><span><Dot s="food" />الطعام</span><b>{fmtNum(h.food)}</b></div>
          <div className="row" style={{ justifyContent: 'space-between' }}><span><Dot s="drinks" />المشروبات</span><b>{fmtNum(h.drinks)}</b></div>
          <div className="row" style={{ justifyContent: 'space-between', borderTop: '1px solid var(--line)', marginTop: 4, paddingTop: 4 }}><span className="muted small">الإجمالي</span><b>{fmtNum(h.food + h.drinks)}</b></div>
        </div>
      )}
    </div>
  );
}
