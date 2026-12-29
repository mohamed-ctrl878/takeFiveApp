import { useEffect, useState } from 'react';
import { Gauge, ListChecks, Plus, Save, UtensilsCrossed, Wallet } from 'lucide-react';
import { ErrorBox, fmtMoney, fmtNum, fmtPoints, ic, Notice, PageHead, Spinner, toast, toMinor, useLive, useLoad } from '@tf/web-common';
import { api, isOwner, latinNumber } from '../lib';

const CONTEXTS = [
  { key: 'reward_extra', title: 'زيادة على المكافأة عند البوابة', hint: 'يختار منها موظف الإكرامية عند إضافة نقاط أو مال فوق الجدول' },
  { key: 'food_extra', title: 'طعام زيادة عند المطبخ', hint: 'يختار منها كاشير الطعام والمشروبات عند صرف أكثر من الوجبة' },
  { key: 'grant', title: 'إضافة رصيد يدوياً', hint: 'يختار منها الكاشير عند طلب إضافة نقاط أو مال لسائق' },
  { key: 'deduct', title: 'خصم من الرصيد يدوياً', hint: 'يختار منها موظف الإكرامية عند خصم نقاط أو مال من سائق' },
  { key: 'identify', title: 'خدمة سائق بدون هاتف', hint: 'يختار منها الكاشير عند طلب موافقتك لخدمة سائق بدون هاتف ولا رقم سري' },
] as const;
type ContextKey = (typeof CONTEXTS)[number]['key'];

const pounds = (minor: number) => (minor / 100).toString();
const parsePoints = (s: string) => (/^\d+$/.test(latinNumber(s)) ? Number(latinNumber(s)) : null);
const parseMinor = (s: string) => (/^\d+(\.\d{1,2})?$/.test(latinNumber(s)) ? toMinor(latinNumber(s)) : null);

/** One number that saves by itself: the save button appears only when it changed and is valid. */
function LimitInput({ value, money, unit, label, disabled, onSave }: {
  value: number; money?: boolean; unit?: string; label: string; disabled?: boolean; onSave: (v: number) => Promise<unknown>;
}) {
  const shown = money ? pounds(value) : String(value);
  const [text, setText] = useState(shown);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setText(shown); }, [shown]);
  const parsed = money ? parseMinor(text) : parsePoints(text);
  const changed = parsed !== null && parsed !== value;
  const save = async () => {
    if (!changed || parsed === null) return;
    setBusy(true);
    try { await onSave(parsed); toast(`تم حفظ: ${label}`); } catch (e: any) { toast(e?.message ?? 'تعذّر الحفظ', 'error'); setText(shown); } finally { setBusy(false); }
  };
  return (
    <div className="row" style={{ flexWrap: 'nowrap', gap: 6 }}>
      <input aria-label={label} inputMode={money ? 'decimal' : 'numeric'} value={text} disabled={disabled || busy} style={{ width: 110 }}
        onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void save(); }} />
      <span className="muted small">{money ? 'ج.م' : unit ?? 'نقطة'}</span>
      {changed && <button className="btn small" disabled={busy} onClick={() => void save()}><Save {...ic} />حفظ</button>}
      {parsed === null && <span className="small" style={{ color: 'var(--danger)' }}>رقم غير صحيح</span>}
    </div>
  );
}

/** Limits that pass without the administration's approval, and the reasons cashiers pick from. */
export function Limits() {
  const owner = isOwner();
  const classes = useLoad(() => api.get<any[]>('/v1/admin/vehicle-classes'));
  const rates = useLoad(() => api.get<any[]>('/v1/admin/vehicle-rates'));
  const food = useLoad(() => api.get<any>('/v1/admin/food'));
  const reasons = useLoad(() => api.get<any[]>('/v1/admin/reasons'));
  const rest = useLoad(() => api.get<any>('/v1/admin/settings'));
  const reload = () => Promise.all([classes.reload(), rates.reload(), food.reload(), reasons.reload(), rest.reload()]);
  useLive(api.live, ['config'], reload);
  const error = classes.error ?? rates.error ?? food.error ?? reasons.error ?? rest.error;
  if (error) return <ErrorBox error={error} />;
  if (!classes.data || !rates.data || !food.data || !reasons.data || !rest.data) return <Spinner />;
  const s = rest.data.settings;
  const setSettings = async (patch: object) => { await api.patch('/v1/admin/settings', { settings: patch }); await rest.reload(); };
  const liveRates = rates.data.filter((r) => r.active && r.vehicle_active && r.nationality_active);
  const activeClasses = classes.data.filter((v) => v.active);

  return (
    <div className="stack">
      <PageHead title="الحدود والأسباب" sub="ما يمر بدون موافقتك، وما يُرسل إليك للموافقة، والأسباب التي يختار منها الكاشير." />
      <Notice kind="ok">
        الكاشير يعطي حتى الحد مباشرة. ما يزيد عن الحد لا يُرفض: يُرسل إليك طلباً بصوت تنبيه، ويصل للسائق بعد موافقتك.
      </Notice>

      <div className="card stack" data-testid="limits-cash">
        <div className="card-head"><h2><Wallet {...ic} />مال زيادة لمن معه ركاب (لكل مركبة وجنسية)</h2></div>
        <p className="muted small" style={{ margin: 0 }}>المبلغ الأساسي يُحدد في «المركبات والجنسيات». هنا أقصى زيادة فوقه بدون موافقة في الزيارة الواحدة.</p>
        {liveRates.length === 0 ? <div className="muted">لا توجد أسعار رحلات مفعّلة بعد.</div> : (
          <div className="table-wrap"><table>
            <thead><tr><th>المركبة</th><th>جنسية الركاب</th><th>المبلغ الأساسي</th><th>زيادة بدون موافقة</th></tr></thead>
            <tbody>{liveRates.map((r) => (
              <tr key={r.id}>
                <td>{r.vehicle}</td><td>{r.nationality}</td><td>{fmtMoney(r.cash_minor)}</td>
                <td><LimitInput money value={Number(r.extra_cash_max_minor ?? 0)} label={`زيادة ${r.vehicle} · ${r.nationality}`}
                  onSave={(v) => api.patch(`/v1/admin/vehicle-rates/${r.id}`, { extra_cash_max_minor: v }).then(rates.reload)} /></td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </div>

      <div className="card stack" data-testid="limits-points">
        <div className="card-head"><h2><Gauge {...ic} />نقاط زيادة (لكل مركبة ونوع مرافق)</h2></div>
        <div className="table-wrap"><table>
          <thead><tr><th>المركبة / النوع</th><th>النقاط الأساسية</th><th>زيادة بدون موافقة</th></tr></thead>
          <tbody>{activeClasses.map((v) => (
            <tr key={v.id}>
              <td>{v.name_ar}</td><td>{fmtPoints(v.reward_points)}</td>
              <td><LimitInput value={v.extra_points_max ?? 0} label={`نقاط زيادة ${v.name_ar}`}
                onSave={(n) => api.patch(`/v1/admin/vehicle-classes/${v.id}`, { extra_points_max: n }).then(classes.reload)} /></td>
            </tr>
          ))}</tbody>
        </table></div>
      </div>

      <div className="card stack" data-testid="limits-food">
        <div className="card-head"><h2><UtensilsCrossed {...ic} />طعام زيادة (لكل صنف من الوجبة)</h2></div>
        <p className="muted small" style={{ margin: 0 }}>الوجبة نفسها تُحدد في «المركبات والجنسيات». هنا كم وحدة فوقها يصرفها الكاشير للشخص في الزيارة بدون موافقة.</p>
        <div className="table-wrap"><table>
          <thead><tr><th>الصنف</th><th>الكاونتر</th><th>زيادة بدون موافقة</th></tr></thead>
          <tbody>{food.data.kinds.filter((k: any) => k.active).map((k: any) => (
            <tr key={k.id}>
              <td>{k.name_ar}</td><td>{k.station === 'drinks' ? 'المشروبات' : 'الطعام'}</td>
              <td><LimitInput value={k.extra_max} label={`زيادة ${k.name_ar}`}
                onSave={(n) => api.patch(`/v1/admin/food/kinds/${k.id}`, { extra_max: n }).then(food.reload)} /></td>
            </tr>
          ))}</tbody>
        </table></div>
      </div>

      <div className="card stack" data-testid="limits-daily">
        <div className="card-head"><h2><Gauge {...ic} />حدود كل كاشير في اليوم</h2></div>
        {!owner && <Notice kind="warn">هذه الحدود يغيّرها المالك فقط.</Notice>}
        <div className="table-wrap"><table>
          <tbody>
            <tr><td>نقاط زيادة يعطيها موظف الإكرامية في اليوم بدون موافقة</td>
              <td><LimitInput disabled={!owner} value={s.gateDailyExtraCap.points} label="نقاط الزيادة اليومية" onSave={(n) => setSettings({ gateDailyExtraCap: { points: n } })} /></td></tr>
            <tr><td>مال زيادة يعطيه موظف الإكرامية في اليوم بدون موافقة</td>
              <td><LimitInput disabled={!owner} money value={s.gateDailyExtraCap.cashMinor} label="مال الزيادة اليومي" onSave={(n) => setSettings({ gateDailyExtraCap: { cashMinor: n } })} /></td></tr>
            <tr><td>أصناف طعام زيادة يصرفها كاشير المطبخ في اليوم بدون موافقة</td>
              <td><LimitInput disabled={!owner} value={s.kitchenDailyExtraCap} label="أصناف الزيادة اليومية" onSave={(n) => setSettings({ kitchenDailyExtraCap: n })} /></td></tr>
            <tr><td>إضافة رصيد يدوياً: نقاط تُضاف مباشرة بدون موافقة (0 = كل طلب يحتاج موافقتك)</td>
              <td><LimitInput disabled={!owner} value={s.grantNoApproval.points} label="نقاط الإضافة اليدوية بدون موافقة" onSave={(n) => setSettings({ grantNoApproval: { points: n } })} /></td></tr>
            <tr><td>إضافة رصيد يدوياً: مبلغ يُضاف مباشرة بدون موافقة (0 = كل طلب يحتاج موافقتك)</td>
              <td><LimitInput disabled={!owner} money value={s.grantNoApproval.cashMinor} label="مبلغ الإضافة اليدوية بدون موافقة" onSave={(n) => setSettings({ grantNoApproval: { cashMinor: n } })} /></td></tr>
            <tr><td>خصم من الرصيد: نقاط يخصمها موظف الإكرامية في اليوم بدون موافقة (الأكثر يُرسل لك، 0 = كل خصم يحتاج موافقتك)</td>
              <td><LimitInput disabled={!owner} value={s.gateDeductNoApproval.points} label="نقاط الخصم اليومية بدون موافقة" onSave={(n) => setSettings({ gateDeductNoApproval: { points: n } })} /></td></tr>
            <tr><td>خصم من الرصيد: مبلغ يخصمه موظف الإكرامية في اليوم بدون موافقة (الأكثر يُرسل لك، 0 = كل خصم يحتاج موافقتك)</td>
              <td><LimitInput disabled={!owner} money value={s.gateDeductNoApproval.cashMinor} label="مبلغ الخصم اليومي بدون موافقة" onSave={(n) => setSettings({ gateDeductNoApproval: { cashMinor: n } })} /></td></tr>
            <tr><td>خدمة سائق بدون هاتف أو كارت (بحث برقم الهاتف): مرات في اليوم لكل كاشير بدون موافقة</td>
              <td><LimitInput disabled={!owner} value={s.manualIdentify.dailyCap} label="مرات الخدمة بدون هاتف اليومية" onSave={(n) => setSettings({ manualIdentify: { dailyCap: n } })} /></td></tr>
            <tr><td>استهلاك خامات أكبر من الوصفات بهذه النسبة ٪ عند الجرد يصلك إشعاراً (0 = بدون إشعار)</td>
              <td><LimitInput disabled={!owner} value={s.recipeVariancePct} unit="٪" label="نسبة فرق الاستهلاك" onSave={(n) => setSettings({ recipeVariancePct: n })} /></td></tr>
            <tr><td>الساعة التي يبدأ فيها يوم العامل في المكان وتتجدد حصته اليومية من الطعام والمشروبات (0 إلى 23، مثلاً 6 = السادسة صباحاً)</td>
              <td><LimitInput disabled={!owner} value={s.workerDayStartHour} unit="ساعة" label="بداية يوم العامل" onSave={(n) => setSettings({ workerDayStartHour: n })} /></td></tr>
          </tbody>
        </table></div>
        <p className="muted small" style={{ margin: 0 }}>
          الزيادة عند البوابة والإضافة اليدوية المباشرة تُحسبان معاً من الحد اليومي لموظف الإكرامية. ما بعد الحد يُرسل إليك للموافقة.
        </p>
        <label className="switch">
          <input type="checkbox" role="switch" aria-label="خدمة السائق بدون هاتف" disabled={!owner} checked={s.manualIdentify.enabled}
            onChange={(e) => void setSettings({ manualIdentify: { enabled: e.target.checked } })} />
          <span className="knob" />
          <span>خدمة السائق بدون هاتف أو كارت (برقم هاتفه ورقمه السري)</span>
        </label>
      </div>

      <div className="card stack" data-testid="reason-lists">
        <div className="card-head"><h2><ListChecks {...ic} />قوائم الأسباب</h2></div>
        <p className="muted small" style={{ margin: 0 }}>الكاشير يختار السبب من القائمة. تعديل السبب أو إيقافه لا يغيّر الطلبات القديمة.</p>
        {CONTEXTS.map((c) => (
          <ReasonList key={c.key} context={c.key} title={c.title} hint={c.hint} owner={owner}
            rows={reasons.data!.filter((r) => r.context === c.key)} allowOther={s.reasonOther[c.key]}
            onOther={(v) => setSettings({ reasonOther: { [c.key]: v } })} onChanged={reasons.reload} />
        ))}
      </div>
    </div>
  );
}

function ReasonList({ context, title, hint, rows, allowOther, owner, onOther, onChanged }: {
  context: ContextKey; title: string; hint: string; rows: any[]; allowOther: boolean; owner: boolean;
  onOther: (v: boolean) => Promise<unknown>; onChanged: () => Promise<unknown>;
}) {
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try { await fn(); await onChanged(); toast(done); } catch (e: any) { toast(e?.code === 'DUPLICATE' ? 'هذا السبب موجود بالفعل' : e?.message ?? 'تعذّر الحفظ', 'error'); } finally { setBusy(false); }
  };
  const active = rows.filter((r) => r.active).length;
  return (
    <div className="card tight stack" style={{ gap: 8 }} data-testid={`reasons-${context}`}>
      <div className="row between">
        <div><b>{title}</b><div className="muted small">{hint}</div></div>
        <span className="chip">{fmtNum(active)} سبب مفعّل</span>
      </div>
      <ul className="list">
        {rows.map((r) => (
          <li key={r.id} className="row between">
            <span style={{ textDecoration: r.active ? 'none' : 'line-through', color: r.active ? undefined : 'var(--muted)' }}>{r.label_ar}</span>
            <button className="btn small ghost" disabled={busy}
              onClick={() => void run(() => api.patch(`/v1/admin/reasons/${r.id}`, { active: !r.active }), r.active ? `أُوقف: ${r.label_ar}` : `فُعّل: ${r.label_ar}`)}>
              {r.active ? 'إيقاف' : 'تفعيل'}
            </button>
          </li>
        ))}
        {!rows.length && <li className="muted">لا توجد أسباب بعد.</li>}
      </ul>
      <form className="row" onSubmit={(e) => {
        e.preventDefault();
        const t = label.trim();
        if (t.length < 2) return;
        void run(() => api.post('/v1/admin/reasons', { context, label_ar: t }).then(() => setLabel('')), `أُضيف: ${t}`);
      }}>
        <input className="grow" value={label} maxLength={120} placeholder="سبب جديد" aria-label={`سبب جديد: ${title}`} onChange={(e) => setLabel(e.target.value)} />
        <button className="btn small" disabled={busy || label.trim().length < 2}><Plus {...ic} />إضافة</button>
      </form>
      <label className="switch">
        <input type="checkbox" role="switch" aria-label={`السماح بـ«أخرى»: ${title}`} disabled={!owner || busy} checked={allowOther}
          onChange={(e) => void run(() => onOther(e.target.checked), e.target.checked ? 'يمكن كتابة سبب آخر' : 'الاختيار من القائمة فقط')} />
        <span className="knob" />
        <span>السماح بـ«أخرى» (يكتب الكاشير سبباً غير موجود في القائمة)</span>
        <span className="switch-state">{allowOther ? 'مسموح' : 'القائمة فقط'}</span>
      </label>
      {!allowOther && active === 0 && <Notice kind="warn">لا يوجد سبب مفعّل و«أخرى» متوقفة: لن يستطيع الكاشير تنفيذ هذا الإجراء.</Notice>}
    </div>
  );
}
