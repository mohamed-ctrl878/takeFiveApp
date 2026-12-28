import { beforeEach, describe, expect, it } from 'vitest';
import { api, bearer, makeAdmin, makeDriver, makeItem, makeScanner, makeVehicleClass, resetDb, trip, uuid } from './helpers.js';

/**
 * Balances per branch: what a branch gives is used in that branch only; a bonus from the administration belongs to
 * the person and is used in the branches it names (none = every branch). Two branches, a gate and a kitchen in each.
 */
async function world(settings: Record<string, unknown> = {}) {
  await resetDb({ cooldownMinutes: 0, minWithdrawalMinor: 0, ...settings });
  const boss = await makeAdmin();
  const vehicle = await makeVehicleClass(boss.token, 30, 100_00, 'BUS');
  const main = (await api().get('/v1/admin/branches').set(bearer(boss.token))).body[0];
  const tor = (await api().post('/v1/admin/branches').set(bearer(boss.token)).send({ name_ar: 'فرع الطور' })).body;
  const hot = (await api().post('/v1/admin/food/kinds').set(bearer(boss.token)).send({ code: 'HOT', name_ar: 'مشروب ساخن', extra_max: 0, sort: 1 }).expect(201)).body.id;
  const tea = await makeItem(boss.token, 10, null, 'شاي');
  await api().patch(`/v1/admin/catalog-items/${tea}`).set(bearer(boss.token)).send({ food_kind_id: hot }).expect(200);
  await api().put(`/v1/admin/vehicle-classes/${vehicle}/food`).set(bearer(boss.token)).send({ items: [{ food_kind_id: hot, qty: 1 }] }).expect(200);
  const kitchen = async (name: string, branch?: string) => {
    const s = await makeScanner(boss.token, name, branch);
    await api().patch(`/v1/admin/staff/${s.id}`).set(bearer(boss.token)).send({ station: 'food' }).expect(200);
    return s;
  };
  const gateA = await makeScanner(boss.token, 'بوابة الرئيسي');
  const gateT = await makeScanner(boss.token, 'بوابة الطور', tor.id);
  const cookA = await kitchen('مطبخ الرئيسي');
  const cookT = await kitchen('مطبخ الطور', tor.id);
  const d = await makeDriver(boss.token);
  const arrive = async (gate: { token: string }) =>
    api().post('/v1/scanner/rewards').set(bearer(gate.token)).send({ client_event_id: uuid(), qr: await d.qr(), outcome: 'POINTS_AND_CASH', ...trip() });
  const card = async (gate: { token: string }) => (await api().post('/v1/scanner/scan').set(bearer(gate.token)).send({ qr: await d.qr() })).body;
  const wallet = async () => (await api().get('/v1/driver/wallet').set(bearer(d.token))).body;
  const at = async (name: string) => (await wallet()).branches.find((b: any) => b.name === name);
  return { boss, main, tor, hot, tea, gateA, gateT, cookA, cookT, d, arrive, card, wallet, at };
}
type W = Awaited<ReturnType<typeof world>>;
const reconcile = async (w: W) => expect((await api().post('/v1/admin/reconcile').set(bearer(w.boss.token))).body).toEqual({ ok: true, violations: [] });

describe('balances per branch', () => {
  let w: W;
  beforeEach(async () => { w = await world(); });

  it('what a branch gives is used there only: the other branch\'s cashier sees nothing and cannot pay it out', async () => {
    expect((await w.arrive(w.gateA)).status).toBe(201);
    expect(await w.wallet()).toMatchObject({ points: 30, cash_minor: 100_00 });
    expect(await w.at('الفرع الرئيسي')).toMatchObject({ points: 30, cash_minor: 100_00 });
    expect(await w.at('فرع الطور')).toMatchObject({ points: 0, cash_minor: 0 });
    expect((await w.card(w.gateA)).balance).toEqual({ points: 30, cash_minor: 100_00 });
    expect((await w.card(w.gateT)).balance).toEqual({ points: 0, cash_minor: 0 });

    const out = async (gate: { token: string }, amount_minor: number) =>
      api().post('/v1/scanner/cash-outs').set(bearer(gate.token)).send({ client_event_id: uuid(), qr: await w.d.qr(), amount_minor, method: 'cash' });
    expect((await out(w.gateT, 10_00)).body.code).toBe('INSUFFICIENT_FUNDS');
    expect((await out(w.gateA, 40_00)).status).toBe(201);
    expect(await w.at('الفرع الرئيسي')).toMatchObject({ cash_minor: 60_00 });
    await reconcile(w);
  });

  it('the wait between visits is per branch', async () => {
    w = await world({ cooldownMinutes: 60 });
    expect((await w.arrive(w.gateA)).status).toBe(201);
    expect((await w.arrive(w.gateA)).body.code).toBe('COOLDOWN_ACTIVE');
    expect((await w.card(w.gateA)).cooldown.active).toBe(true);
    expect((await w.card(w.gateT)).cooldown.active).toBe(false);
    expect((await w.arrive(w.gateT)).status).toBe(201);
    expect(await w.wallet()).toMatchObject({ points: 60, cash_minor: 200_00 });
  });

  it('a cashier\'s addition belongs to the cashier\'s branch; a deduction takes from that branch only', async () => {
    const ask = (gate: { token: string }, direction: 'add' | 'deduct', amount: number) => api().post('/v1/scanner/grant-requests').set(bearer(gate.token))
      .send({ client_key: uuid(), direction, driver_id: w.d.id, asset: 'POINTS', amount, reason: direction === 'add' ? 'مكافأة' : 'مكافأة أُضيفت بالخطأ' });
    const g = (await ask(w.gateT, 'add', 20)).body;
    await api().post(`/v1/admin/grant-requests/${g.id}/approve`).set(bearer(w.boss.token)).send({}).expect(200);
    expect(await w.at('فرع الطور')).toMatchObject({ points: 20 });
    expect(await w.at('الفرع الرئيسي')).toMatchObject({ points: 0 });
    expect((await ask(w.gateA, 'deduct', 5)).body.code).toBe('INSUFFICIENT_FUNDS');
    expect((await ask(w.gateT, 'deduct', 5)).body.status).toBe('approved');
    expect(await w.at('فرع الطور')).toMatchObject({ points: 15 });
    await reconcile(w);
  });

  it('a bonus belongs to the person: everywhere by default, or only in the branches it names; spending takes the branch\'s own first', async () => {
    await w.arrive(w.gateA); // 30 points in the main branch
    const bonus = (body: object) => api().post('/v1/admin/bonuses').set(bearer(w.boss.token)).send({ asset: 'POINTS', target: 'list', driver_ids: [w.d.id], ...body }).expect(201);
    const all = (await bonus({ title: 'للكل', amount: 10 })).body;
    expect(all.branch_ids).toEqual([]);
    const torOnly = (await bonus({ title: 'للطور', amount: 7, branch_ids: [w.tor.id] })).body;
    expect(torOnly.branch_names).toEqual(['فرع الطور']);
    expect(await w.wallet()).toMatchObject({ points: 47 });
    expect(await w.at('الفرع الرئيسي')).toMatchObject({ points: 40 });
    expect(await w.at('فرع الطور')).toMatchObject({ points: 17 });
    const [n] = (await api().get('/v1/driver/notifications').set(bearer(w.d.token))).body;
    expect(n.body).toContain('تُصرف في: فرع الطور');

    // 35 taken off in the main branch: its own 30 first, then 5 of the every-branch bonus.
    const r = await api().post('/v1/scanner/grant-requests').set(bearer(w.gateA.token))
      .send({ client_key: uuid(), direction: 'deduct', driver_id: w.d.id, asset: 'POINTS', amount: 35, reason: 'مكافأة أُضيفت بالخطأ' });
    expect(r.body.status).toBe('approved');
    expect(await w.at('الفرع الرئيسي')).toMatchObject({ points: 5 });
    expect(await w.at('فرع الطور')).toMatchObject({ points: 12 });
    // The history shows one line for it, with the branches it touched.
    const tx = (await api().get('/v1/driver/transactions').set(bearer(w.d.token))).body.items[0];
    expect(Number(tx.amount)).toBe(-35);
    expect(tx).toMatchObject({ every_branch: true, branch_names: ['الفرع الرئيسي'] });
    // The administration sees each pocket.
    const det = (await api().get(`/v1/admin/drivers/${w.d.id}`).set(bearer(w.boss.token))).body;
    expect(det.pockets.map((p: any) => [p.asset, p.amount, p.branch_names])).toEqual(expect.arrayContaining([['POINTS', 7, ['فرع الطور']], ['POINTS', 5, []]]));
    // An unknown branch is refused.
    expect((await api().post('/v1/admin/bonuses').set(bearer(w.boss.token)).send({ title: 'خطأ', asset: 'POINTS', amount: 1, target: 'drivers', branch_ids: [uuid()] })).status).toBe(400);
    await reconcile(w);
  });

  it('an addition by the administration can be limited to branches; a correction can take from one branch', async () => {
    await api().post(`/v1/admin/drivers/${w.d.id}/grants`).set(bearer(w.boss.token)).set('Idempotency-Key', uuid())
      .send({ asset: 'EGP', amount: 50_00, branch_ids: [w.tor.id] }).expect(201);
    expect(await w.at('فرع الطور')).toMatchObject({ cash_minor: 50_00 });
    expect(await w.at('الفرع الرئيسي')).toMatchObject({ cash_minor: 0 });
    const adj = (body: object) => api().post('/v1/admin/adjustments').set(bearer(w.boss.token)).set('Idempotency-Key', uuid())
      .send({ driver_id: w.d.id, asset: 'EGP', reason: 'تصحيح من المالك', ...body });
    expect((await adj({ amount: -10_00, branch_id: w.main.id })).body.code).toBe('INSUFFICIENT_FUNDS');
    expect((await adj({ amount: -10_00, branch_id: w.tor.id })).status).toBe(201);
    expect((await adj({ amount: -5_00 })).status).toBe(201); // from any branch
    expect(await w.wallet()).toMatchObject({ cash_minor: 35_00 });
    await reconcile(w);
  });

  it('the visit meal is received in the branch of the visit only; a food bonus where it names', async () => {
    await w.arrive(w.gateA);
    const scan = async (cook: { token: string }) =>
      (await api().post('/v1/scanner/kitchen/scan').set(bearer(cook.token)).send({ qr: await w.d.qr() }).expect(200)).body.wallet.kinds.find((k: any) => k.id === w.hot).available;
    expect(await scan(w.cookA)).toBe(1);
    expect(await scan(w.cookT)).toBe(0);
    const give = async (cook: { token: string }) => {
      const qr = await w.d.qr();
      await api().post('/v1/scanner/kitchen/scan').set(bearer(cook.token)).send({ qr }).expect(200);
      return api().post('/v1/scanner/kitchen/redeem').set(bearer(cook.token)).send({ client_event_id: uuid(), qr, lines: [{ item_id: w.tea, qty: 1 }] });
    };
    expect((await give(w.cookT)).body.code).toBe('FOOD_INSUFFICIENT');

    await api().post('/v1/admin/bonuses').set(bearer(w.boss.token))
      .send({ title: 'شاي الطور', asset: 'FOOD', amount: 2, food_kind_id: w.hot, food_valid_hours: 24, target: 'list', driver_ids: [w.d.id], branch_ids: [w.tor.id] }).expect(201);
    expect(await scan(w.cookT)).toBe(2);
    expect(await scan(w.cookA)).toBe(1);
    expect((await give(w.cookT)).status).toBe(201);
    expect(await scan(w.cookT)).toBe(1);
    // The driver app tells which branch has what.
    const food = (await api().get('/v1/driver/food').set(bearer(w.d.token))).body;
    expect(food.by_branch.map((b: any) => [b.name, b.kinds[0].available])).toEqual([['الفرع الرئيسي', 1], ['فرع الطور', 1]]);
    await reconcile(w);
  });
});
