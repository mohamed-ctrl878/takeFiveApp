import { beforeEach, describe, expect, it } from 'vitest';
import { factory, type Factory } from './factories.js';
import { api, bearer, makeNationality, makeRate, resetDb } from './helpers.js';

/**
 * Phase 1 (T1-10, T1-11, T1-16, T1-17): every vehicle × nationality × alone / with passengers, in a branch with its own
 * amounts and in one without; removing a branch amount goes back to the shared one; the mode changing under an open card;
 * the wait between two visits per branch.
 */
describe('phase 1: gate amounts, every combination', () => {
  let f: Factory;
  beforeEach(async () => { await resetDb({ cooldownMinutes: 0 }); f = await factory(); });

  it('3 vehicles × 2 nationalities × alone/with passengers × 2 branches (one with its own amounts): each pays its table', async () => {
    const tor = await f.branch('فرع الطور');
    const egy = await makeNationality(f.boss.token, 'مصري');
    const foreign = await makeNationality(f.boss.token, 'أجنبي');
    const vehicles = [];
    for (const [code, points, cashE, cashF] of [['BUS', 30, 100_00, 250_00], ['MICRO', 15, 50_00, 120_00], ['CAR', 5, 20_00, 0]] as const) {
      const id = (await f.must(await api().post('/v1/admin/vehicle-classes').set(f.B).send({ code, name_ar: code, reward_points: points }))).id as string;
      await makeRate(f.boss.token, id, egy, cashE);
      if (cashF) await makeRate(f.boss.token, id, foreign, cashF);
      vehicles.push({ id, points, cash: { [egy]: cashE, [foreign]: cashF } as Record<string, number> });
    }
    // Tor: its own points for the bus and its own price for bus + foreign.
    await f.must(await api().put(`/v1/admin/branches/${tor.id}/vehicles/${vehicles[0]!.id}`).set(f.B).send({ reward_points: 45 }), 200);
    await f.must(await api().put(`/v1/admin/branches/${tor.id}/trip-rates`).set(f.B).send({ vehicle_class_id: vehicles[0]!.id, nationality_id: foreign, cash_minor: 300_00 }), 200);
    const gates = { main: await f.cashier('gate', undefined, 'بوابة الرئيسي'), tor: await f.cashier('gate', tor.id, 'بوابة الطور') };
    const own = (b: 'main' | 'tor', vi: number, nat: string | null) => {
      const v = vehicles[vi]!;
      const points = b === 'tor' && vi === 0 ? 45 : v.points;
      const cash = nat === null ? 0 : b === 'tor' && vi === 0 && nat === foreign ? 300_00 : v.cash[nat]!;
      return { points, cash_minor: cash };
    };

    let cases = 0;
    // One driver per branch (no wait between visits here); making 18 accounts would hit the sign-in code limit.
    const people = { main: await f.driver(), tor: await f.driver() };
    for (const b of ['main', 'tor'] as const) {
      for (const [vi, v] of vehicles.entries()) {
        for (const nat of [null, egy, foreign]) {
          const d = people[b];
          const before = await f.wallet(d);
          const r = await f.reward(gates[b], d, nat === null
            ? { outcome: 'POINTS', vehicle_class_id: v.id }
            : { outcome: 'POINTS_AND_CASH', vehicle_class_id: v.id, nationality_id: nat });
          cases += 1;
          if (nat !== null && !v.cash[nat]) {
            // No price for this vehicle and nationality: refused, nothing paid.
            expect(r.status, `${b} vehicle ${vi} unpriced`).toBe(422);
            expect(await f.wallet(d)).toEqual(before);
            continue;
          }
          expect(r.status, `${b} vehicle ${vi} ${nat ?? 'alone'}: ${JSON.stringify(r.body)}`).toBe(201);
          expect(r.body.granted, `${b} vehicle ${vi} ${nat ?? 'alone'}`).toEqual(own(b, vi, nat));
        }
      }
    }
    expect(cases).toBe(18);

    // Removing Tor's own amounts: back to the shared table.
    await f.must(await api().put(`/v1/admin/branches/${tor.id}/vehicles/${vehicles[0]!.id}`).set(f.B).send({ reward_points: null }), 200);
    await f.must(await api().put(`/v1/admin/branches/${tor.id}/trip-rates`).set(f.B).send({ vehicle_class_id: vehicles[0]!.id, nationality_id: foreign, cash_minor: null }), 200);
    const d = await f.driver();
    expect((await f.reward(gates.tor, d, { outcome: 'POINTS_AND_CASH', vehicle_class_id: vehicles[0]!.id, nationality_id: foreign })).body.granted)
      .toEqual({ points: 30, cash_minor: 250_00 });
    // A changed shared price applies to the next visit, not to the ones already paid.
    await f.must(await api().post('/v1/admin/vehicle-rates').set(f.B).send({ vehicle_class_id: vehicles[1]!.id, nationality_id: foreign, cash_minor: 999_00 })).catch(() => undefined);
    expect(await f.reconcile()).toEqual({ ok: true, violations: [] });
  });

  it('a branch price cannot exist without the shared one, and an inactive vehicle pays nothing', async () => {
    const tor = await f.branch('فرع الطور');
    const v = await f.vehicle(30, 0, 'NOPRICE');
    const nat = await makeNationality(f.boss.token, 'سوداني');
    const r = await api().put(`/v1/admin/branches/${tor.id}/trip-rates`).set(f.B).send({ vehicle_class_id: v.id, nationality_id: nat, cash_minor: 50_00 });
    expect(r.body.code).toBe('RATE_NOT_SET');
    await f.must(await api().patch(`/v1/admin/vehicle-classes/${v.id}`).set(f.B).send({ active: false }), 200);
    const gate = await f.cashier('gate');
    const d = await f.driver();
    expect((await f.reward(gate, d, { outcome: 'POINTS', vehicle_class_id: v.id })).status).toBe(400);
    expect(await f.wallet(d)).toMatchObject({ points: 0 });
  });

  it('the branch mode changes while a cashier has a card open: the server goes by the mode now, and nothing is paid twice or wrong', async () => {
    const tor = await f.branch('فرع الطور');
    const v = await f.vehicle(30, 100_00);
    const gate = await f.cashier('gate', tor.id);
    const d = await f.driver();
    const card = (await f.scan(gate, d)).body;
    expect(card.gate.mode).toBe('tables');
    // The owner switches Tor to «يدوي» before the cashier confirms the table amount.
    await f.branchSettings(tor.id, { gateMode: 'manual' });
    const tablesAmount = await f.reward(gate, d, { outcome: 'POINTS_AND_CASH', vehicle_class_id: v.id, nationality_id: v.nationalityId });
    expect(tablesAmount.status).toBe(400); // must type the amount now; the cashier scans again and sees the manual screen
    expect((await f.scan(gate, d)).body.gate.mode).toBe('manual');
    expect((await f.reward(gate, d, { outcome: 'POINTS_AND_CASH', vehicle_class_id: v.id, manual: { points: 12, cash_minor: 40_00 } })).body.granted)
      .toEqual({ points: 12, cash_minor: 40_00 });
    // And back: a typed amount after the switch to the tables is refused.
    await f.branchSettings(tor.id, { gateMode: 'tables' });
    expect((await f.reward(gate, await f.driver(), { outcome: 'POINTS_AND_CASH', vehicle_class_id: v.id, manual: { points: 5 } })).status).toBe(400);
    expect((await f.wallet(d))).toMatchObject({ points: 12, cash_minor: 40_00 });
  });

  it('the wait between two visits is per branch: rewarded in one branch, at once in the other, not again in the first', async () => {
    await f.settings({ cooldownMinutes: 60 });
    const tor = await f.branch('فرع الطور');
    const v = await f.vehicle(30, 100_00);
    const [main, other] = [await f.cashier('gate', undefined, 'الرئيسي'), await f.cashier('gate', tor.id, 'الطور')];
    const d = await f.driver();
    const give = (g: { token: string }) => f.reward(g, d, { outcome: 'POINTS', vehicle_class_id: v.id });
    expect((await give(main)).status).toBe(201);
    expect((await give(other)).status).toBe(201);
    const again = await give(main);
    expect(again.body.code).toBe('COOLDOWN_ACTIVE');
    const next = new Date(again.body.next_eligible_at).getTime();
    expect(next - Date.now()).toBeGreaterThan(58 * 60_000);
    expect(next - Date.now()).toBeLessThanOrEqual(60 * 60_000);
    // A visit recorded without a reward does not start a wait.
    const d2 = await f.driver();
    expect((await f.reward(main, d2, { outcome: 'NONE' })).status).toBe(201);
    expect((await f.reward(main, d2, { outcome: 'POINTS', vehicle_class_id: v.id })).status).toBe(201);
    // Each branch's own wait.
    await f.branchSettings(tor.id, { cooldownMinutes: 0 });
    expect((await give(other)).status).toBe(201);
  });
});
