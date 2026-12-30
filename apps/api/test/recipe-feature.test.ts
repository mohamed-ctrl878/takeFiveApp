import { beforeEach, describe, expect, it } from 'vitest';
import { api, bearer, makeAdmin, makeDriver, makeScanner, makeVehicleClass, owner as db, resetDb, uuid } from './helpers.js';

/**
 * Standard recipes as a feature, end to end: the recipe of an item → what was sold or handed out → the counts the
 * cashiers send → what the administration sees (shift analysis, the materials report, the variance notification).
 */
type Admin = Awaited<ReturnType<typeof makeAdmin>>;
type Cashier = Awaited<ReturnType<typeof makeScanner>>;
type Driver = Awaited<ReturnType<typeof makeDriver>>;

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());

async function world() {
  await resetDb({ cooldownMinutes: 0 });
  const boss = await makeAdmin();
  await makeVehicleClass(boss.token);
  const counter = async (name: string, station: 'food' | 'drinks' = 'drinks') => {
    const c = await makeScanner(boss.token, name);
    await api().patch(`/v1/admin/staff/${c.id}`).set(bearer(boss.token)).send({ station }).expect(200);
    return c;
  };
  const kind = async (code: string, name_ar: string, station: 'food' | 'drinks' = 'drinks') =>
    (await api().post('/v1/admin/food/kinds').set(bearer(boss.token)).send({ code, name_ar, station, extra_max: 0 }).expect(201)).body.id as string;
  const item = async (name_ar: string, food_kind_id?: string) =>
    (await api().post('/v1/admin/catalog-items').set(bearer(boss.token)).send({ name_ar, price_points: 10, ...(food_kind_id ? { food_kind_id } : {}) }).expect(201)).body.id as string;
  const material = async (name_ar: string, measure: 'weight' | 'count' = 'weight', station: 'food' | 'drinks' = 'drinks') =>
    (await api().post('/v1/admin/stock-materials').set(bearer(boss.token))
      .send({ name_ar, station, measure, ...(measure === 'count' ? { unit_ar: 'قطعة' } : {}) }).expect(201)).body.id as string;
  const recipe = (itemId: string, lines: { material_id: string; qty: number }[], token = boss.token) =>
    api().put(`/v1/admin/catalog-items/${itemId}/recipe`).set(bearer(token)).send({ lines });
  const report = async (who: Cashier, body: object) => {
    const r = await api().post('/v1/scanner/reports').set(bearer(who.token)).send({ client_key: uuid(), ...body });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body as { id: string; status: string };
  };
  const approve = (id: string) => api().post(`/v1/admin/staff-reports/${id}/approve`).set(bearer(boss.token)).send({}).expect(200);
  const lines = (m: Record<string, number>) => Object.entries(m).map(([material_id, qty]) => ({ material_id, qty }));
  const driver = async (points = 1000) => {
    const d = await makeDriver(boss.token);
    await api().post(`/v1/admin/drivers/${d.id}/grants`).set(bearer(boss.token)).set('Idempotency-Key', uuid()).send({ asset: 'POINTS', amount: points }).expect(201);
    return d;
  };
  const sell = async (who: Cashier, d: Driver, itemId: string, qty: number) => {
    const r = await api().post('/v1/scanner/kitchen/sales').set(bearer(who.token))
      .send({ client_event_id: uuid(), qr: await d.qr(), items: [{ item_id: itemId, qty }], expected_total: qty * 10 });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
  };
  /** A gift of N of a kind, handed out at the counter (like «كوب قوة» given as a bonus). */
  const giftAndHandOut = async (who: Cashier, d: Driver, kindId: string, itemId: string, qty: number) => {
    await api().post('/v1/admin/bonuses').set(bearer(boss.token))
      .send({ title: 'هدية', asset: 'FOOD', amount: qty, food_kind_id: kindId, target: 'list', driver_ids: [d.id] }).expect(201);
    const r = await api().post('/v1/scanner/kitchen/redeem').set(bearer(who.token))
      .send({ client_event_id: uuid(), qr: await d.qr(), lines: [{ item_id: itemId, qty }] });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
  };
  const variances = async () =>
    (await db.query(`SELECT body FROM notifications WHERE user_id = $1 AND kind = 'stock.variance' ORDER BY created_at`, [boss.id])).rows.map((r) => r.body as string);
  const analysis = async (q: string) => {
    const r = await api().get(`/v1/admin/shift-analysis?${q}`).set(bearer(boss.token));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body;
  };
  const stock = async (q = 'station=drinks') => (await api().get(`/v1/admin/staff-reports/stock?${q}`).set(bearer(boss.token)).expect(200)).body;
  return { boss, counter, kind, item, material, recipe, report, approve, lines, driver, sell, giftAndHandOut, variances, analysis, stock };
}
type W = Awaited<ReturnType<typeof world>>;

describe('recipes as a feature', () => {
  let w: W; let sugar: string; let coffee: string; let cups: string; let strong: string; let strongKind: string; let tea: string;
  beforeEach(async () => {
    w = await world();
    sugar = await w.material('سكر');
    coffee = await w.material('بن');
    cups = await w.material('أكواب', 'count');
    strongKind = await w.kind('STRONG', 'كوب قوة');
    strong = await w.item('قوة', strongKind);
    tea = await w.item('شاي', await w.kind('TEA', 'مشروب ساخن'));
    await w.recipe(strong, [{ material_id: sugar, qty: 50 }, { material_id: coffee, qty: 50 }, { material_id: cups, qty: 1 }]).expect(200);
    await w.recipe(tea, [{ material_id: sugar, qty: 10 }, { material_id: cups, qty: 1 }]).expect(200);
  });

  it('received 500 kg, used 4 cups (200 g), handed over 400 kg: the 99.8 kg shortage shows everywhere', async () => {
    const m = await w.counter('محمد');
    // The same cashier receives after their own handover: no one to compare with, the administration approves.
    const got = await w.report(m, { kind: 'shift_in', lines: w.lines({ [sugar]: 500, [coffee]: 500, [cups]: 100 }) });
    expect(got.status).toBe('pending');
    await w.approve(got.id);
    await w.giftAndHandOut(m, await w.driver(), strongKind, strong, 4);
    const left = await w.report(m, { kind: 'stock_count', lines: w.lines({ [sugar]: 400, [coffee]: 400, [cups]: 96 }) });
    await w.approve(left.id);

    // 1. The administration is told at once.
    const v = await w.variances();
    expect(v).toHaveLength(1);
    expect(v[0]).toContain('سكر: متوقع 0.2 كجم، فعلي 100 كجم');
    expect(v[0]).toContain('بن: متوقع 0.2 كجم، فعلي 100 كجم');
    expect(v[0]).not.toContain('أكواب'); // 4 cups out, 4 cups used

    // 2. The shift analysis of that shift.
    const x = await w.analysis('station=drinks');
    const row = (id: string) => x.materials.find((r: any) => r.material_id === id);
    expect(row(sugar)).toMatchObject({ opening: 500, received: 0, expected_use: 0.2, should_be_left: 499.8, left: 400, used: 100, diff: -99.8, over_limit: true });
    expect(row(cups)).toMatchObject({ expected_use: 4, should_be_left: 96, left: 96, diff: 0, over_limit: false });
    expect(x.made).toEqual([expect.objectContaining({ name_ar: 'قوة', qty: 4, has_recipe: true })]);
    expect(x.totals).toMatchObject({ short_materials: 2 });

    // 3. The materials report for today.
    const s = (await w.stock()).materials.find((r: any) => r.material_id === sugar);
    expect(s.use).toMatchObject({ start_qty: 500, end_qty: 400, used: 100, expected: 0.2 });
    expect(s.use.variance).toBeCloseTo(99.8, 3);
  });

  it('a fresh start: 250 kg delivered before any count, 6 cups, 249.7 kg left: used 0.3, as the recipe', async () => {
    const m = await w.counter('محمد');
    await w.approve((await w.report(m, { kind: 'stock_in', lines: w.lines({ [sugar]: 250, [coffee]: 250, [cups]: 100 }) })).id);
    await w.giftAndHandOut(m, await w.driver(), strongKind, strong, 6);
    await w.approve((await w.report(m, { kind: 'stock_count', lines: w.lines({ [sugar]: 249.7, [coffee]: 249.7, [cups]: 94 }) })).id);
    const s = (await w.stock()).materials.find((r: any) => r.material_id === sugar);
    expect(s.use).toMatchObject({ start_qty: 0, received: 250, end_qty: 249.7, used: 0.3, expected: 0.3, variance: 0 });
    expect(await w.variances()).toEqual([]);
    // «تحليل الورديات» starts a shift at «استلام وردية»: none was made, so there is no shift to show.
    expect((await w.analysis('station=drinks')).window).toBeNull();
  });

  it('a fresh start with too much used: told at once', async () => {
    const m = await w.counter('محمد');
    await w.approve((await w.report(m, { kind: 'stock_in', lines: w.lines({ [sugar]: 250, [coffee]: 250, [cups]: 100 }) })).id);
    await w.giftAndHandOut(m, await w.driver(), strongKind, strong, 6);
    await w.approve((await w.report(m, { kind: 'stock_count', lines: w.lines({ [sugar]: 249, [coffee]: 249.7, [cups]: 94 }) })).id);
    const v = await w.variances();
    expect(v).toHaveLength(1);
    expect(v[0]).toContain('سكر: متوقع 0.3 كجم، فعلي 1 كجم');
    expect(v[0]).not.toContain('بن');
  });

  it('everything as the recipe says: no notification, every difference is zero', async () => {
    const m = await w.counter('محمد');
    await w.approve((await w.report(m, { kind: 'shift_in', lines: w.lines({ [sugar]: 500, [coffee]: 500, [cups]: 100 }) })).id);
    await w.giftAndHandOut(m, await w.driver(), strongKind, strong, 4);
    await w.approve((await w.report(m, { kind: 'stock_count', lines: w.lines({ [sugar]: 499.8, [coffee]: 499.8, [cups]: 96 }) })).id);
    expect(await w.variances()).toEqual([]);
    const x = await w.analysis('station=drinks');
    for (const r of x.materials) expect(r.diff, r.name_ar).toBe(0);
    expect(x.totals).toMatchObject({ short_materials: 0, over_limit: 0 });
  });

  it('sales for points and gift hand-outs both count against the recipe', async () => {
    const m = await w.counter('محمد');
    await w.approve((await w.report(m, { kind: 'shift_in', lines: w.lines({ [sugar]: 10, [coffee]: 10, [cups]: 100 }) })).id);
    const d = await w.driver();
    await w.sell(m, d, strong, 2);          // 100 g sugar, 100 g coffee, 2 cups
    await w.giftAndHandOut(m, d, strongKind, strong, 3); // 150 g, 150 g, 3 cups
    await w.sell(m, d, tea, 5);             // 50 g sugar, 5 cups
    const x = await w.analysis('station=drinks');
    const row = (id: string) => x.materials.find((r: any) => r.material_id === id);
    expect(row(sugar).expected_use).toBe(0.3);
    expect(row(coffee).expected_use).toBe(0.25);
    expect(row(cups).expected_use).toBe(10);
  });

  it('a material shared by two items is split between them; one used by a single item is exact', async () => {
    const m = await w.counter('محمد');
    await w.approve((await w.report(m, { kind: 'shift_in', lines: w.lines({ [sugar]: 10, [coffee]: 10, [cups]: 100 }) })).id);
    const d = await w.driver();
    await w.sell(m, d, strong, 2); // sugar 100 g expected
    await w.sell(m, d, tea, 10);   // sugar 100 g expected
    // 300 g of sugar really used: 50% above, split half and half.
    await w.approve((await w.report(m, { kind: 'stock_count', lines: w.lines({ [sugar]: 9.7, [coffee]: 9.9, [cups]: 88 }) })).id);
    const s = (await w.stock()).materials.find((r: any) => r.material_id === sugar);
    const by = Object.fromEntries(s.use.by_item.map((i: any) => [i.name_ar, i]));
    expect(by['قوة']).toMatchObject({ units: 2, recipe_per_unit: 50, expected: 0.1, used: 0.15, used_per_unit: 75, exact: false });
    expect(by['شاي']).toMatchObject({ units: 10, recipe_per_unit: 10, expected: 0.1, used: 0.15, used_per_unit: 15, exact: false });
    const c = (await w.stock()).materials.find((r: any) => r.material_id === coffee);
    expect(c.use.by_item).toEqual([expect.objectContaining({ name_ar: 'قوة', units: 2, used: 0.1, used_per_unit: 50, exact: true })]);
  });

  it('what the administration delivered counts once approved; before that it does not', async () => {
    const m = await w.counter('محمد');
    await w.approve((await w.report(m, { kind: 'shift_in', lines: w.lines({ [sugar]: 6, [coffee]: 2, [cups]: 10 }) })).id);
    const delivered = await w.report(m, { kind: 'stock_in', lines: w.lines({ [sugar]: 494, [coffee]: 498 }) });
    let x = await w.analysis('station=drinks');
    expect(x.materials.find((r: any) => r.material_id === sugar)).toMatchObject({ opening: 6, received: 0, pending_received: 494 });
    await w.approve(delivered.id);
    await w.giftAndHandOut(m, await w.driver(), strongKind, strong, 4);
    await w.approve((await w.report(m, { kind: 'stock_count', lines: w.lines({ [sugar]: 499.8, [coffee]: 499.8, [cups]: 6 }) })).id);
    x = await w.analysis('station=drinks');
    expect(x.materials.find((r: any) => r.material_id === sugar)).toMatchObject({ opening: 6, received: 494, should_be_left: 499.8, left: 499.8, diff: 0 });
    expect(await w.variances()).toEqual([]);
  });

  it('a count that jumps up without a delivery: the use is negative and flagged, never a notification of overuse', async () => {
    const m = await w.counter('محمد');
    await w.approve((await w.report(m, { kind: 'stock_count', lines: w.lines({ [sugar]: 6, [coffee]: 2, [cups]: 10 }) })).id);
    await w.approve((await w.report(m, { kind: 'shift_in', lines: w.lines({ [sugar]: 500, [coffee]: 500, [cups]: 10 }) })).id);
    const s = (await w.stock()).materials.find((r: any) => r.material_id === sugar);
    expect(s.use.used).toBeLessThan(0); // the screen says «استلام لم يُسجَّل؟»
    expect(await w.variances()).toEqual([]);
  });

  it('the notification threshold: just under the percent is quiet, just over it tells; 0 turns it off', async () => {
    const m = await w.counter('محمد');
    const d = await w.driver();
    const shift = async (leftSugar: number) => {
      await w.approve((await w.report(m, { kind: 'shift_in', lines: w.lines({ [sugar]: 10, [coffee]: 10, [cups]: 100 }) })).id);
      await w.sell(m, d, tea, 10); // 100 g expected
      await w.approve((await w.report(m, { kind: 'stock_count', lines: w.lines({ [sugar]: leftSugar, [coffee]: 10, [cups]: 90 }) })).id);
    };
    await shift(9.891); // 109 g: +9%
    expect(await w.variances()).toEqual([]);
    await shift(9.889); // 111 g: +11%
    const v = await w.variances();
    expect(v).toHaveLength(1);
    expect(v[0]).toContain('سكر');
    await api().patch('/v1/admin/settings').set(bearer(w.boss.token)).send({ settings: { recipeVariancePct: 0 } }).expect(200);
    await shift(9); // 1 kg: far above, but off
    expect(await w.variances()).toHaveLength(1);
  });

  it('a handover received as it was left is approved by itself; received differently it waits for the administration', async () => {
    const a = await w.counter('الصباح'); const b = await w.counter('المساء');
    await w.report(a, { kind: 'stock_count', lines: w.lines({ [sugar]: 5, [coffee]: 5, [cups]: 50 }) });
    expect((await w.report(b, { kind: 'shift_in', lines: w.lines({ [sugar]: 5, [coffee]: 5, [cups]: 50 }) })).status).toBe('approved');
    await w.report(b, { kind: 'stock_count', lines: w.lines({ [sugar]: 5, [coffee]: 5, [cups]: 50 }) });
    const diff = await w.report(a, { kind: 'shift_in', lines: w.lines({ [sugar]: 4, [coffee]: 5, [cups]: 50 }) });
    expect(diff.status).toBe('pending');
    const notes = (await db.query(`SELECT kind FROM notifications WHERE user_id = $1`, [w.boss.id])).rows.map((r) => r.kind);
    expect(notes).toContain('staff_report.mismatch');
  });

  it('a material in no recipe shows its use with no expectation; an item with no recipe is marked', async () => {
    const m = await w.counter('محمد');
    const napkins = await w.material('مناديل', 'count');
    const water = await w.item('مياه', await w.kind('WATER', 'مياه'));
    await w.approve((await w.report(m, { kind: 'shift_in', lines: w.lines({ [sugar]: 1, [coffee]: 1, [cups]: 10, [napkins]: 100 }) })).id);
    await w.sell(m, await w.driver(), water, 2);
    await w.approve((await w.report(m, { kind: 'stock_count', lines: w.lines({ [sugar]: 1, [coffee]: 1, [cups]: 10, [napkins]: 80 }) })).id);
    const s = (await w.stock()).materials.find((r: any) => r.material_id === napkins);
    expect(s.use).toMatchObject({ used: 20, expected: null });
    const x = await w.analysis('station=drinks');
    expect(x.made).toEqual([expect.objectContaining({ name_ar: 'مياه', qty: 2, has_recipe: false })]);
    expect(await w.variances()).toEqual([]);
  });

  it('the recipe itself: the right counter only, no material twice, stopped ones refused, positive amounts, the administration only', async () => {
    const bread = await w.material('عيش', 'count', 'food');
    const stopped = await w.material('قرفة');
    await api().patch(`/v1/admin/stock-materials/${stopped}`).set(bearer(w.boss.token)).send({ active: false }).expect(200);
    expect((await w.recipe(tea, [{ material_id: bread, qty: 1 }])).status).toBe(400);
    expect((await w.recipe(tea, [{ material_id: sugar, qty: 5 }, { material_id: sugar, qty: 5 }])).status).toBe(400);
    expect((await w.recipe(tea, [{ material_id: stopped, qty: 1 }])).status).toBe(400);
    expect((await w.recipe(tea, [{ material_id: sugar, qty: 0 }])).status).toBe(400);
    expect((await w.recipe(tea, [{ material_id: sugar, qty: -3 }])).status).toBe(400);
    expect((await w.recipe(tea, [{ material_id: uuid(), qty: 1 }])).status).toBe(400);
    expect((await w.recipe(uuid(), [{ material_id: sugar, qty: 1 }])).status).toBe(404);
    const cashier = await w.counter('محمد');
    expect((await w.recipe(tea, [], cashier.token)).status).toBe(403);
    // Grams to 3 decimals; the whole recipe is replaced each time.
    const r = await w.recipe(tea, [{ material_id: sugar, qty: 7.12345 }]);
    expect(r.status).toBe(200);
    expect(r.body.lines).toEqual([expect.objectContaining({ name_ar: 'سكر', qty: 7.123 })]);
    expect((await api().get(`/v1/admin/catalog-items/${tea}/recipe`).set(bearer(w.boss.token))).body.lines).toHaveLength(1);
  });

  it('counts are whole for pieces, to the gram for weight, and every material must be counted', async () => {
    const m = await w.counter('محمد');
    const bad = (body: object) => api().post('/v1/scanner/reports').set(bearer(m.token)).send({ client_key: uuid(), ...body });
    expect((await bad({ kind: 'stock_count', lines: w.lines({ [sugar]: 1, [coffee]: 1, [cups]: 1.5 }) })).status).toBe(400);
    expect((await bad({ kind: 'stock_count', lines: w.lines({ [sugar]: 1.0001, [coffee]: 1, [cups]: 1 }) })).status).toBe(400);
    const missing = await bad({ kind: 'stock_count', lines: w.lines({ [sugar]: 1, [coffee]: 1 }) });
    expect(missing.status).toBe(400);
    expect(missing.body.missing).toEqual(['أكواب']);
    // A delivery lists only what came.
    expect((await bad({ kind: 'stock_in', lines: w.lines({ [sugar]: 2 }) })).status).toBe(201);
  });

  it('the food counter\'s materials and sales never mix with the drinks counter', async () => {
    const drinks = await w.counter('مشروبات');
    const food = await w.counter('مطبخ', 'food');
    const bread = await w.material('عيش', 'count', 'food');
    const sandwich = await w.item('ساندويتش', await w.kind('SAND', 'ساندويتش', 'food'));
    await w.recipe(sandwich, [{ material_id: bread, qty: 1 }]).expect(200);
    await w.approve((await w.report(food, { kind: 'shift_in', lines: w.lines({ [bread]: 50 }) })).id);
    await w.approve((await w.report(drinks, { kind: 'shift_in', lines: w.lines({ [sugar]: 1, [coffee]: 1, [cups]: 10 }) })).id);
    const d = await w.driver();
    await w.sell(food, d, sandwich, 3);
    await w.sell(drinks, d, tea, 2);
    const f = await w.analysis('station=food');
    expect(f.materials.map((r: any) => r.material_id)).toEqual([bread]);
    expect(f.materials[0].expected_use).toBe(3);
    const x = await w.analysis('station=drinks');
    expect(x.materials.map((r: any) => r.material_id)).not.toContain(bread);
    expect(x.materials.find((r: any) => r.material_id === sugar).expected_use).toBe(0.02);
  });

  it('by period: the day\'s counts bound the materials, and one cashier\'s sales can be picked', async () => {
    const a = await w.counter('الصباح'); const b = await w.counter('المساء');
    await w.approve((await w.report(a, { kind: 'shift_in', lines: w.lines({ [sugar]: 10, [coffee]: 10, [cups]: 100 }) })).id);
    const d = await w.driver();
    await w.sell(a, d, tea, 10);
    await w.report(a, { kind: 'stock_count', lines: w.lines({ [sugar]: 9.9, [coffee]: 10, [cups]: 90 }) });
    await w.report(b, { kind: 'shift_in', lines: w.lines({ [sugar]: 9.9, [coffee]: 10, [cups]: 90 }) });
    await w.sell(b, d, strong, 2);
    await w.approve((await w.report(b, { kind: 'stock_count', lines: w.lines({ [sugar]: 9.8, [coffee]: 9.9, [cups]: 88 }) })).id);
    const day = await w.analysis(`station=drinks&mode=period&from=${today()}&to=${today()}`);
    expect(day.materials.find((r: any) => r.material_id === sugar)).toMatchObject({ opening: 10, expected_use: 0.2, left: 9.8, diff: 0 });
    const mine = await w.analysis(`station=drinks&mode=period&from=${today()}&to=${today()}&scanner_id=${b.id}`);
    expect(mine.made).toEqual([expect.objectContaining({ name_ar: 'قوة', qty: 2 })]);
  });
});
