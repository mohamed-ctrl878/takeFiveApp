import { beforeEach, describe, expect, it } from 'vitest';
import { api, bearer, makeAdmin, makeDriver, makeItem, makeScanner, makeVehicleClass, resetDb, trip, uuid } from './helpers.js';

/** What left the kitchen and the cafe: items, who got them, who gave them and when, with a food / drinks filter. */
async function world() {
  const boss = await makeAdmin();
  const vehicle = await makeVehicleClass(boss.token, 50, 20000, 'BUS');
  const kind = async (code: string, name_ar: string, station: 'food' | 'drinks', extra_max = 0) =>
    (await api().post('/v1/admin/food/kinds').set(bearer(boss.token)).send({ code, name_ar, extra_max, station, sort: 1 }).expect(201)).body.id as string;
  const k = { sandwich: await kind('SANDWICH', 'ساندويتش', 'food'), water: await kind('WATER', 'مياه', 'drinks'), hot: await kind('HOT', 'مشروب ساخن', 'drinks', 2) };
  const item = async (name: string, kindId: string) => {
    const id = await makeItem(boss.token, 10, null, name);
    await api().patch(`/v1/admin/catalog-items/${id}`).set(bearer(boss.token)).send({ food_kind_id: kindId }).expect(200);
    return id;
  };
  const items = { sandwich: await item('سندوتش فول', k.sandwich), water: await item('زجاجة مياه', k.water), tea: await item('شاي', k.hot), coffee: await item('قهوة', k.hot) };
  await api().put(`/v1/admin/vehicle-classes/${vehicle}/food`).set(bearer(boss.token))
    .send({ items: [{ food_kind_id: k.sandwich, qty: 1 }, { food_kind_id: k.water, qty: 1 }, { food_kind_id: k.hot, qty: 1 }] }).expect(200);
  const staff = async (name: string, station: 'food' | 'drinks') => {
    const s = await makeScanner(boss.token, name);
    await api().patch(`/v1/admin/staff/${s.id}`).set(bearer(boss.token)).send({ station }).expect(200);
    return s;
  };
  return { boss, k, items, gate: await makeScanner(boss.token, 'البوابة'), cook: await staff('كاشير المطبخ', 'food'), barista: await staff('كاشير الكافيه', 'drinks'),
    a: await makeDriver(boss.token), b: await makeDriver(boss.token) };
}
type W = Awaited<ReturnType<typeof world>>;
type D = W['a'];

const arrive = async (w: W, d: D) => expect((await api().post('/v1/scanner/rewards').set(bearer(w.gate.token))
  .send({ client_event_id: uuid(), qr: await d.qr(), outcome: 'POINTS_AND_CASH', ...trip() })).status).toBe(201);
async function give(w: W, d: D, token: string, lines: { item_id: string; qty: number }[], more: object = {}) {
  const qr = await d.qr();
  expect((await api().post('/v1/scanner/kitchen/scan').set(bearer(token)).send({ qr })).status).toBe(200);
  const r = await api().post('/v1/scanner/kitchen/redeem').set(bearer(token)).send({ client_event_id: uuid(), qr, lines, ...more });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
}
const report = async (w: W, q = '') => {
  const r = await api().get(`/v1/admin/reports/consumption?bucket=auto${q}`).set(bearer(w.boss.token));
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
};

describe('kitchen and cafe consumption', () => {
  let w: W;
  beforeEach(async () => { await resetDb({ cooldownMinutes: 60 }); w = await world(); });

  it('counts finished items per item, counter, cashier and person, with filters', async () => {
    await arrive(w, w.a);
    await arrive(w, w.b);
    await give(w, w.a, w.cook.token, [{ item_id: w.items.sandwich, qty: 1 }]);
    await give(w, w.a, w.barista.token, [{ item_id: w.items.water, qty: 1 }, { item_id: w.items.tea, qty: 3 }], { allow_extra: true, reason: 'رحلة طويلة' });
    await give(w, w.b, w.barista.token, [{ item_id: w.items.coffee, qty: 1 }, { item_id: w.items.water, qty: 1 }]);

    const all = await report(w);
    expect(all.totals).toMatchObject({ units: 7, orders: 3, people: 2, items: 4, cashiers: 2, food: 1, drinks: 6, meal: 5, extra: 2, points: 0, cash: 0 });
    expect(all.items.map((i: any) => [i.name, i.station, i.units, i.extra, i.people])).toEqual([
      ['شاي', 'drinks', 3, 2, 1], ['زجاجة مياه', 'drinks', 2, 0, 2], ['سندوتش فول', 'food', 1, 0, 1], ['قهوة', 'drinks', 1, 0, 1],
    ]);
    expect(all.cashiers.map((c: any) => [c.name, c.units, c.food, c.drinks, c.extra])).toEqual([['كاشير الكافيه', 6, 0, 6, 2], ['كاشير المطبخ', 1, 1, 0, 0]]);
    expect(all.people[0]).toMatchObject({ driver_id: w.a.id, units: 5, extra: 2, orders: 2 });
    expect(all.people[0].items).toBe('شاي × 3، زجاجة مياه × 1، سندوتش فول × 1');
    expect(all.lines).toHaveLength(5);
    expect(all.lines[0]).toMatchObject({ person: expect.any(String), cashier: 'كاشير الكافيه', station: 'drinks' });
    expect(all.lines.find((l: any) => l.item === 'شاي')).toMatchObject({ units: 3, meal: 1, extra: 2, cashier: 'كاشير الكافيه', driver_id: w.a.id });
    expect(all.bucket).toBe('hour');
    expect(all.series.reduce((s: number, x: any) => s + x.food + x.drinks, 0)).toBe(7);
    expect(all.by_hour).toHaveLength(24);

    // Drinks only / food only.
    const drinks = await report(w, '&station=drinks');
    expect(drinks.totals).toMatchObject({ units: 6, food: 0, drinks: 6, people: 2 });
    expect(drinks.items.map((i: any) => i.name)).not.toContain('سندوتش فول');
    expect((await report(w, '&station=food')).totals).toMatchObject({ units: 1, orders: 1, people: 1 });
    // Only what was given above the meal, one item, one cashier, one person.
    const extra = await report(w, '&how=extra');
    expect(extra.totals).toMatchObject({ units: 2, meal: 0, extra: 2 });
    expect(extra.lines).toEqual([expect.objectContaining({ item: 'شاي', units: 2 })]);
    expect((await report(w, `&item_id=${w.items.water}`)).totals).toMatchObject({ units: 2, people: 2 });
    expect((await report(w, `&scanner_id=${w.cook.id}`)).totals).toMatchObject({ units: 1 });
    expect((await report(w, `&driver_id=${w.b.id}`)).totals).toMatchObject({ units: 2, orders: 1 });
    // Another day has nothing.
    const empty = await api().get('/v1/admin/reports/consumption?from=2020-01-01&to=2020-01-01').set(bearer(w.boss.token));
    expect(empty.body.totals).toMatchObject({ units: 0, orders: 0 });
    expect(empty.body.items).toEqual([]);
  });

  it('is for the administration only', async () => {
    expect((await api().get('/v1/admin/reports/consumption').set(bearer(w.cook.token))).status).toBe(403);
  });
});
