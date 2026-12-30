import { useState, type ReactNode } from 'react';
import { ArrowRight, Banknote, Car, CheckCircle2, User, UtensilsCrossed, Users } from 'lucide-react';
import { ActionButton, Field, fmtMoney, fmtPoints, ic, latinNumber, Notice, toMinor } from '@tf/web-common';
import type { RewardOptions, Trip } from '../lib/actions';

const pointsOf = (s: string) => (/^\d+$/.test(latinNumber(s)) ? Number(latinNumber(s)) : 0);
const minorOf = (s: string) => (/^\d+(\.\d{1,2})?$/.test(latinNumber(s)) ? toMinor(latinNumber(s)) : 0);
const grid = { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '.6rem' } as const;
const tile = { flexDirection: 'column', height: 'auto', padding: '.9rem .5rem', whiteSpace: 'normal' } as const;

/**
 * The branch's «يدوي» gate mode: passengers or not → vehicle → alone: the vehicle's meal only; with passengers: the cashier
 * types the points and cash (up to the branch's most for one visit), without approval. Online only.
 */
export function ManualReward({ options, max, busy, photo, onGive, cashOut, offline }: {
  options: RewardOptions; max: { points: number; cash_minor: number }; busy: boolean; photo: ReactNode; offline: boolean;
  onGive: (outcome: 'POINTS' | 'POINTS_AND_CASH', trip: Trip) => Promise<void> | void;
  cashOut?: { name: string; balance_minor: number };
}) {
  const [people, setPeople] = useState<boolean | null>(null);
  const [vehicleId, setVehicleId] = useState('');
  const [points, setPoints] = useState('');
  const [cash, setCash] = useState('');
  const vehicle = options.vehicles.find((v) => v.id === vehicleId);
  const p = pointsOf(points), c = minorOf(cash);
  const badNumber = (points.trim() !== '' && !/^\d+$/.test(latinNumber(points.trim()))) || (cash.trim() !== '' && !/^\d+(\.\d{1,2})?$/.test(latinNumber(cash.trim())));
  const tooBig = p > max.points || c > max.cash_minor;
  const ready = !!vehicle && (!people || (p + c > 0 && !tooBig && !badNumber));
  const choose = (v: boolean | null) => { setPeople(v); setVehicleId(''); setPoints(''); setCash(''); };
  const trip = (): Trip => ({ vehicleId, ...(people ? { manual: { points: p, cash_minor: c } } : {}) });

  if (offline) return <Notice kind="warn">المكافأة في هذا الفرع تُكتب يدوياً، وتحتاج اتصالاً بالإنترنت.</Notice>;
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
    <div className="card stack" data-testid="manual-reward">
      <div className="row between">
        <b className="row">{people ? <Users {...ic} /> : <User {...ic} />}{people ? 'معه ركاب' : 'السائق وحده'}</b>
        <button className="btn small ghost" disabled={busy} onClick={() => choose(null)}><ArrowRight {...ic} />رجوع</button>
      </div>
      <div className="field-label">نوع المركبة</div>
      <div style={grid}>
        {options.vehicles.map((v) => (
          <button key={v.id} type="button" aria-pressed={v.id === vehicleId} className={`btn ${v.id === vehicleId ? '' : 'ghost'}`} style={tile}
            disabled={busy} onClick={() => setVehicleId(v.id)}>
            <Car {...ic} /><b>{v.name_ar}</b>
          </button>
        ))}
      </div>
      {vehicle && !people && <Notice kind="ok"><UtensilsCrossed {...ic} /> يحصل السائق على وجبة {vehicle.name_ar} فقط (بدون نقاط أو نقدي).</Notice>}
      {vehicle && people && (
        <>
          <Field label="النقاط" hint={`حتى ${fmtPoints(max.points)}`}>
            <input inputMode="numeric" aria-label="النقاط" value={points} onChange={(e) => setPoints(e.target.value)} />
          </Field>
          <Field label="المبلغ (ج.م)" hint={`حتى ${fmtMoney(max.cash_minor)}`}>
            <input inputMode="decimal" aria-label="المبلغ" value={cash} onChange={(e) => setCash(e.target.value)} />
          </Field>
          {badNumber && <Notice kind="error">اكتب أرقاماً صحيحة.</Notice>}
          {tooBig && <Notice kind="error">أكبر من المسموح للزيارة الواحدة في هذا الفرع.</Notice>}
          {p + c > 0 && !tooBig && !badNumber && <Notice kind="ok"><b>يحصل السائق على {[p ? fmtPoints(p) : '', c ? fmtMoney(c) : ''].filter(Boolean).join(' + ')}</b> + وجبة {vehicle.name_ar}. بدون موافقة الإدارة، ويُسجَّل باسمك.</Notice>}
          {photo}
        </>
      )}
      {vehicle && (
        <button className="btn huge brand" disabled={busy || !ready} onClick={() => onGive(people ? 'POINTS_AND_CASH' : 'POINTS', trip())}>
          <CheckCircle2 {...ic} />{busy ? 'جارٍ التسجيل…' : people ? 'تأكيد' : 'صرف الوجبة'}
        </button>
      )}
      {vehicle && people && cashOut && c > 0 && ready && (
        <ActionButton className="btn huge block" disabled={busy}
          confirm={`إضافة رصيد ${fmtMoney(c)} وسحبه نقداً لـ${cashOut.name}؟`}
          confirmBody={<div>رصيده الآن <b>{fmtMoney(cashOut.balance_minor)}</b>. يُضاف <b>{fmtMoney(c)}</b> ثم يُسحب في نفس العملية. سلّم <b>{fmtMoney(c)}</b> للسائق نقداً.</div>}
          onClick={() => onGive('POINTS_AND_CASH', { ...trip(), cashOut: true })}>
          <Banknote {...ic} />إضافة رصيد وسحبه نقداً ({fmtMoney(c)})
        </ActionButton>
      )}
    </div>
  );
}
