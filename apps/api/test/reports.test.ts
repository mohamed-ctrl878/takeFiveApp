import { beforeAll, describe, expect, it } from 'vitest';
import { api, bearer, makeAdmin, makeCompanion, makeDriver, makeItem, makeNationality, makeRate, makeScanner, makeVehicleClass, owner, resetDb, uuid } from './helpers.js';

let w: Awaited<ReturnType<typeof world>>;

async function world() {
  await resetDb({ cooldownMinutes: 0, scannerDailyGrantCap: 100, scannerDailyCashCapMinor: 100_000_000 });
  const admin = await makeAdmin();
  const bus = await makeVehicleClass(admin.token, 90, 0, 'BUS');
  const ru = await makeNationality(admin.token, 'روسي');
  const de = await makeNationality(admin.token, 'ألماني');
  await makeRate(admin.token, bus, ru, 50_000);
  await makeRate(admin.token, bus, de, 70_000);
  const s = await makeScanner(admin.token);
  const a = await makeDriver(admin.token);
  const b = await makeDriver(admin.token);
  const give = async (d: typeof a, outcome: string, nationality_id?: string) => {
    const r = await api().post('/v1/scanner/rewards').set(bearer(s.token))
      .send({ client_event_id: uuid(), qr: await d.qr(), outcome, vehicle_class_id: bus, nationality_id });
    if (r.status !== 201 && r.status !== 200) throw new Error(JSON.stringify(r.body));
  };
  // a: 3 with a group (2 Russian, 1 German) + 1 alone. b: 1 with a group + 3 alone.
  await give(a, 'POINTS_AND_CASH', ru); await give(a, 'POINTS_AND_CASH', ru); await give(a, 'POINTS_AND_CASH', de); await give(a, 'POINTS');
  await give(b, 'POINTS_AND_CASH', de); await give(b, 'POINTS'); await give(b, 'POINTS'); await give(b, 'POINTS');
  // One of b's lone visits happened last month.
  await owner.query(`UPDATE visits SET occurred_at = now() - interval '40 days'
    WHERE id = (SELECT id FROM visits WHERE driver_id = $1 AND outcome = 'POINTS' ORDER BY occurred_at LIMIT 1)`, [b.id]);

  const tea = await makeItem(admin.token, 10, 500, 'شاي');
  const coffee = await makeItem(admin.token, 20, 1000, 'قهوة');
  const sell = async (d: typeof a, asset: 'POINTS' | 'EGP', lines: [string, number, number][], status = 'paid', ago = '0 hours') => {
    const total = lines.reduce((t, [, q, p]) => t + q * p, 0);
    const o = await owner.query(`INSERT INTO orders (driver_id, scanner_id, pay_asset, total, status, client_event_id, occurred_at)
      VALUES ($1,$2,$3,$4,$5,$6, now() - $7::interval) RETURNING id`, [d.id, s.id, asset, total, status, uuid(), ago]);
    for (const [item, qty, price] of lines) {
      await owner.query(`INSERT INTO order_items (order_id, item_id, name_snapshot, qty, unit_price, line_total) VALUES ($1,$2,'x',$3,$4,$5)`,
        [o.rows[0].id, item, qty, price, qty * price]);
    }
  };
  await sell(a, 'POINTS', [[tea, 2, 10], [coffee, 1, 20]]);
  await sell(b, 'EGP', [[tea, 3, 500]]);
  await sell(b, 'POINTS', [[tea, 5, 10]], 'cancelled');
  await sell(a, 'EGP', [[coffee, 4, 1000]], 'paid', '40 days');
  const get = async (path: string) => {
    const r = await api().get(`/v1/admin/${path}`).set(bearer(admin.token));
    if (r.status !== 200) throw new Error(`${path}: ${JSON.stringify(r.body)}`);
    return r.body;
  };
  return { admin, bus, ru, de, s, a, b, tea, coffee, get };
}

// Dates as the rest's clock shows them (the reports count days in Africa/Cairo, not UTC).
const cairoDay = (ms: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(ms);
const today = () => cairoDay(Date.now());
const daysAgo = (n: number) => cairoDay(Date.now() - n * 86400_000);

describe('visits and sales reports', () => {
  beforeAll(async () => { w = await world(); });

  it('counts visits by kind, vehicle and nationality, within the period', async () => {
    const all = await w.get('reports/visits');
    expect(all).toMatchObject({ total: 8, with_passengers: 4, alone: 4, no_reward: 0, members: 2 });
    const week = await w.get(`reports/visits?from=${daysAgo(7)}&to=${today()}`);
    expect(week).toMatchObject({ total: 7, alone: 3 });
    const groups = Object.fromEntries(week.by_group.map((g: any) => [g.nationality ?? 'وحده', g.total]));
    expect(groups).toEqual({ 'روسي': 2, 'ألماني': 2, 'وحده': 3 });
    expect((await w.get(`reports/visits?nationality_id=${w.de}`)).cash_minor).toBe(140_000);
    expect(await w.get(`visits?kind=with_passengers&driver_id=${w.b.id}`)).toHaveLength(1);
    expect(await w.get(`visits?q=${encodeURIComponent('سائق')}&kind=alone&limit=2`)).toHaveLength(2);
    // A time bound in the future excludes everything; a bad bound is refused.
    expect((await w.get(`reports/visits?from=${daysAgo(-1)}T00:00`)).total).toBe(0);
    expect((await api().get('/v1/admin/visits?from=yesterday').set(bearer(w.admin.token))).status).toBe(400);
  });

  it('ranks drivers who came with a group and those who came alone', async () => {
    const group = await w.get('reports/driver-rank?kind=with_passengers');
    expect(group.map((r: any) => [r.driver_id, r.with_passengers, r.alone])).toEqual([[w.a.id, 3, 1], [w.b.id, 1, 3]]);
    const alone = await w.get('reports/driver-rank?kind=alone');
    expect(alone.map((r: any) => r.driver_id)).toEqual([w.b.id, w.a.id]);
    const week = await w.get(`reports/driver-rank?kind=alone&from=${daysAgo(7)}`);
    expect(week.map((r: any) => [r.driver_id, r.alone])).toEqual([[w.b.id, 2], [w.a.id, 1]]);
    expect(group[0].cash_minor).toBe(170_000);
  });

  it('shows each driver this month\'s ranking with a group, short names for the others; companions are not ranked', async () => {
    await owner.query(`UPDATE users SET name = 'أحمد علي حسن' WHERE id = $1`, [w.a.id]);
    await owner.query(`UPDATE users SET name = 'محمود سامي' WHERE id = $1`, [w.b.id]);
    const of = async (token: string) => { const r = await api().get('/v1/driver/rank').set(bearer(token)); expect(r.status).toBe(200); return r.body; };
    const ra = await of(w.a.token);
    expect(ra).toMatchObject({ drivers: 2, me: { place: 1, count: 3 } });
    expect(ra.top).toEqual([
      { place: 1, name: 'أحمد علي حسن', count: 3, me: true },
      { place: 2, name: 'محمود س.', count: 1, me: false },
    ]);
    const rb = await of(w.b.token);
    expect(rb.me).toEqual({ place: 2, count: 1 });
    expect(rb.top.map((x: any) => x.name)).toEqual(['أحمد ع.', 'محمود سامي']);
    // Lone arrivals do not count here; a driver with none with a group has no place yet.
    const c = await makeDriver(w.admin.token);
    expect((await of(c.token)).me).toBeNull();
    const guard = await makeCompanion(w.admin.token, 'security');
    expect((await api().get('/v1/driver/rank').set(bearer(guard.token))).status).toBe(403);
  });

  it('counts each item sold in the period, by status and payment', async () => {
    const paid = await w.get('reports/sales?status=paid');
    expect(paid).toMatchObject({ orders: 3, points: 40, cash_minor: 5_500 });
    const qty = Object.fromEntries(paid.items.map((i: any) => [i.name, [i.qty, i.orders]]));
    expect(qty).toEqual({ 'شاي': [5, 2], 'قهوة': [5, 2] });
    const week = await w.get(`reports/sales?status=paid&from=${daysAgo(7)}`);
    expect(Object.fromEntries(week.items.map((i: any) => [i.name, i.qty]))).toEqual({ 'شاي': 5, 'قهوة': 1 });
    const teaOnly = await w.get(`reports/sales?status=paid&item_id=${w.tea}`);
    expect(teaOnly.items).toHaveLength(1);
    expect(teaOnly).toMatchObject({ orders: 2, items: [{ qty: 5, points: 20, cash_minor: 1_500 }] });
    expect(await w.get(`orders?item_id=${w.coffee}&status=paid&from=${daysAgo(7)}`)).toHaveLength(1);
    expect(await w.get('orders?status=cancelled')).toHaveLength(1);
    expect(await w.get('orders?station=kitchen')).toHaveLength(0);
  });

  it('is for the administration only', async () => {
    expect((await api().get('/v1/admin/reports/driver-rank').set(bearer(w.s.token))).status).toBe(403);
  });
});
