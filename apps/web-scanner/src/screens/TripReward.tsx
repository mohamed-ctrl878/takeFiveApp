import { useState, type ReactNode } from 'react';
import { ArrowRight, Car, CheckCircle2, User, Users } from 'lucide-react';
import { fmtMoney, fmtPoints, ic, Notice } from '@tf/web-common';
import type { RewardOptions, Trip } from '../lib/actions';

const grid = { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '.6rem' } as const;
const tile = { flexDirection: 'column', height: 'auto', padding: '.9rem .5rem', whiteSpace: 'normal' } as const;

/** Driver reward: passengers or not → vehicle → (nationality) → confirm. Every amount comes from the admin's tables. */
export function TripReward({ options, busy, photo, onGive }: {
  options: RewardOptions; busy: boolean; photo: ReactNode; onGive: (outcome: 'POINTS' | 'POINTS_AND_CASH', trip: Trip) => void;
}) {
  const [people, setPeople] = useState<boolean | null>(null);
  const [vehicleId, setVehicleId] = useState('');
  const [nationalityId, setNationalityId] = useState('');
  const vehicle = options.vehicles.find((v) => v.id === vehicleId);
  const rates = options.rates.filter((r) => r.vehicle_class_id === vehicleId);
  const rate = people ? rates.find((r) => r.nationality_id === nationalityId) : undefined;
  const nationality = rate && options.nationalities.find((n) => n.id === nationalityId);
  const choose = (p: boolean | null) => { setPeople(p); setVehicleId(''); setNationalityId(''); };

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
            <b>يحصل السائق على {fmtPoints(vehicle.reward_points)}{rate ? ` + ${fmtMoney(rate.cash_minor)}` : ''}</b>
          </Notice>
          {people && photo}
          <button className="btn huge brand" disabled={busy}
            onClick={() => onGive(people ? 'POINTS_AND_CASH' : 'POINTS', { vehicleId, ...(people ? { nationalityId } : {}) })}>
            <CheckCircle2 {...ic} />{busy ? 'جارٍ التسجيل…' : 'تأكيد'}
          </button>
        </>
      )}
    </div>
  );
}
