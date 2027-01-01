import fc from 'fast-check';
import { beforeEach, describe, expect, it } from 'vitest';
import { api, bearer, makeAdmin, makeCompanion, makeDriver, makeScanner, makeVehicleClass, owner as db, resetDb, uuid } from './helpers.js';
import { factory } from './factories.js';

/** Test campaign phase 3: food and drinks, gifts, shifts, materials and recipes. */

type Admin = Awaited<ReturnType<typeof makeAdmin>>;
type Cashier = Awaited<ReturnType<typeof makeScanner>>;
type Driver = Awaited<ReturnType<typeof makeDriver>>;

async function world() {
  await resetDb({ cooldownMinutes: 0 });
  const boss = await makeAdmin();
  const B = bearer(boss.token);
  const vehicle = await makeVehicleClass(boss.token);
  const counter = async (name: string, station: 'food' | 'drinks' | 'gate' = 'drinks', branchId?: string) => {
    const c = await makeScanner(boss.token, name, branchId);
    if (station !== 'gate') await api().patch(`/v1/admin/staff/${c.id}`).set(B).send({ station }).expect(200);
    return c;
  };
  const kind = async (code: string, name_ar: string, station: 'food' | 'drinks' = 'drinks') =>
    (await api().post('/v1/admin/food/kinds').set(B).send({ code, name_ar, station, extra_max: 0 }).expect(201)).body.id as string;
  const item = async (name_ar: string, food_kind_id?: string) =>
    (await api().post('/v1/admin/catalog-items').set(B).send({ name_ar, price_points: 10, ...(food_kind_id ? { food_kind_id } : {}) }).expect(201)).body.id as string;
  const material = async (name_ar: string, measure: 'weight' | 'count' = 'weight') =>
    (await api().post('/v1/admin/stock-materials').set(B).send({ name_ar, station: 'drinks', measure, ...(measure === 'count' ? { unit_ar: 'قطعة' } : {}) }).expect(201)).body.id as string;
  const recipe = (itemId: string, lines: { material_id: string; qty: number }[]) =>
    api().put(`/v1/admin/catalog-items/${itemId}/recipe`).set(B).send({ lines }).expect(200);
  const report = async (who: Cashier, body: object) => {
    const r = await api().post('/v1/scanner/reports').set(bearer(who.token)).send({ client_key: uuid(), ...body });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body as { id: string; status: string; mismatch?: boolean };
  };
  const approve = (id: string) => api().post(`/v1/admin/staff-reports/${id}/approve`).set(B).send({}).expect(200);
  const lines = (m: Record<string, number>) => Object.entries(m).map(([material_id, qty]) => ({ material_id, qty }));
  const driver = async (points = 1000) => {
    const d = await makeDriver(boss.token);
    await api().post(`/v1/admin/drivers/${d.id}/grants`).set(B).set('Idempotency-Key', uuid()).send({ asset: 'POINTS', amount: points }).expect(201);
    return d;
  };
  const sell = async (who: Cashier, d: Driver, itemId: string, qty: number) => {
    const r = await api().post('/v1/scanner/kitchen/sales').set(bearer(who.token))
      .send({ client_event_id: uuid(), qr: await d.qr(), items: [{ item_id: itemId, qty }], expected_total: qty * 10 });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
  };
  const analysis = async (q: string) => {
    const r = await api().get(`/v1/admin/shift-analysis?${q}`).set(B);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body;
  };
  const mat = (a: any, id: string) => a.materials.find((m: any) => m.material_id === id);
  return { boss, B, vehicle, counter, kind, item, material, recipe, report, approve, lines, driver, sell, analysis, mat };
}
type W = Awaited<ReturnType<typeof world>>;

describe('phase 3a: the food balance', () => {
  it('T3-02: the meal that ends first is handed out first; a gift (no end) is kept for last', async () => {
    const w = await world();
    const f = await factory();
    const tea = await w.kind('TEA', 'شاي');
    const teaItem = await w.item('شاي', tea);
    await api().put(`/v1/admin/vehicle-classes/${w.vehicle}/food`).set(w.B).send({ items: [{ food_kind_id: tea, qty: 1 }] }).expect(200);
    const gate = await w.counter('بوابة', 'gate');
    const bar = await w.counter('مشروبات');
    const d = await w.driver();
    await api().post('/v1/admin/bonuses').set(w.B).send({ title: 'هدية', asset: 'FOOD', amount: 1, food_kind_id: tea, target: 'list', driver_ids: [d.id] }).expect(201);
    for (let i = 0; i < 2; i++) {
      const r = await api().post('/v1/scanner/rewards').set(bearer(gate.token)).send({ client_event_id: uuid(), qr: await d.qr(), outcome: 'POINTS', vehicle_class_id: w.vehicle });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
    }
    const lots = (await db.query(`SELECT id FROM food_lots WHERE user_id = $1 AND visit_id IS NOT NULL ORDER BY id`, [d.id])).rows.map((r) => r.id);
    await db.query(`UPDATE food_lots SET expires_at = now() + interval '1 hour' WHERE id = $1`, [lots[1]]); // the second visit's meal ends first
    const left = async () => (await db.query(
      `SELECT CASE WHEN visit_id IS NULL THEN 'gift' WHEN id = $2 THEN 'ends_first' ELSE 'ends_later' END AS k, remaining FROM food_lots WHERE user_id = $1 ORDER BY 1`,
      [d.id, lots[1]])).rows.reduce((o, r) => ({ ...o, [r.k]: r.remaining }), {} as Record<string, number>);
    const redeem = async () => {
      const r = await api().post('/v1/scanner/kitchen/redeem').set(bearer(bar.token)).send({ client_event_id: uuid(), qr: await d.qr(), lines: [{ item_id: teaItem, qty: 1 }] });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
    };
    await redeem();
    expect(await left()).toEqual({ ends_first: 0, ends_later: 1, gift: 1 });
    await redeem();
    expect(await left()).toEqual({ ends_first: 0, ends_later: 0, gift: 1 });
    await redeem();
    expect(await left()).toEqual({ ends_first: 0, ends_later: 0, gift: 0 });
    void f;
  });

  it('T3-03: a request for extra food that ran out of time cannot be approved, and is marked ended at once', async () => {
    const w = await world();
    const f = await factory();
    const sand = await f.foodKind('سندوتش', 'food', 0);
    await f.meal(w.vehicle, [{ food_kind_id: sand.id, qty: 1 }]);
    const gate = await w.counter('بوابة', 'gate');
    const cook = await w.counter('مطبخ', 'food');
    const d = await w.driver();
    await api().post('/v1/scanner/rewards').set(bearer(gate.token)).send({ client_event_id: uuid(), qr: await d.qr(), outcome: 'POINTS', vehicle_class_id: w.vehicle }).expect(201);
    const qr = await d.qr();
    await api().post('/v1/scanner/kitchen/scan').set(bearer(cook.token)).send({ qr }).expect(200);
    const req = await api().post('/v1/scanner/kitchen/extra-requests').set(bearer(cook.token))
      .send({ client_key: uuid(), qr, lines: [{ item_id: sand.itemId, qty: 3 }], reason: 'وفد كبير' });
    expect(req.status, JSON.stringify(req.body)).toBe(201);
    await db.query(`UPDATE food_extra_requests SET expires_at = now() - interval '1 second' WHERE id = $1`, [req.body.id]);
    const r = await api().post(`/v1/admin/food-requests/${req.body.id}/approve`).set(w.B).send({});
    expect(r.body.code).toBe('INVALID_STATE');
    expect((await db.query(`SELECT status FROM food_extra_requests WHERE id = $1`, [req.body.id])).rows[0].status).toBe('expired');
  });
});

describe('phase 3b: gifts, every kind to every kind of target (T3-10)', () => {
  it('who would get it: approved drivers, companions, place workers, never the pending or the suspended', async () => {
    const w = await world();
    const f = await factory();
    const tea = await w.kind('TEA', 'شاي');
    const d1 = await makeDriver(w.boss.token);
    const d2 = await makeDriver(w.boss.token);
    const pending = await makeDriver(w.boss.token, undefined, false);
    const suspended = await makeDriver(w.boss.token);
    await api().post(`/v1/admin/drivers/${suspended.id}/suspend`).set(w.B).send({ reason: 'مخالفة' }).expect(200);
    const guard = await makeCompanion(w.boss.token, 'security');
    const worker = (await api().post('/v1/admin/drivers').set(w.B).send({ member_type: 'worker', name: 'عامل', phone: `+2010${Math.floor(10_000_000 + Math.random() * 89_999_999)}`,
      id_image_key: await (async () => {
        const u = (await api().post('/v1/admin/uploads/id-card').set(w.B).send({ content_type: 'image/jpeg' })).body;
        await api().put(u.upload_url.replace(/^https?:\/\/[^/]+/, '')).set('Content-Type', 'image/jpeg').send(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]));
        return u.key;
      })() }));
    expect(worker.status, JSON.stringify(worker.body)).toBe(201);
    const workerId = worker.body.id ?? worker.body.user_id;
    // one visit for d1 this month, so the "top" target has someone
    const gate = await w.counter('بوابة', 'gate');
    await api().post('/v1/scanner/rewards').set(bearer(gate.token)).send({ client_event_id: uuid(), qr: await d1.qr(), outcome: 'POINTS_AND_CASH', vehicle_class_id: w.vehicle, nationality_id: (await db.query(`SELECT nationality_id FROM vehicle_nationality_rates LIMIT 1`)).rows[0].nationality_id }).expect(201);

    const names = new Map([[d1.id, 'd1'], [d2.id, 'd2'], [pending.id, 'pending'], [suspended.id, 'suspended'], [guard.id, 'guard'], [workerId, 'worker']]);
    const all = [...names.keys()];
    const who = async (body: object) => {
      const r = await api().post('/v1/admin/bonuses/preview').set(w.B).send({ title: 'هدية', amount: 1, ...body });
      if (r.status !== 200) return r.body.code as string;
      const ids = (await db.query(`SELECT id, name FROM users WHERE name = ANY($1::text[])`, [r.body.names])).rows.map((x) => names.get(x.id)).filter(Boolean);
      return ids.sort().join(',');
    };
    const table: Record<string, Record<string, string>> = {};
    for (const asset of ['POINTS', 'EGP', 'FOOD'] as const) {
      const extra = asset === 'FOOD' ? { food_kind_id: tea } : {};
      table[asset] = {
        drivers: await who({ asset, target: 'drivers', ...extra }),
        types_companions: await who({ asset, target: 'types', member_types: ['security'], ...extra }),
        types_workers: await who({ asset, target: 'types', member_types: ['worker'], ...extra }),
        list_everyone: await who({ asset, target: 'list', driver_ids: all, ...extra }),
        top_1: await who({ asset, target: 'top', top_n: 1, ...extra }),
      };
    }
    expect(table).toEqual({
      POINTS: { drivers: 'd1,d2', types_companions: 'guard', types_workers: 'VALIDATION_FAILED', list_everyone: 'VALIDATION_FAILED', top_1: 'd1' },
      // a list with someone who cannot hold it (a worker: no points or cash; a companion: no cash) is refused, as when saving
      EGP: { drivers: 'd1,d2', types_companions: 'VALIDATION_FAILED', types_workers: 'VALIDATION_FAILED', list_everyone: 'VALIDATION_FAILED', top_1: 'd1' },
      FOOD: { drivers: 'd1,d2', types_companions: 'guard', types_workers: 'worker', list_everyone: 'd1,d2,guard,worker', top_1: 'd1' },
    });
    void f;
  });
});

describe('phase 3c: shifts, materials and recipes', () => {
  let w: W; let sugar: string; let cups: string; let tea: string;
  beforeEach(async () => {
    w = await world();
    sugar = await w.material('سكر');
    cups = await w.material('أكواب', 'count');
    tea = await w.item('شاي');
    await w.recipe(tea, [{ material_id: sugar, qty: 10 }, { material_id: cups, qty: 1 }]);
  });

  it('T3-24: changing a recipe in the middle of a shift changes what is expected from then on, not for what was already sold', async () => {
    const bar = await w.counter('مشروبات');
    const d = await w.driver();
    await w.report(bar, { kind: 'shift_in', lines: w.lines({ [sugar]: 1, [cups]: 100 }) });
    await w.sell(bar, d, tea, 10); // 10 × 10 g = 100 g
    await w.recipe(tea, [{ material_id: sugar, qty: 20 }, { material_id: cups, qty: 1 }]);
    await w.sell(bar, d, tea, 5); // 5 × 20 g = 100 g
    const a = await w.analysis('station=drinks');
    expect(w.mat(a, sugar).expected_use).toBe(0.2);
    expect(w.mat(a, cups).expected_use).toBe(15);
    // and a recipe removed later still leaves the old sales with what they took
    await w.recipe(tea, []);
    expect(w.mat(await w.analysis('station=drinks'), sugar).expected_use).toBe(0.2);
  });

  it('T3-26: grams and pieces, whatever the numbers: nothing is lost to rounding, and every figure has at most 3 decimals', async () => {
    const bar = await w.counter('مشروبات');
    const d = await w.driver(1_000_000);
    const first = await w.report(bar, { kind: 'shift_in', lines: w.lines({ [sugar]: 0, [cups]: 0 }) });
    void first;
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 1, max: 999 }), fc.integer({ min: 1, max: 9 }), fc.integer({ min: 0, max: 50_000 }),
      async (grams, qty, startGrams) => {
        await w.recipe(tea, [{ material_id: sugar, qty: grams }, { material_id: cups, qty: 1 }]);
        const before = w.mat(await w.analysis('station=drinks'), sugar).expected_use as number;
        await w.sell(bar, d, tea, qty);
        const a = await w.analysis('station=drinks');
        const m = w.mat(a, sugar);
        // what this sale adds is exactly qty × grams, in kilograms
        expect(Math.round((m.expected_use - before) * 1000)).toBe(qty * grams);
        for (const v of [m.expected_use, m.should_be_left]) if (v !== null) expect(Math.round(v * 1000) / 1000).toBe(v);
        void startGrams;
      }), { numRuns: 15 });
  }, 120_000);

  it('T3-21: only a receipt of another cashier\'s handover, as it was left, is approved by itself; the first receipt and taking back one\'s own shift wait for the administration', async () => {
    const a = await w.counter('مشروبات أ');
    const b = await w.counter('مشروبات ب');
    const first = await w.report(a, { kind: 'shift_in', lines: w.lines({ [sugar]: 2, [cups]: 50 }) });
    expect(first.status).toBe('pending'); // nothing was handed over before (a fresh start): the administration checks it
    await w.report(a, { kind: 'stock_count', lines: w.lines({ [sugar]: 2, [cups]: 50 }) });
    const own = await w.report(a, { kind: 'shift_in', lines: w.lines({ [sugar]: 2, [cups]: 50 }) });
    expect(own.status).toBe('pending'); // one's own handover is not "received": nobody else vouched for it
    await w.report(a, { kind: 'stock_count', lines: w.lines({ [sugar]: 2, [cups]: 50 }) });
    const other = await w.report(b, { kind: 'shift_in', lines: w.lines({ [sugar]: 2, [cups]: 50 }) });
    expect(other.status).toBe('approved');
  });

  it('T3-27: a sale after handing over, before the next cashier takes the shift, shows as a difference at the next receipt', async () => {
    const a = await w.counter('مشروبات أ');
    const b = await w.counter('مشروبات ب');
    const d = await w.driver();
    await w.report(a, { kind: 'shift_in', lines: w.lines({ [sugar]: 1, [cups]: 100 }) });
    await w.sell(a, d, tea, 5);
    await w.report(a, { kind: 'stock_count', lines: w.lines({ [sugar]: 0.95, [cups]: 95 }) });
    const shiftA = await w.analysis('station=drinks');
    expect(w.mat(shiftA, sugar).diff).toBe(0);
    await w.sell(a, d, tea, 3); // after handing over
    const bIn = await w.report(b, { kind: 'shift_in', lines: w.lines({ [sugar]: 0.92, [cups]: 92 }) });
    expect(bIn.status).toBe('pending');
    expect(bIn.mismatch).toBe(true);
    // A's shift is unchanged (it ended at the hand-over): the 3 are not in it
    const shifts = (await api().get('/v1/admin/shift-analysis/shifts?station=drinks').set(w.B)).body as any[];
    const aShift = shifts.find((s) => s.scanner_id === a.id)!;
    const againA = await w.analysis(`station=drinks&shift_id=${aShift.id}`);
    expect(againA.totals.units).toBe(5);
  });

  it('gate cash over a period of days is kept to the chosen branch', async () => {
    const f = await factory();
    const tor = await f.branch('طور');
    const mainGate = await w.counter('بوابة الرئيسي', 'gate');
    const torGate = await w.counter('بوابة الطور', 'gate', tor.id);
    await w.approve((await w.report(mainGate, { kind: 'cash_in', amount_minor: 1_000_00 })).id);
    await new Promise((r) => setTimeout(r, 50));
    await w.approve((await w.report(torGate, { kind: 'cash_in', amount_minor: 7_000_00 })).id);
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());
    const main = (await db.query(`SELECT id FROM branches WHERE id = main_branch()`)).rows[0].id;
    const at = async (branch: string) => (await w.analysis(`station=gate&mode=period&from=${day}&to=${day}&branch_id=${branch}`)).cash;
    expect((await at(main)).received_minor).toBe(1_000_00);
    expect((await at(tor.id)).received_minor).toBe(7_000_00);
    expect((await at(tor.id)).movements.map((m: any) => m.scanner_name)).toEqual(['بوابة الطور']);
  });

  it('T3-28: a cashier cannot hand back more cash than they hold, also with two hand-backs at once', async () => {
    const gate = await w.counter('بوابة', 'gate');
    await w.approve((await w.report(gate, { kind: 'cash_in', amount_minor: 500_00 })).id);
    const out = (amount: number) => api().post('/v1/scanner/reports').set(bearer(gate.token)).send({ client_key: uuid(), kind: 'cash_out', amount_minor: amount });
    expect((await out(500_01)).body).toMatchObject({ code: 'VALIDATION_FAILED', available_minor: 500_00 });
    const both = await Promise.all([out(300_00), out(300_00)]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 400]);
  });
});

void (null as unknown as Admin);
