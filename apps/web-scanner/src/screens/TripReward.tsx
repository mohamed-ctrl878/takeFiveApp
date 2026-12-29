import { useState, type ReactNode } from 'react';
import { ArrowRight, Banknote, Car, CheckCircle2, MinusCircle, PlusCircle, User, Users } from 'lucide-react';
import { ActionButton, Field, fmtMoney, fmtPoints, ic, latinNumber, Notice, ReasonPicker, toMinor } from '@tf/web-common';
import type { RewardOptions, Trip } from '../lib/actions';
import { useReasons } from '../lib/reasons';

/** Whole points, or pounds with up to 2 decimals → piastres; 0 when not a valid number. */
const pointsOf = (s: string) => (/^\d+$/.test(latinNumber(s)) ? Number(latinNumber(s)) : 0);
const minorOf = (s: string) => (/^\d+(\.\d{1,2})?$/.test(latinNumber(s)) ? toMinor(latinNumber(s)) : 0);

const grid = { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '.6rem' } as const;
const tile = { flexDirection: 'column', height: 'auto', padding: '.9rem .5rem', whiteSpace: 'normal' } as const;

/** Driver reward: passengers or not → vehicle → (nationality) → confirm. Every amount comes from the admin's tables. */
export function TripReward({ options, busy, photo, onGive, extraLeft, cashOut }: {
  options: RewardOptions; busy: boolean; photo: ReactNode; onGive: (outcome: 'POINTS' | 'POINTS_AND_CASH', trip: Trip) => Promise<void> | void;
  /** Set when the cash can be handed over at once («إضافة رصيد وسحبه»): online, a driver with a phone or card, cash payouts on. */
  cashOut?: { name: string; balance_minor: number };
  /** Online only: what this cashier may still give today above the table without approval. Absent = no extra (offline). */
  extraLeft?: { points: number; cash_minor: number };
}) {
  const [extraOpen, setExtraOpen] = useState(false);
  const [extraPoints, setExtraPoints] = useState('');
  const [extraCash, setExtraCash] = useState('');
  const [reason, setReason] = useState('');
  // Lowering this visit's reward (not the driver's balance): online, no approval, not together with an extra.
  const [cutOpen, setCutOpen] = useState(false);
  const [cutPoints, setCutPoints] = useState('');
  const [cutCash, setCutCash] = useState('');
  const reasons = useReasons('reward_extra');
  const [people, setPeople] = useState<boolean | null>(null);
  const [vehicleId, setVehicleId] = useState('');
  const [nationalityId, setNationalityId] = useState('');
  const vehicle = options.vehicles.find((v) => v.id === vehicleId);
  const rates = options.rates.filter((r) => r.vehicle_class_id === vehicleId);
  const rate = people ? rates.find((r) => r.nationality_id === nationalityId) : undefined;
  const nationality = rate && options.nationalities.find((n) => n.id === nationalityId);
  const closeCut = () => { setCutOpen(false); setCutPoints(''); setCutCash(''); };
  const choose = (p: boolean | null) => { setPeople(p); setVehicleId(''); setNationalityId(''); setExtraPoints(''); setExtraCash(''); setExtraOpen(false); closeCut(); };
  // The extra and how it splits: within the vehicle's / trip's limit and the cashier's day now, the rest to the administration.
  const askP = extraOpen ? pointsOf(extraPoints) : 0, askC = extraOpen && people ? minorOf(extraCash) : 0;
  const nowP = Math.min(askP, vehicle?.extra_points_max ?? 0, extraLeft?.points ?? 0);
  const nowC = Math.min(askC, rate?.extra_cash_max_minor ?? 0, extraLeft?.cash_minor ?? 0);
  const laterP = askP - nowP, laterC = askC - nowC;
  const hasExtra = askP + askC > 0;
  const tableP = vehicle?.reward_points ?? 0, tableC = rate?.cash_minor ?? 0;
  const cutP = cutOpen ? pointsOf(cutPoints) : 0, cutC = cutOpen && people ? minorOf(cutCash) : 0;
  const cutTooBig = cutP > tableP || cutC > tableC;
  const hasCut = cutP + cutC > 0;
  const finalP = tableP + nowP - cutP, finalC = tableC + nowC - cutC;
  const tripOf = (): Trip => ({
    vehicleId, ...(people ? { nationalityId } : {}), ...(hasExtra ? { extra: { points: askP, cash_minor: askC, reason } } : {}),
    ...(hasCut ? { reduce: { points: cutP, cash_minor: cutC } } : {}),
  });

  if (!options.vehicles.length) return <Notice kind="warn">لم تضف الإدارة أي مركبات بعد.</Notice>;
  if (people === null) {
    return (
      <>
        <div style={{ fontWeight: 800 }}>هل معه ركاب؟</div>
        <button className="btn huge brand" disabled={busy} onClick={() => choose(true)}><Users {...ic} />نعم، معه ركاب</button>
        <button className="btn huge" disabled={busy} onClick={() => choose(false)}><User {...ic} />لا، السائق وحده</button>
      </>
    );
  }
  return (
    <div className="card stack">
      <div className="row between">
        <b className="row">{people ? <Users {...ic} /> : <User {...ic} />}{people ? 'معه ركاب' : 'السائق وحده'}</b>
        <button className="btn small ghost" disabled={busy} onClick={() => choose(null)}><ArrowRight {...ic} />رجوع</button>
      </div>
      <div className="field-label">{people ? '١. نوع المركبة' : 'نوع المركبة'}</div>
      <div style={grid}>
        {options.vehicles.map((v) => {
          const unpriced = people && !options.rates.some((r) => r.vehicle_class_id === v.id);
          return (
            <button key={v.id} type="button" aria-pressed={v.id === vehicleId} className={`btn ${v.id === vehicleId ? '' : 'ghost'}`} style={tile}
              disabled={busy || unpriced} onClick={() => { setVehicleId(v.id); setNationalityId(''); }}>
              <Car {...ic} /><b>{v.name_ar}</b>
              <span className="small">{unpriced ? 'لم تحدد الإدارة سعراً' : fmtPoints(v.reward_points)}</span>
            </button>
          );
        })}
      </div>
      {people && vehicle && (
        <>
          <div className="field-label">٢. جنسية الركاب</div>
          <div style={grid}>
            {options.nationalities.map((n) => {
              const price = rates.find((r) => r.nationality_id === n.id);
              return price && (
                <button key={n.id} type="button" aria-pressed={n.id === nationalityId} className={`btn ${n.id === nationalityId ? '' : 'ghost'}`} style={tile}
                  disabled={busy} onClick={() => setNationalityId(n.id)}>
                  <b>{n.name_ar}</b><span className="small">{fmtMoney(price.cash_minor)}</span>
                </button>
              );
            })}
          </div>
        </>
      )}
      {vehicle && (!people || rate) && (
        <>
          <Notice kind="ok">
            {vehicle.name_ar}{nationality ? ` · ${nationality.name_ar}` : ''}<br />
            <b>يحصل السائق على {fmtPoints(finalP)}{rate ? ` + ${fmtMoney(finalC)}` : ''}</b>
            {(nowP > 0 || nowC > 0) && <div className="small">منها زيادة: {[nowP ? fmtPoints(nowP) : '', nowC ? fmtMoney(nowC) : ''].filter(Boolean).join(' + ')}</div>}
            {hasCut && !cutTooBig && <div className="small">بعد تخفيض: {[cutP ? fmtPoints(cutP) : '', cutC ? fmtMoney(cutC) : ''].filter(Boolean).join(' + ')} (المكافأة الأصلية {fmtPoints(tableP)}{rate ? ` + ${fmtMoney(tableC)}` : ''})</div>}
          </Notice>
          {extraLeft && !extraOpen && !cutOpen && (
            <button type="button" className="btn ghost block" disabled={busy} onClick={() => setCutOpen(true)} data-testid="reward-cut-open"><MinusCircle {...ic} />تخفيض المكافأة</button>
          )}
          {cutOpen && (
            <div className="card stack" style={{ gap: 8 }} data-testid="reward-cut">
              <b className="row"><MinusCircle {...ic} />تخفيض مكافأة هذه الزيارة</b>
              <div className="muted small">يُخصم من المكافأة التي ستُعطى الآن فقط، وليس من رصيد السائق. لا يحتاج موافقة الإدارة ويُسجَّل باسمك.</div>
              <Field label="نقاط تُخصم" hint={`حتى ${fmtPoints(tableP)}`}>
                <input inputMode="numeric" value={cutPoints} onChange={(e) => setCutPoints(e.target.value)} />
              </Field>
              {people && rate && (
                <Field label="مبلغ يُخصم (ج.م)" hint={`حتى ${fmtMoney(tableC)}`}>
                  <input inputMode="decimal" value={cutCash} onChange={(e) => setCutCash(e.target.value)} />
                </Field>
              )}
              {cutTooBig && <Notice kind="error">التخفيض أكبر من المكافأة.</Notice>}
              <button type="button" className="btn small ghost" disabled={busy} onClick={closeCut}>إلغاء التخفيض</button>
            </div>
          )}
          {extraLeft && !cutOpen && (!extraOpen ? (
            <button type="button" className="btn ghost block" disabled={busy} onClick={() => setExtraOpen(true)}><PlusCircle {...ic} />إضافة زيادة على المكافأة</button>
          ) : (
            <div className="card stack" style={{ gap: 8 }} data-testid="reward-extra">
              <b className="row"><PlusCircle {...ic} />زيادة على المكافأة</b>
              <Field label="نقاط زيادة" hint={`بدون موافقة حتى ${fmtPoints(vehicle.extra_points_max ?? 0)} · باقي لك اليوم ${fmtPoints(extraLeft.points)}`}>
                <input inputMode="numeric" value={extraPoints} onChange={(e) => setExtraPoints(e.target.value)} />
              </Field>
              {people && rate && (
                <Field label="مبلغ زيادة (ج.م)" hint={`بدون موافقة حتى ${fmtMoney(rate.extra_cash_max_minor ?? 0)} · باقي لك اليوم ${fmtMoney(extraLeft.cash_minor)}`}>
                  <input inputMode="decimal" value={extraCash} onChange={(e) => setExtraCash(e.target.value)} />
                </Field>
              )}
              {hasExtra && <ReasonPicker choices={reasons} onChange={setReason} label="سبب الزيادة" />}
              {(laterP > 0 || laterC > 0) && (
                <Notice kind="warn">
                  يُرسل للإدارة للموافقة: <b>{[laterP ? fmtPoints(laterP) : '', laterC ? fmtMoney(laterC) : ''].filter(Boolean).join(' + ')}</b>. يصل للسائق بعد موافقتها.
                </Notice>
              )}
              <button type="button" className="btn small ghost" disabled={busy} onClick={() => { setExtraOpen(false); setExtraPoints(''); setExtraCash(''); }}>إلغاء الزيادة</button>
            </div>
          ))}
          {people && photo}
          <button className="btn huge brand" disabled={busy || (hasExtra && !reason) || cutTooBig}
            onClick={() => onGive(people ? 'POINTS_AND_CASH' : 'POINTS', tripOf())}>
            <CheckCircle2 {...ic} />{busy ? 'جارٍ التسجيل…' : 'تأكيد'}
          </button>
          {people && rate && cashOut && finalC > 0 && (
            <ActionButton className="btn huge block" disabled={busy || (hasExtra && !reason) || cutTooBig}
              confirm={`إضافة رصيد ${fmtMoney(finalC)} وسحبه نقداً لـ${cashOut.name}؟`}
              confirmBody={<div data-testid="cash-out-confirm">
                رصيده الآن <b>{fmtMoney(cashOut.balance_minor)}</b>. يُضاف <b>{fmtMoney(finalC)}</b> ثم يُسحب في نفس العملية،
                فيبقى رصيده <b>{fmtMoney(cashOut.balance_minor)}</b>{vehicle.reward_points + nowP > 0 ? ` ويحصل على ${fmtPoints(vehicle.reward_points + nowP)}` : ''}.<br />
                سلّم <b>{fmtMoney(finalC)}</b> للسائق نقداً. تُسجَّل باسمك ولا يمكن التراجع.
                {laterC > 0 && <><br />الزيادة المرسلة للإدارة ({fmtMoney(laterC)}) تُضاف لرصيده بعد الموافقة ولا تُسحب الآن.</>}
              </div>}
              onClick={() => onGive('POINTS_AND_CASH', { ...tripOf(), cashOut: true })}>
              <Banknote {...ic} />إضافة رصيد وسحبه نقداً ({fmtMoney(finalC)})
            </ActionButton>
          )}
        </>
      )}
    </div>
  );
}
