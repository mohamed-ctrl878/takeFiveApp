import { beforeEach, describe, expect, it } from 'vitest';
import { factory, type Factory } from './factories.js';
import { resetDb } from './helpers.js';

/** The shared builders work end to end (T0-02): a whole small rest in a few lines. */
describe('test factories', () => {
  let f: Factory;
  beforeEach(async () => { await resetDb({ cooldownMinutes: 0 }); f = await factory(); });

  it('builds a branch, a vehicle with a meal, every station, a driver, and runs a day', async () => {
    const tor = await f.branch('فرع الطور', { gateMode: 'manual' });
    const v = await f.vehicle(30, 100_00);
    const hot = await f.foodKind('مشروب ساخن', 'drinks');
    await f.meal(v.id, [{ food_kind_id: hot.id, qty: 1 }]);
    const sugar = await f.material('سكر');
    await f.recipe(hot.itemId, [{ material_id: sugar, qty: 10 }]);
    const gate = await f.cashier('gate');
    const gateTor = await f.cashier('gate', tor.id);
    const bar = await f.cashier('drinks');
    const d = await f.driver({ points: 5 });

    expect((await f.reward(gate, d, { outcome: 'POINTS_AND_CASH', vehicle_class_id: v.id, nationality_id: v.nationalityId })).status).toBe(201);
    expect((await f.reward(gateTor, d, { outcome: 'POINTS_AND_CASH', vehicle_class_id: v.id, manual: { points: 3 } })).status).toBe(201);
    expect(await f.wallet(d)).toMatchObject({ points: 38, cash_minor: 100_00 });
    expect((await f.redeem(bar, d, [{ item_id: hot.itemId, qty: 1 }])).status).toBe(201);
    const r = await f.must(await f.report(bar, { kind: 'stock_in', lines: [{ material_id: sugar, qty: 1 }] }));
    await f.approveReport(r.id);
    await f.gift({ asset: 'POINTS', amount: 2, driver_ids: [d.id] });
    expect((await f.wallet(d)).points).toBe(40);
    expect(await f.reconcile()).toEqual({ ok: true, violations: [] });
  });

  it('a failed step says which request and why', async () => {
    await expect(f.must(await f.report(await f.cashier('gate'), { kind: 'cash_in' }))).rejects.toThrow(/POST \/v1\/scanner\/reports → 400/);
  });
});
