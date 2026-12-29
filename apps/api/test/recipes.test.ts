import { beforeEach, describe, expect, it } from 'vitest';
import { owner as db } from './helpers.js';
import { api, bearer, makeAdmin, makeDriver, makeScanner, makeVehicleClass, resetDb, uuid } from './helpers.js';

type Admin = Awaited<ReturnType<typeof makeAdmin>>;
type Cashier = Awaited<ReturnType<typeof makeScanner>>;

const drinks = async (boss: Admin, name: string) => {
  const c = await makeScanner(boss.token, name);
  await api().patch(`/v1/admin/staff/${c.id}`).set(bearer(boss.token)).send({ station: 'drinks' }).expect(200);
  return c;
};
const material = async (boss: Admin, body: object) => (await api().post('/v1/admin/stock-materials').set(bearer(boss.token)).send(body).expect(201)).body.id as string;
const report = (who: Cashier, body: object) => api().post('/v1/scanner/reports').set(bearer(who.token)).send({ client_key: uuid(), ...body });
const variances = async (userId: string) =>
  (await db.query(`SELECT body FROM notifications WHERE user_id = $1 AND kind = 'stock.variance' ORDER BY created_at`, [userId])).rows.map((r) => r.body as string);

describe('standard recipes: expected use against the counts', () => {
  let boss: Admin; let a: Cashier; let b: Cashier; let tea: string; let sugar: string; let bag: string; let bread: string;
  beforeEach(async () => {
    await resetDb();
    boss = await makeAdmin();
    await makeVehicleClass(boss.token);
    a = await drinks(boss, 'وردية الصباح'); b = await drinks(boss, 'وردية المساء');
    const hot = (await api().post('/v1/admin/food/kinds').set(bearer(boss.token)).send({ code: 'HOT', name_ar: 'مشروب ساخن', station: 'drinks' }).expect(201)).body.id;
    tea = (await api().post('/v1/admin/catalog-items').set(bearer(boss.token)).send({ name_ar: 'شاي', price_points: 10, food_kind_id: hot }).expect(201)).body.id;
    sugar = await material(boss, { name_ar: 'سكر', station: 'drinks', measure: 'weight' });
    bag = await material(boss, { name_ar: 'شاي فتلة', station: 'drinks', measure: 'count', unit_ar: 'باكت' });
    bread = await material(boss, { name_ar: 'عيش', station: 'food', measure: 'count', unit_ar: 'رغيف' });
  });

  it('saves a recipe per item, compares sales × recipe with the counts, and tells the administration above the percent', async () => {
    const put = (lines: object[]) => api().put(`/v1/admin/catalog-items/${tea}/recipe`).set(bearer(boss.token)).send({ lines });
    expect((await put([{ material_id: bread, qty: 1 }])).status).toBe(400); // the food counter's material in a drink
    expect((await put([{ material_id: sugar, qty: 5 }, { material_id: sugar, qty: 5 }])).status).toBe(400);
    expect((await api().put(`/v1/admin/catalog-items/${tea}/recipe`).set(bearer(a.token)).send({ lines: [] })).status).toBe(403);
    const ok = await put([{ material_id: sugar, qty: 10 }, { material_id: bag, qty: 1 }]);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({ item: { name_ar: 'شاي', station: 'drinks' } });
    expect(ok.body.lines.map((l: any) => [l.name_ar, l.qty])).toEqual(expect.arrayContaining([['سكر', 10], ['شاي فتلة', 1]]));
    const items = (await api().get('/v1/admin/catalog-items').set(bearer(boss.token))).body;
    expect(items.find((i: any) => i.id === tea).recipe_count).toBe(2);
    const log = (await api().get('/v1/admin/audit-logs?action=catalog_item.recipe').set(bearer(boss.token))).body.items;
    expect(log[0].about).toMatchObject({ item: 'شاي' });

    // Morning leaves 2 kg of sugar and 50 bags; evening receives exactly that (both approved by themselves).
    const left1 = await report(a, { kind: 'stock_count', lines: [{ material_id: sugar, qty: 2 }, { material_id: bag, qty: 50 }] });
    expect(left1.status, JSON.stringify(left1.body)).toBe(201);
    expect((await report(b, { kind: 'shift_in', lines: [{ material_id: sugar, qty: 2 }, { material_id: bag, qty: 50 }] })).body.status).toBe('approved');

    // Evening sells 10 teas: 100 g of sugar and 10 bags expected.
    const driver = await makeDriver(boss.token);
    await api().post(`/v1/admin/drivers/${driver.id}/grants`).set(bearer(boss.token)).set('Idempotency-Key', uuid()).send({ asset: 'POINTS', amount: 100 }).expect(201);
    const sale = await api().post('/v1/scanner/kitchen/sales').set(bearer(b.token))
      .send({ client_event_id: uuid(), qr: await driver.qr(), items: [{ item_id: tea, qty: 10 }], expected_total: 100 });
    expect(sale.status, JSON.stringify(sale.body)).toBe(201);

    // Evening leaves 1.85 kg (150 g used, +50%) and 40 bags (as expected). Morning receives it: the sugar is reported.
    await report(b, { kind: 'stock_count', lines: [{ material_id: sugar, qty: 1.85 }, { material_id: bag, qty: 40 }] }).then((r) => expect(r.status).toBe(201));
    expect(await variances(boss.id)).toEqual([]); // nothing until the count is approved
    await report(a, { kind: 'shift_in', lines: [{ material_id: sugar, qty: 1.85 }, { material_id: bag, qty: 40 }] }).then((r) => expect(r.body.status).toBe('approved'));
    const v = await variances(boss.id);
    expect(v).toHaveLength(1);
    expect(v[0]).toContain('سكر: متوقع 0.1 كجم، فعلي 0.15 كجم (+50%)');
    expect(v[0]).not.toContain('شاي فتلة');

    const stock = (await api().get('/v1/admin/staff-reports/stock?station=drinks').set(bearer(boss.token))).body;
    expect(stock.variance_alert_pct).toBe(10);
    const s = stock.materials.find((m: any) => m.material_id === sugar);
    expect(s.use).toMatchObject({ used: 0.15, expected: 0.1, variance: 0.05, variance_pct: 50 });
    expect(stock.materials.find((m: any) => m.material_id === bag).use).toMatchObject({ used: 10, expected: 10, variance: 0, variance_pct: 0 });

    // 0 turns the notification off.
    await api().patch('/v1/admin/settings').set(bearer(boss.token)).send({ settings: { recipeVariancePct: 0 } }).expect(200);
    await report(a, { kind: 'stock_count', lines: [{ material_id: sugar, qty: 1 }, { material_id: bag, qty: 40 }] }).then((r) => expect(r.status).toBe(201));
    await report(b, { kind: 'shift_in', lines: [{ material_id: sugar, qty: 1 }, { material_id: bag, qty: 40 }] }).then((r) => expect(r.body.status).toBe('approved'));
    expect(await variances(boss.id)).toHaveLength(1);

    // Clearing the recipe leaves the item without one.
    expect((await put([])).body.lines).toEqual([]);
  });

  it('shows each item against its recipe: exact for a material in one item, split by the expected when shared', async () => {
    const hot = (await api().get('/v1/admin/catalog-items').set(bearer(boss.token))).body.find((i: any) => i.id === tea).food_kind_id;
    const coffee = (await api().post('/v1/admin/catalog-items').set(bearer(boss.token)).send({ name_ar: 'قهوة', price_points: 10, food_kind_id: hot }).expect(201)).body.id;
    const recipe = (item: string, lines: object[]) => api().put(`/v1/admin/catalog-items/${item}/recipe`).set(bearer(boss.token)).send({ lines }).expect(200);
    await recipe(tea, [{ material_id: sugar, qty: 10 }, { material_id: bag, qty: 1 }]);
    await recipe(coffee, [{ material_id: sugar, qty: 20 }]);

    await report(a, { kind: 'stock_count', lines: [{ material_id: sugar, qty: 2 }, { material_id: bag, qty: 50 }] }).then((r) => expect(r.status).toBe(201));
    await report(b, { kind: 'shift_in', lines: [{ material_id: sugar, qty: 2 }, { material_id: bag, qty: 50 }] }).then((r) => expect(r.body.status).toBe('approved'));
    // 10 teas (100 g sugar, 10 bags) and 5 coffees (100 g sugar).
    const driver = await makeDriver(boss.token);
    await api().post(`/v1/admin/drivers/${driver.id}/grants`).set(bearer(boss.token)).set('Idempotency-Key', uuid()).send({ asset: 'POINTS', amount: 200 }).expect(201);
    await api().post('/v1/scanner/kitchen/sales').set(bearer(b.token))
      .send({ client_event_id: uuid(), qr: await driver.qr(), items: [{ item_id: tea, qty: 10 }, { item_id: coffee, qty: 5 }], expected_total: 150 }).expect(201);
    // 300 g of sugar used (200 g expected: +50%), 12 bags (10 expected).
    await report(b, { kind: 'stock_count', lines: [{ material_id: sugar, qty: 1.7 }, { material_id: bag, qty: 38 }] }).then((r) => expect(r.status).toBe(201));
    await report(a, { kind: 'shift_in', lines: [{ material_id: sugar, qty: 1.7 }, { material_id: bag, qty: 38 }] }).then((r) => expect(r.body.status).toBe('approved'));

    const check = (byItem: any[]) => Object.fromEntries(byItem.map((u) => [u.name_ar, [u.units, u.recipe_per_unit, u.expected, u.used, u.used_per_unit, u.diff_pct, u.exact]]));
    const stock = (await api().get('/v1/admin/staff-reports/stock?station=drinks').set(bearer(boss.token))).body;
    const of = (id: string) => stock.materials.find((m: any) => m.material_id === id).use;
    // Sugar: each item takes half of the 300 g, as each should have taken half.
    expect(check(of(sugar).by_item)).toEqual({ 'شاي': [10, 10, 0.1, 0.15, 15, 50, false], 'قهوة': [5, 20, 0.1, 0.15, 30, 50, false] });
    // Bags: tea only, so measured exactly.
    expect(check(of(bag).by_item)).toEqual({ 'شاي': [10, 1, 10, 12, 1.2, 20, true] });

    // The evening shift shows the same.
    const list = (await api().get('/v1/admin/shift-analysis/shifts?station=drinks').set(bearer(boss.token))).body;
    const evening = list.find((x: any) => x.scanner_name === 'وردية المساء').id;
    const shift = (await api().get(`/v1/admin/shift-analysis?station=drinks&shift_id=${evening}`).set(bearer(boss.token))).body;
    const sh = (id: string) => shift.materials.find((m: any) => m.material_id === id).by_item;
    expect(check(sh(sugar))).toEqual(check(of(sugar).by_item));
    expect(check(sh(bag))).toEqual(check(of(bag).by_item));
  });
});
