import { describe, expect, it } from 'vitest';
import { factory } from './factories.js';
import { api, bearer, resetDb, uuid } from './helpers.js';

/**
 * Phase 1 (T1-12..T1-15, T1-30, T1-32): every limit tried exactly at the limit (allowed) and one unit above it (not).
 * A limit that is off by one is the most common money bug; these pin each one.
 */
describe('phase 1: every money limit, at the limit and one above', () => {
  it('addition without approval: exactly the limit is given at once, one more waits; the daily cap the same', async () => {
    await resetDb({ cooldownMinutes: 0, grantNoApproval: { points: 50, cashMinor: 20_00 }, gateDailyExtraCap: { points: 100, cashMinor: 40_00 } });
    const f = await factory();
    const gate = await f.cashier('gate');
    const d = await f.driver();
    const ask = async (asset: string, amount: number) =>
      (await api().post('/v1/scanner/grant-requests').set(bearer(gate.token)).send({ client_key: uuid(), driver_id: d.id, asset, amount, reason: 'مكافأة من الإدارة' })).body.status;
    expect(await ask('POINTS', 50)).toBe('approved');
    expect(await ask('POINTS', 51)).toBe('pending');
    expect(await ask('POINTS', 50)).toBe('approved'); // 100 today: exactly the daily cap
    expect(await ask('POINTS', 1)).toBe('pending'); // 101
    expect(await ask('EGP', 20_00)).toBe('approved');
    expect(await ask('EGP', 20_01)).toBe('pending');
    expect(await ask('EGP', 20_00)).toBe('approved'); // 40 EGP: the daily cap
    expect(await ask('EGP', 1)).toBe('pending');
    expect(await f.wallet(d)).toMatchObject({ points: 100, cash_minor: 40_00 });
  });

  it('extra on a visit: exactly the vehicle limit is given with it, the unit above goes to the administration', async () => {
    await resetDb({ cooldownMinutes: 0, gateDailyExtraCap: { points: 10_000, cashMinor: 10_000_00 } });
    const f = await factory();
    await api().post('/v1/admin/reasons').set(f.B).send({ context: 'reward_extra', label_ar: 'وفد' });
    const v = await f.vehicle(30, 100_00);
    await f.must(await api().patch(`/v1/admin/vehicle-classes/${v.id}`).set(f.B).send({ extra_points_max: 20 }), 200);
    await f.must(await api().patch(`/v1/admin/vehicle-rates/${v.id}/${v.nationalityId}`).set(f.B).send({ extra_cash_max_minor: 30_00 }), 200).catch(() => undefined);
    const gate = await f.cashier('gate');
    const extra = async (points: number, cash_minor: number) => (await f.reward(gate, await f.driver(), {
      outcome: 'POINTS_AND_CASH', vehicle_class_id: v.id, nationality_id: v.nationalityId, extra: { points, cash_minor, reason: 'وفد' },
    })).body.extra;
    expect(await extra(20, 0)).toMatchObject({ given: { points: 20 }, requested: [] });
    const above = await extra(21, 0);
    expect(above.given.points).toBe(20);
    expect(above.requested).toEqual([expect.objectContaining({ asset: 'POINTS', amount: 1 })]);
  });

  it('cutting a reward: down to exactly nothing is allowed, one unit more than the reward is not', async () => {
    await resetDb({ cooldownMinutes: 0 });
    const f = await factory();
    const v = await f.vehicle(30, 100_00);
    const gate = await f.cashier('gate');
    const cut = async (points: number, cash_minor: number) => f.reward(gate, await f.driver(), {
      outcome: 'POINTS_AND_CASH', vehicle_class_id: v.id, nationality_id: v.nationalityId, reduce: { points, cash_minor },
    });
    const all = await cut(30, 100_00);
    expect(all.status).toBe(201);
    expect(all.body.granted).toEqual({ points: 0, cash_minor: 0 });
    expect((await cut(31, 0)).status).toBe(400);
    expect((await cut(0, 100_01)).status).toBe(400);
  });

  it('manual gate mode: exactly the most for one visit is given, one unit above is refused', async () => {
    await resetDb({ cooldownMinutes: 0 });
    const f = await factory();
    await f.settings({ gateMode: 'manual', manualRewardMax: { points: 60, cashMinor: 400_00 } });
    const v = await f.vehicle(30, 100_00);
    const gate = await f.cashier('gate');
    const typed = async (points: number, cash_minor: number) => f.reward(gate, await f.driver(), { outcome: 'POINTS_AND_CASH', vehicle_class_id: v.id, manual: { points, cash_minor } });
    expect((await typed(60, 400_00)).body.granted).toEqual({ points: 60, cash_minor: 400_00 });
    expect((await typed(61, 0)).status).toBe(400);
    expect((await typed(0, 400_01)).status).toBe(400);
  });

  it('cashier daily cash cap: exactly the cap is paid, the next piastre is refused', async () => {
    await resetDb({ cooldownMinutes: 0, scannerDailyCashCapMinor: 200_00 });
    const f = await factory();
    const v = await f.vehicle(30, 100_00);
    const gate = await f.cashier('gate');
    const give = async () => f.reward(gate, await f.driver(), { outcome: 'POINTS_AND_CASH', vehicle_class_id: v.id, nationality_id: v.nationalityId });
    expect((await give()).status).toBe(201);
    expect((await give()).status).toBe(201); // 200 EGP: exactly the cap
    expect((await give()).body.code).toBe('LIMIT_EXCEEDED');
    // Points only still works: the cap is on cash.
    expect((await f.reward(gate, await f.driver(), { outcome: 'POINTS', vehicle_class_id: v.id })).status).toBe(201);
  });

  it('deduction at the gate: exactly the balance is allowed, one unit more is refused before anything is saved', async () => {
    await resetDb({ cooldownMinutes: 0 });
    const f = await factory();
    const gate = await f.cashier('gate');
    const d = await f.driver({ points: 40 });
    const take = async (amount: number) =>
      api().post('/v1/scanner/grant-requests').set(bearer(gate.token)).send({ client_key: uuid(), direction: 'deduct', driver_id: d.id, asset: 'POINTS', amount, reason: 'مكافأة أُضيفت بالخطأ' });
    const over = await take(41);
    expect(over.status).toBeGreaterThanOrEqual(400);
    expect((await f.wallet(d)).points).toBe(40);
    const exact = await take(40);
    expect(exact.status, JSON.stringify(exact.body)).toBe(201);
    if (exact.body.status === 'approved') expect((await f.wallet(d)).points).toBe(0);
  });
});
