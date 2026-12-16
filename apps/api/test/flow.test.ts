import { beforeAll, describe, expect, it } from 'vitest';
import { pickBucket } from '../src/services/reports.js';
import { api, bearer, makeAdmin, makeCompanion, makeDriver, makeNationality, makeRate, makeScanner, makeVehicleClass, owner, resetDb, uuid } from './helpers.js';

const cairoDay = (ms: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(ms);
const yesterday = cairoDay(Date.now() - 86400_000);
const daysAgo = (n: number) => cairoDay(Date.now() - n * 86400_000);

let w: Awaited<ReturnType<typeof world>>;

/** Yesterday, Cairo time: driver a 3 with passengers + 1 alone, driver b 1 with + 3 alone. Not in the flow: a companion, a visit without reward. */
async function world() {
  await resetDb({ cooldownMinutes: 0, scannerDailyGrantCap: 100, scannerDailyCashCapMinor: 100_000_000 });
  const admin = await makeAdmin();
  const bus = await makeVehicleClass(admin.token, 90, 0, 'BUS');
  const ru = await makeNationality(admin.token, 'روسي');
  await makeRate(admin.token, bus, ru, 50_000);
  const s = await makeScanner(admin.token);
  const a = await makeDriver(admin.token);
  const b = await makeDriver(admin.token);
  const guard = await makeCompanion(admin.token, 'security');
  const give = async (qr: string, outcome: string, hour: number, extra: object = {}) => {
    const r = await api().post('/v1/scanner/rewards').set(bearer(s.token)).send({ client_event_id: uuid(), qr, outcome, ...extra });
    if (r.status !== 201) throw new Error(JSON.stringify(r.body));
    await owner.query(`UPDATE visits SET occurred_at = ($2 || ' ' || $3 || ':15')::timestamp AT TIME ZONE 'Africa/Cairo' WHERE id = $1`,
      [r.body.visit_id, yesterday, String(hour).padStart(2, '0')]);
  };
  const trip = (people: boolean) => (people ? { vehicle_class_id: bus, nationality_id: ru } : { vehicle_class_id: bus });
  for (const h of [9, 9, 14]) await give(await a.qr(), 'POINTS_AND_CASH', h, trip(true));
  await give(await a.qr(), 'POINTS', 20, trip(false));
  await give(await b.qr(), 'POINTS_AND_CASH', 14, trip(true));
  for (const h of [9, 21, 23]) await give(await b.qr(), 'POINTS', h, trip(false));
  await give(await guard.qr(), 'POINTS', 9);
  await give(await b.qr(), 'NONE', 10);
  const get = async (q: string) => {
    const r = await api().get(`/v1/admin/reports/flow?${q}`).set(bearer(admin.token));
    if (r.status !== 200) throw new Error(`${q}: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  };
  return { admin, a, b, guard, get };
}

describe('driver flow analysis', () => {
  beforeAll(async () => { w = await world(); });

  it('one day: hourly flow, alone vs with passengers, drivers only', async () => {
    const r = await w.get(`from=${yesterday}&to=${yesterday}`);
    expect(r.bucket).toBe('hour');
    expect(r.totals).toEqual({ total: 8, with_passengers: 4, alone: 4, drivers: 2 });
    expect(r.series).toHaveLength(24); // every hour, empty ones too
    expect(r.series[0].t).toBe(`${yesterday}T00:00`);
    const at = (h: number) => r.series[h];
    expect(at(9)).toMatchObject({ with_passengers: 2, alone: 1 });
    expect(at(14)).toMatchObject({ with_passengers: 2, alone: 0 });
    expect(at(10)).toMatchObject({ with_passengers: 0, alone: 0 }); // the visit without reward is not counted
    expect(r.by_hour.map((x: any) => x.with_passengers + x.alone).reduce((s: number, n: number) => s + n, 0)).toBe(8);
    const day = (new Date(`${yesterday}T12:00:00Z`).getUTCDay() + 1) % 7; // Saturday = 0
    expect(r.by_weekday[day]).toEqual({ day, with_passengers: 4, alone: 4 });
    expect(r.by_driver.map((d: any) => [d.driver_id, d.with_passengers, d.alone])).toEqual([[w.a.id, 3, 1], [w.b.id, 1, 3]]);
  });

  it('one driver or a group', async () => {
    const one = await w.get(`from=${yesterday}&to=${yesterday}&driver_ids=${w.b.id}`);
    expect(one.totals).toEqual({ total: 4, with_passengers: 1, alone: 3, drivers: 1 });
    expect(one.selected).toEqual([expect.objectContaining({ driver_id: w.b.id })]);
    const both = await w.get(`from=${yesterday}&to=${yesterday}&driver_ids=${w.a.id},${w.b.id},${w.a.id}`);
    expect(both.totals.total).toBe(8);
    expect(both.selected).toHaveLength(2);
    // A driver with no arrivals in the period is still named, with zero counts.
    const idle = await makeDriver(w.admin.token);
    const none = await w.get(`from=${yesterday}&to=${yesterday}&driver_ids=${idle.id}`);
    expect(none.totals.total).toBe(0);
    expect(none.selected[0].driver_id).toBe(idle.id);
    expect((await api().get('/v1/admin/reports/flow?driver_ids=nope').set(bearer(w.admin.token))).status).toBe(400);
  });

  it('longer periods use bigger steps; too many columns step up', async () => {
    const week = await w.get(`from=${daysAgo(6)}&to=${cairoDay(Date.now())}`);
    expect(week.bucket).toBe('day');
    expect(week.series).toHaveLength(7);
    expect(week.series.find((x: any) => x.t === `${yesterday}T00:00`)).toMatchObject({ with_passengers: 4, alone: 4 });
    const asked = await w.get(`from=${daysAgo(29)}&to=${cairoDay(Date.now())}&bucket=hour`);
    expect(asked.bucket).toBe('day'); // 720 hourly columns would be unreadable
    const all = await w.get('');
    expect(all.totals.total).toBe(8);
    expect(all.series.length).toBeGreaterThan(0);
    expect(pickBucket('auto', 24)).toBe('hour');
    expect(pickBucket('auto', 24 * 30)).toBe('day');
    expect(pickBucket('auto', 24 * 365)).toBe('week');
    expect(pickBucket('auto', 24 * 365 * 3)).toBe('month');
    expect(pickBucket('week', 24 * 3)).toBe('week');
  });

  it('admins only', async () => {
    expect((await api().get('/v1/admin/reports/flow').set(bearer(w.a.token))).status).toBe(403);
  });
});
