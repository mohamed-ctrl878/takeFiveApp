import { beforeEach, describe, expect, it } from 'vitest';
import { api, bearer, makeAdmin, makeDriver, makeScanner, makeVehicleClass, resetDb, uuid } from './helpers.js';

type Admin = Awaited<ReturnType<typeof makeAdmin>>;
type Cashier = Awaited<ReturnType<typeof makeScanner>>;

const station = async (boss: Admin, name: string, s: 'gate' | 'food' | 'drinks') => {
  const c = await makeScanner(boss.token, name);
  if (s !== 'gate') await api().patch(`/v1/admin/staff/${c.id}`).set(bearer(boss.token)).send({ station: s }).expect(200);
  return c;
};
const report = async (who: Cashier, body: object) => {
  const r = await api().post('/v1/scanner/reports').set(bearer(who.token)).send({ client_key: uuid(), ...body });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
};
const approve = (boss: Admin, id: string) => api().post(`/v1/admin/staff-reports/${id}/approve`).set(bearer(boss.token)).send({}).expect(200);
const material = async (boss: Admin, body: object) => (await api().post('/v1/admin/stock-materials').set(bearer(boss.token)).send(body).expect(201)).body.id as string;
const analysis = async (boss: Admin, q: string) => {
  const r = await api().get(`/v1/admin/shift-analysis?${q}`).set(bearer(boss.token));
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
};
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());
const shifts = async (boss: Admin, s: string) => (await api().get(`/v1/admin/shift-analysis/shifts?station=${s}`).set(bearer(boss.token)).expect(200)).body;

describe('shift analysis', () => {
  let boss: Admin;
  beforeEach(async () => { await resetDb(); boss = await makeAdmin(); await makeVehicleClass(boss.token); });

  it('a counter shift: received + delivered − sales × recipes = what should be left, beside what was left', async () => {
    const a = await station(boss, 'وردية الصباح', 'drinks');
    const b = await station(boss, 'وردية المساء', 'drinks');
    const hot = (await api().post('/v1/admin/food/kinds').set(bearer(boss.token)).send({ code: 'HOT', name_ar: 'مشروب ساخن', station: 'drinks' }).expect(201)).body.id;
    const tea = (await api().post('/v1/admin/catalog-items').set(bearer(boss.token)).send({ name_ar: 'شاي', price_points: 10, food_kind_id: hot }).expect(201)).body.id;
    const sugar = await material(boss, { name_ar: 'سكر', station: 'drinks', measure: 'weight' });
    const bag = await material(boss, { name_ar: 'شاي فتلة', station: 'drinks', measure: 'count', unit_ar: 'باكت' });
    await api().put(`/v1/admin/catalog-items/${tea}/recipe`).set(bearer(boss.token)).send({ lines: [{ material_id: sugar, qty: 10 }, { material_id: bag, qty: 1 }] }).expect(200);

    // No shift yet.
    expect((await analysis(boss, 'station=drinks')).window).toBeNull();

    // Morning leaves 2 kg and 50 bags; evening receives exactly that: the evening shift starts.
    await report(a, { kind: 'stock_count', lines: [{ material_id: sugar, qty: 2 }, { material_id: bag, qty: 50 }] });
    expect((await report(b, { kind: 'shift_in', lines: [{ material_id: sugar, qty: 2 }, { material_id: bag, qty: 50 }] })).status).toBe('approved');
    // The administration delivers 1 kg and 20 bags (approved), and 5 bags not approved yet.
    await approve(boss, (await report(b, { kind: 'stock_in', lines: [{ material_id: sugar, qty: 1 }, { material_id: bag, qty: 20 }] })).id);
    await report(b, { kind: 'stock_in', lines: [{ material_id: bag, qty: 5 }] });

    // Evening sells 10 teas.
    const driver = await makeDriver(boss.token);
    await api().post(`/v1/admin/drivers/${driver.id}/grants`).set(bearer(boss.token)).set('Idempotency-Key', uuid()).send({ asset: 'POINTS', amount: 100 }).expect(201);
    await api().post('/v1/scanner/kitchen/sales').set(bearer(b.token))
      .send({ client_event_id: uuid(), qr: await driver.qr(), items: [{ item_id: tea, qty: 10 }], expected_total: 100 }).expect(201);

    // The open shift: what should be left so far; nothing left counted yet.
    let x = await analysis(boss, 'station=drinks');
    expect(x.window).toMatchObject({ open: true, scanner_name: 'وردية المساء' });
    const row = (id: string) => x.materials.find((m: any) => m.material_id === id);
    expect(row(sugar)).toMatchObject({ opening: 2, received: 1, pending_received: 0, expected_use: 0.1, should_be_left: 2.9, left: null, diff: null });
    expect(row(bag)).toMatchObject({ opening: 50, received: 20, pending_received: 5, expected_use: 10, should_be_left: 60, left: null });
    expect(x.made).toEqual([expect.objectContaining({ name_ar: 'شاي', qty: 10, qty_points: 10, points: 100, qty_food: 0, has_recipe: true })]);
    expect(x.totals).toMatchObject({ orders: 1, units: 10, points: 100, short_materials: 0 });

    // Evening leaves 2.8 kg (100 g missing) and 60 bags: the shift closes at that count.
    await report(b, { kind: 'stock_count', lines: [{ material_id: sugar, qty: 2.8 }, { material_id: bag, qty: 60 }] });
    x = await analysis(boss, 'station=drinks');
    expect(x.window.open).toBe(false);
    expect(row(sugar)).toMatchObject({ should_be_left: 2.9, left: 2.8, used: 0.2, diff: -0.1, diff_pct: -100, over_limit: true });
    expect(row(bag)).toMatchObject({ should_be_left: 60, left: 60, diff: 0, over_limit: false });
    expect(x.totals).toMatchObject({ short_materials: 1, over_limit: 1 });
    const evening = x.window.shift_id;

    // Morning receives it: a new shift, listed first; the evening one stays readable by its id.
    await report(a, { kind: 'shift_in', lines: [{ material_id: sugar, qty: 2.8 }, { material_id: bag, qty: 60 }] });
    const list = await shifts(boss, 'drinks');
    expect(list.map((s: any) => [s.scanner_name, s.open])).toEqual([['وردية الصباح', true], ['وردية المساء', false]]);
    expect((await analysis(boss, 'station=drinks')).window.scanner_name).toBe('وردية الصباح');
    x = await analysis(boss, `station=drinks&shift_id=${evening}`);
    expect(row(sugar).diff).toBe(-0.1);

    // By period: today's counts bound the materials; the sales can be one cashier's.
    x = await analysis(boss, `station=drinks&mode=period&from=${today()}&to=${today()}`);
    expect(x.counts.from).not.toBeNull();
    expect(row(sugar)).toMatchObject({ opening: 2, received: 1, expected_use: 0.1, left: 2.8, diff: -0.1 });
    expect(x.made[0].qty).toBe(10);
    expect((await analysis(boss, `station=drinks&mode=period&scanner_id=${a.id}`)).made).toEqual([]);

    expect((await api().get(`/v1/admin/shift-analysis?station=drinks&shift_id=${uuid()}`).set(bearer(boss.token))).status).toBe(404);
    expect((await api().get('/v1/admin/shift-analysis?station=drinks').set(bearer(b.token))).status).toBe(403);
  });

  it('a gate shift: the cash received, minus what was paid and handed back, is what the cashier should hold', async () => {
    const gate = await station(boss, 'أحمد', 'gate');
    await approve(boss, (await report(gate, { kind: 'cash_in', amount_minor: 500000 })).id);
    const driver = await makeDriver(boss.token);
    await api().post(`/v1/admin/drivers/${driver.id}/grants`).set(bearer(boss.token)).set('Idempotency-Key', uuid()).send({ asset: 'EGP', amount: 50000 }).expect(201);
    const qr = await driver.qr();
    await api().post('/v1/scanner/scan').set(bearer(gate.token)).send({ qr }).expect(200);
    await api().post('/v1/scanner/cash-outs').set(bearer(gate.token)).send({ client_event_id: uuid(), qr, amount_minor: 10000, method: 'cash' }).expect(201);
    // A top-up in the same shift, then the hand-back closes it.
    await approve(boss, (await report(gate, { kind: 'cash_in', amount_minor: 100000 })).id);
    await approve(boss, (await report(gate, { kind: 'cash_out', amount_minor: 400000 })).id);
    // The next shift starts with a receipt waiting for approval.
    await report(gate, { kind: 'cash_in', amount_minor: 200000 });

    const list = await shifts(boss, 'gate');
    expect(list.map((s: any) => s.open)).toEqual([true, false]);

    const first = await analysis(boss, `station=gate&shift_id=${list[1].id}`);
    expect(first.cash).toMatchObject({ opening_minor: 0, received_minor: 600000, returned_minor: 400000, paid_cash_minor: 10000, paid_count: 1, should_hold_minor: 190000 });
    expect(first.cash.movements.map((m: any) => m.kind)).toEqual(['cash_out', 'cash_in', 'paid_cash', 'cash_in']);

    const open = await analysis(boss, 'station=gate');
    expect(open.window).toMatchObject({ open: true, scanner_name: 'أحمد' });
    expect(open.cash).toMatchObject({ opening_minor: 190000, received_minor: 0, pending_in_minor: 200000, should_hold_minor: 190000 });

    const day = await analysis(boss, `station=gate&mode=period&from=${today()}&to=${today()}&scanner_id=${gate.id}`);
    expect(day.cash).toMatchObject({ received_minor: 600000, paid_cash_minor: 10000, returned_minor: 400000 });
  });
});
