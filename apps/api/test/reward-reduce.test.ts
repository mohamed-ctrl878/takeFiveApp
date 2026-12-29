import { beforeEach, describe, expect, it } from 'vitest';
import { api, bearer, makeAdmin, makeDriver, makeScanner, makeVehicleClass, owner, resetDb, trip, uuid } from './helpers.js';

/** The gate cashier lowers this visit's reward (not the driver's balance), without the administration. */
describe('lowering a visit\'s reward', () => {
  let w: Awaited<ReturnType<typeof world>>;
  async function world() {
    await resetDb({ cooldownMinutes: 0 });
    const boss = await makeAdmin();
    await makeVehicleClass(boss.token, 30, 250_00, 'BUS'); // 30 points + 250 EGP with an Italian group
    const gate = await makeScanner(boss.token, 'البوابة');
    const d = await makeDriver(boss.token);
    await api().post(`/v1/admin/drivers/${d.id}/grants`).set(bearer(boss.token)).set('Idempotency-Key', uuid()).send({ asset: 'EGP', amount: 500_00 }).expect(201);
    const reward = async (body: object, outcome = 'POINTS_AND_CASH') =>
      api().post('/v1/scanner/rewards').set(bearer(gate.token)).send({ client_event_id: uuid(), qr: await d.qr(), outcome, ...trip(), ...body });
    const wallet = async () => (await api().get('/v1/driver/wallet').set(bearer(d.token))).body;
    return { boss, gate, d, reward, wallet };
  }
  beforeEach(async () => { w = await world(); });

  it('250 EGP becomes 200: the driver gets 200, the balance he had is untouched, the visit keeps the cut', async () => {
    const before = await w.wallet();
    const r = await w.reward({ reduce: { cash_minor: 50_00 } });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.granted).toEqual({ points: 30, cash_minor: 200_00 });
    const after = await w.wallet();
    expect(after.cash_minor - before.cash_minor).toBe(200_00);
    expect(after.points - before.points).toBe(30);
    const v = (await owner.query(`SELECT points, cash_minor, reduced_points, reduced_cash_minor FROM visits WHERE id = $1`, [r.body.visit_id])).rows[0];
    expect([v.points, Number(v.cash_minor), v.reduced_points, Number(v.reduced_cash_minor)]).toEqual([30, 200_00, 0, 50_00]);
    const list = (await api().get('/v1/admin/visits').set(bearer(w.boss.token))).body;
    expect([Number(list[0].cash_minor), Number(list[0].reduced_cash_minor)]).toEqual([200_00, 50_00]);
    expect(await owner.query(`SELECT 1 FROM grant_requests`).then((x) => x.rowCount)).toBe(0); // nothing to the administration
  });

  it('points too, down to nothing; never more than the reward', async () => {
    expect((await w.reward({ reduce: { points: 10 } }, 'POINTS')).body.granted).toEqual({ points: 20, cash_minor: 0 });
    expect((await w.reward({ reduce: { points: 30, cash_minor: 250_00 } })).body.granted).toEqual({ points: 0, cash_minor: 0 });
    const big = await w.reward({ reduce: { cash_minor: 250_01 } });
    expect(big.body).toMatchObject({ code: 'VALIDATION_FAILED', field: 'reduce.cash_minor' });
    expect((await w.reward({ reduce: { points: 31 } })).body).toMatchObject({ code: 'VALIDATION_FAILED', field: 'reduce.points' });
    expect((await w.reward({ reduce: { cash_minor: 1 } }, 'POINTS')).body.code).toBe('VALIDATION_FAILED'); // no cash to lower when alone
  });

  it('not together with an extra; a retry does not cut twice', async () => {
    expect((await w.reward({ reduce: { cash_minor: 10_00 }, extra: { cash_minor: 10_00, reason: 'x' } })).body.code).toBe('VALIDATION_FAILED');
    const id = uuid();
    const qr = await w.d.qr();
    const send = () => api().post('/v1/scanner/rewards').set(bearer(w.gate.token)).send({ client_event_id: id, qr, outcome: 'POINTS_AND_CASH', ...trip(), reduce: { cash_minor: 50_00 } });
    expect((await send()).body.granted).toEqual({ points: 30, cash_minor: 200_00 });
    expect((await send()).body.granted).toEqual({ points: 30, cash_minor: 200_00 });
    expect((await owner.query(`SELECT count(*)::int AS n FROM visits WHERE client_event_id = $1`, [id])).rows[0].n).toBe(1);
  });

  it('with «إضافة رصيد وسحبه» the cashier hands over the lowered amount', async () => {
    const r = await w.reward({ reduce: { cash_minor: 50_00 }, cash_out: true });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.cash_out).toMatchObject({ amount_minor: 200_00 });
  });
});
