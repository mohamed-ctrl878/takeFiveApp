import { beforeEach, describe, expect, it } from 'vitest';
import { api, bearer, makeAdmin, makeDriver, makeScanner, makeVehicleClass, resetDb, uuid } from './helpers.js';

async function world(cash = 30000) {
  await resetDb();
  const boss = await makeAdmin();
  await makeVehicleClass(boss.token);
  const driver = await makeDriver(boss.token);
  if (cash) await api().post(`/v1/admin/drivers/${driver.id}/grants`).set(bearer(boss.token)).set('Idempotency-Key', uuid()).send({ asset: 'EGP', amount: cash }).expect(201);
  return { boss, driver, cashier: await makeScanner(boss.token, 'أحمد') };
}
type W = Awaited<ReturnType<typeof world>>;
const scan = (w: W, qr: string) => api().post('/v1/scanner/scan').set(bearer(w.cashier.token)).send({ qr });
const pay = (token: string, qr: string, body: object = {}) => api().post('/v1/scanner/cash-outs').set(bearer(token))
  .send({ client_event_id: uuid(), qr, amount_minor: 10000, method: 'cash', ...body });
const cash = async (w: W) => (await api().get('/v1/driver/wallet').set(bearer(w.driver.token))).body.cash_minor;

describe('cashier pays a withdrawal after scanning', () => {
  let w: W;
  beforeEach(async () => { w = await world(); });

  it('scan shows who and how much, confirming pays at once, and everything is recorded', async () => {
    const qr = await w.driver.qr();
    const card = (await scan(w, qr)).body;
    expect(card).toMatchObject({ name: expect.any(String), phone: expect.stringContaining('+20'), plate: expect.any(String), balance: { cash_minor: 30000 }, min_withdrawal_minor: 5000 });
    const r = await pay(w.cashier.token, qr, { method: 'instapay', bank_reference: 'IP-77' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ status: 'paid', amount_minor: 10000, method: 'instapay', bank_reference: 'IP-77', at_counter: true, processed_by_name: 'أحمد' });
    expect(await cash(w)).toBe(20000);
    const [log] = (await api().get('/v1/admin/audit-logs?action=withdrawal.counter').set(bearer(w.boss.token))).body.items;
    expect(log).toMatchObject({ actor_id: w.cashier.id, target: { id: w.driver.id }, about: { asset: 'EGP', amount: 10000, method: 'instapay', device: 'جهاز أحمد', reference: r.body.reference } });
    expect((await api().get('/v1/driver/withdrawals').set(bearer(w.driver.token))).body[0]).toMatchObject({ status: 'paid', destination: 'من موظف الإكرامية مباشرة' });
    expect(JSON.stringify((await api().get('/v1/driver/notifications').set(bearer(w.driver.token))).body)).toContain('تم سحب 100.00 ج.م');
    expect((await api().post('/v1/admin/reconcile').set(bearer(w.boss.token))).body).toEqual({ ok: true, violations: [] });
  });

  it('one scan pays once', async () => {
    const qr = await w.driver.qr(); await scan(w, qr);
    const id = uuid();
    const both = await Promise.all([1, 2].map(() => pay(w.cashier.token, qr, { client_event_id: id })));
    expect(both.filter((r) => r.status === 201)).toHaveLength(1);
    const again = await pay(w.cashier.token, qr, { client_event_id: id });
    expect(again.status).toBe(200);
    expect((await pay(w.cashier.token, qr, { client_event_id: id, amount_minor: 15000 })).body).toMatchObject({ code: 'CONFLICT', paid_minor: 10000 });
    expect((await pay(w.cashier.token, qr)).body.code).toBe('QR_REPLAYED');
    expect(await cash(w)).toBe(20000);
  });

  it('moves nothing above the balance, below the minimum, or for someone else', async () => {
    const qr = await w.driver.qr(); await scan(w, qr);
    expect((await pay(w.cashier.token, qr, { amount_minor: 30001 })).body.code).toBe('INSUFFICIENT_FUNDS');
    expect((await pay(w.cashier.token, qr, { amount_minor: 4999 })).body.code).toBe('AMOUNT_BELOW_MINIMUM');
    expect((await pay(w.cashier.token, qr, { amount_minor: 0 })).status).toBe(400);
    expect((await pay(w.cashier.token, qr, { method: 'gift' })).status).toBe(400);
    const other = await makeScanner(w.boss.token, 'كاشير آخر');
    expect((await pay(other.token, qr)).body.code).toBe('QR_REPLAYED');
    await api().patch(`/v1/admin/staff/${other.id}`).set(bearer(w.boss.token)).send({ station: 'food' }).expect(200);
    expect((await pay(other.token, await w.driver.qr())).status).toBe(403);
    expect(await cash(w)).toBe(30000);
    expect((await pay(w.cashier.token, qr, { amount_minor: 30000 })).status).toBe(201); // a refused try does not burn the scan
    expect(await cash(w)).toBe(0);
  });
});
