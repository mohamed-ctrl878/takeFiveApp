import { beforeEach, describe, expect, it } from 'vitest';
import { api, bearer, makeAdmin, makeDriver, makeNationality, makeRate, makeScanner, makeVehicleClass, owner, resetDb, uuid } from './helpers.js';

/**
 * «إضافة رصيد وسحبه»: the gate gives a reward with cash and hands that cash to the driver at once, in one operation and one
 * button. Reward = 40 points + 30 EGP (below the 50 EGP minimum withdrawal: the minimum does not apply to it).
 */
async function world(settings: Record<string, unknown> = {}, balance = 0) {
  await resetDb({ cooldownMinutes: 0, ...settings });
  const boss = await makeAdmin();
  const bus = await makeVehicleClass(boss.token, 40, 0, 'BUS');
  const ru = await makeNationality(boss.token, 'روسي');
  const busRu = await makeRate(boss.token, bus, ru, 3_000);
  const gate = await makeScanner(boss.token, 'أحمد');
  const d = await makeDriver(boss.token);
  if (balance) await api().post(`/v1/admin/drivers/${d.id}/grants`).set(bearer(boss.token)).set('Idempotency-Key', uuid()).send({ asset: 'EGP', amount: balance }).expect(201);
  const give = async (body: object = {}, token = gate.token) => api().post('/v1/scanner/rewards').set(bearer(token)).send({
    client_event_id: uuid(), qr: await d.qr(), outcome: 'POINTS_AND_CASH', vehicle_class_id: bus, nationality_id: ru, cash_out: true, ...body,
  });
  const wallet = async () => (await api().get('/v1/driver/wallet').set(bearer(d.token))).body;
  const withdrawals = async () => (await api().get('/v1/driver/withdrawals').set(bearer(d.token))).body;
  const visits = async () => Number((await owner.query(`SELECT count(*) FROM visits`)).rows[0].count);
  const patch = (path: string, b: object) => api().patch(`/v1/admin/${path}`).set(bearer(boss.token)).send(b);
  const reconcile = async () => (await api().post('/v1/admin/reconcile').set(bearer(boss.token))).body;
  return { boss, bus, ru, busRu, gate, d, give, wallet, withdrawals, visits, patch, reconcile };
}
type W = Awaited<ReturnType<typeof world>>;

describe('gate: add the reward and hand its cash over in one step', () => {
  let w: W;
  beforeEach(async () => { w = await world(); });

  it('adds the reward, pays the cash at once, and the driver keeps the points only', async () => {
    const r = await w.give();
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.granted).toEqual({ points: 40, cash_minor: 3_000 });
    expect(r.body.cash_out).toMatchObject({ id: expect.any(String), amount_minor: 3_000, reference: expect.any(String) });
    expect(r.body.driver_balance).toEqual({ points: 40, cash_minor: 0 });
    expect(await w.wallet()).toMatchObject({ points: 40, cash_minor: 0 });
    expect(await w.visits()).toBe(1);

    const [wd] = await w.withdrawals();
    expect(wd).toMatchObject({ id: r.body.cash_out.id, status: 'paid', amount_minor: 3_000, method: 'cash', at_counter: true, destination: 'مكافأة سُحبت نقداً عند موظف الإكرامية' });
    const notes = JSON.stringify((await api().get('/v1/driver/notifications').set(bearer(w.d.token))).body);
    expect(notes).toContain('تمت إضافة مكافأة');
    expect(notes).toContain('تم سحب 30.00 ج.م');
    expect(await w.reconcile()).toEqual({ ok: true, violations: [] });
  });

  it('the audit log ties the withdrawal to the visit, and the cashier\'s cash in hand goes down by what was handed over', async () => {
    const r = await w.give();
    const [log] = (await api().get('/v1/admin/audit-logs?action=withdrawal.counter').set(bearer(w.boss.token))).body.items;
    expect(log).toMatchObject({ actor_id: w.gate.id, about: { amount: 3_000, method: 'cash', reference: r.body.cash_out.reference } });
    const row = (await owner.query(`SELECT diff FROM audit_logs WHERE action = 'withdrawal.counter'`)).rows[0];
    expect(row.diff).toMatchObject({ with_reward: r.body.visit_id });
    const form = (await api().get('/v1/scanner/reports/form').set(bearer(w.gate.token))).body;
    expect(form.cash).toMatchObject({ paid_cash_minor: 3_000, balance_minor: -3_000 });
  });

  it('an existing balance is left as it was', async () => {
    w = await world({}, 30_000);
    const r = await w.give();
    expect(r.body.driver_balance).toEqual({ points: 40, cash_minor: 30_000 });
    expect(await w.wallet()).toMatchObject({ points: 40, cash_minor: 30_000 });
  });

  it('a retry with the same event pays once; a reward saved without paying out is not paid out by a retry', async () => {
    const id = uuid(), qr = await w.d.qr();
    const send = (body: object) => api().post('/v1/scanner/rewards').set(bearer(w.gate.token))
      .send({ client_event_id: id, qr, outcome: 'POINTS_AND_CASH', vehicle_class_id: w.bus, nationality_id: w.ru, ...body });
    const both = await Promise.all([1, 2].map(() => send({ cash_out: true })));
    const won = both.filter((r) => r.status === 201);
    expect(won).toHaveLength(1);
    const again = await send({ cash_out: true });
    expect(again.status).toBe(200);
    expect(again.body.cash_out.id).toBe(won[0].body.cash_out.id);
    expect(await w.withdrawals()).toHaveLength(1);
    expect(await w.wallet()).toMatchObject({ points: 40, cash_minor: 0 });

    const id2 = uuid(), qr2 = await w.d.qr();
    const plain = await api().post('/v1/scanner/rewards').set(bearer(w.gate.token))
      .send({ client_event_id: id2, qr: qr2, outcome: 'POINTS_AND_CASH', vehicle_class_id: w.bus, nationality_id: w.ru });
    expect(plain.status).toBe(201);
    const retry = await api().post('/v1/scanner/rewards').set(bearer(w.gate.token))
      .send({ client_event_id: id2, qr: qr2, outcome: 'POINTS_AND_CASH', vehicle_class_id: w.bus, nationality_id: w.ru, cash_out: true });
    expect(retry.status).toBe(200);
    expect(retry.body.cash_out).toBeNull();
    expect(await w.withdrawals()).toHaveLength(1);
    expect(await w.wallet()).toMatchObject({ points: 80, cash_minor: 3_000 });
  });

  it('only a reward with cash can be paid out; a refusal gives nothing and does not burn the scan', async () => {
    const qr = await w.d.qr();
    for (const outcome of ['POINTS', 'NONE']) {
      const r = await api().post('/v1/scanner/rewards').set(bearer(w.gate.token))
        .send({ client_event_id: uuid(), qr, outcome, vehicle_class_id: w.bus, cash_out: true });
      expect(r.status).toBe(400);
      expect(r.body).toMatchObject({ code: 'VALIDATION_FAILED', field: 'cash_out' });
    }
    expect((await api().post('/v1/scanner/rewards').set(bearer(w.gate.token))
      .send({ client_event_id: uuid(), qr, outcome: 'POINTS_AND_CASH', vehicle_class_id: w.bus, cash_out: true })).body.code).toBe('RATE_NOT_SET');
    expect(await w.visits()).toBe(0);
    expect(await w.wallet()).toMatchObject({ points: 0, cash_minor: 0 });
    expect((await w.give({ qr })).status).toBe(201);
  });

  it('with cash payouts turned off, nothing happens: no reward and no withdrawal', async () => {
    await w.patch('settings', { settings: { withdrawalMethods: { cash: false } } }).expect(200);
    const card = (await api().post('/v1/scanner/scan').set(bearer(w.gate.token)).send({ qr: await w.d.qr() })).body;
    expect(card.withdrawal_methods).not.toContain('cash');
    expect((await w.give()).body.code).toBe('WITHDRAWAL_METHOD_OFF');
    expect(await w.visits()).toBe(0);
    expect(await w.wallet()).toMatchObject({ points: 0, cash_minor: 0 });
    expect(await w.withdrawals()).toHaveLength(0);
  });

  it('the cooldown, the daily caps and the plate photo stop the whole operation', async () => {
    w = await world({ cooldownMinutes: 60 });
    expect((await w.give()).status).toBe(201);
    expect((await w.give()).body.code).toBe('COOLDOWN_ACTIVE');
    expect(await w.withdrawals()).toHaveLength(1);

    w = await world({ scannerDailyCashCapMinor: 2_000 });
    expect((await w.give()).body.code).toBe('LIMIT_EXCEEDED');
    w = await world({ requirePlatePhotoForCash: true });
    expect((await w.give()).body).toMatchObject({ code: 'VALIDATION_FAILED', field: 'evidence_key' });
    expect(await w.withdrawals()).toHaveLength(0);
    expect(await w.wallet()).toMatchObject({ points: 0, cash_minor: 0 });
  });

  it('the extra within the limit is handed over too; the part waiting for the administration reaches the balance later', async () => {
    const reason = (await api().post('/v1/admin/reasons').set(bearer(w.boss.token)).send({ context: 'reward_extra', label_ar: 'عدد الركاب كبير' })).body.label_ar;
    await w.patch(`vehicle-rates/${w.busRu}`, { extra_cash_max_minor: 1_000 }).expect(200);
    const r = await w.give({ extra: { points: 0, cash_minor: 1_500, reason } });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.cash_out.amount_minor).toBe(4_000);
    expect(r.body.extra.requested).toEqual([{ id: expect.any(String), asset: 'EGP', amount: 500 }]);
    expect(await w.wallet()).toMatchObject({ points: 40, cash_minor: 0 });
    await api().post(`/v1/admin/grant-requests/${r.body.extra.requested[0].id}/approve`).set(bearer(w.boss.token)).send({}).expect(200);
    expect(await w.wallet()).toMatchObject({ points: 40, cash_minor: 500 });
    expect(await w.reconcile()).toEqual({ ok: true, violations: [] });
  });

  it('not for a driver served without phone, and not from another station', async () => {
    await api().put('/v1/driver/pin').set(bearer(w.d.token)).send({ pin: '4826' }).expect(200);
    const id = (await api().post('/v1/scanner/manual/identify').set(bearer(w.gate.token)).send({ driver_id: w.d.id, pin: '4826' })).body;
    expect((await api().post('/v1/scanner/scan').set(bearer(w.gate.token)).send({ qr: id.token })).body).toMatchObject({ manual: true });
    expect((await w.give({ qr: id.token })).body).toMatchObject({ code: 'VALIDATION_FAILED', field: 'cash_out' });
    expect(await w.visits()).toBe(0);

    const cook = await makeScanner(w.boss.token, 'المطبخ');
    await w.patch(`staff/${cook.id}`, { station: 'food' }).expect(200);
    expect((await w.give({}, cook.token)).status).toBe(403);
    expect(await w.withdrawals()).toHaveLength(0);
  });
});
