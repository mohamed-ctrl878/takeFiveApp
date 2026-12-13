import { beforeEach, describe, expect, it } from 'vitest';
import { api, bearer, makeAdmin, makeDriver, makeScanner, makeVehicleClass, otp, owner, resetDb, uuid } from './helpers.js';

async function world(settings = {}) {
  await resetDb(settings);
  const boss = await makeAdmin();
  await makeVehicleClass(boss.token);
  return { boss, cashier: await makeScanner(boss.token, 'أحمد'), driver: await makeDriver(boss.token) };
}
const ask = (token: string, driver: string, body: object = {}, key = uuid()) => api().post('/v1/scanner/grant-requests').set(bearer(token))
  .send({ client_key: key, driver_id: driver, asset: 'EGP', amount: 20000, reason: 'تعويض رحلة', ...body });
const balance = async (token: string) => (await api().get('/v1/driver/wallet').set(bearer(token))).body;
const log = async (token: string, q: string) => (await api().get(`/v1/admin/audit-logs?${q}`).set(bearer(token))).body.items;

describe('manual additions by cashiers', () => {
  let w: Awaited<ReturnType<typeof world>>;
  beforeEach(async () => { w = await world(); });

  it('moves nothing until an admin approves, then pays once and names both people', async () => {
    const key = uuid();
    const r = await ask(w.cashier.token, w.driver.id, {}, key);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect((await ask(w.cashier.token, w.driver.id, {}, key)).body.id).toBe(r.body.id);
    expect(await balance(w.driver.token)).toMatchObject({ cash_minor: 0 });
    expect((await api().get('/v1/admin/reports/summary').set(bearer(w.boss.token))).body.pending.grant_requests).toBe(1);

    const ok = await Promise.all([1, 2].map(() => api().post(`/v1/admin/grant-requests/${r.body.id}/approve`).set(bearer(w.boss.token)).send({})));
    expect(ok.map((x) => x.status).sort()).toEqual([200, 409]);
    expect(await balance(w.driver.token)).toMatchObject({ cash_minor: 20000 });
    const items = await log(w.boss.token, 'entity_type=grant_request');
    expect(items.map((x: any) => x.action)).toEqual(['grant_request.approve', 'grant_request.create']);
    expect(items[0]).toMatchObject({ actor_id: w.boss.id, target: { id: w.driver.id }, about: { cashier: 'أحمد', asset: 'EGP', amount: 20000, grant_reason: 'تعويض رحلة' } });
    expect(items[1]).toMatchObject({ actor_id: w.cashier.id, actor_role: 'scanner', about: { device: 'جهاز أحمد' } });
    expect((await api().get('/v1/scanner/activity').set(bearer(w.cashier.token))).body.grants[0]).toMatchObject({ status: 'approved' });
    expect((await api().post('/v1/admin/reconcile').set(bearer(w.boss.token))).body).toEqual({ ok: true, violations: [] });
  });

  it('a cashier cannot approve; a rejection needs a reason and moves nothing', async () => {
    const r = await ask(w.cashier.token, w.driver.id, { asset: 'POINTS', amount: 50 });
    const url = `/v1/admin/grant-requests/${r.body.id}`;
    expect((await api().post(`${url}/approve`).set(bearer(w.cashier.token)).send({})).status).toBe(403);
    expect((await api().post(`${url}/reject`).set(bearer(w.boss.token)).send({})).status).toBe(400);
    expect((await api().post(`${url}/reject`).set(bearer(w.boss.token)).send({ reason: 'غير صحيح' })).body).toMatchObject({ status: 'rejected', reject_reason: 'غير صحيح' });
    expect((await api().post(`${url}/approve`).set(bearer(w.boss.token)).send({})).status).toBe(409);
    expect(await balance(w.driver.token)).toMatchObject({ points: 0, cash_minor: 0 });
  });

  it('refuses bad amounts, missing reasons and accounts that are not approved', async () => {
    for (const bad of [{ amount: 0 }, { amount: -5 }, { amount: 1.5 }, { reason: ' ' }]) expect((await ask(w.cashier.token, w.driver.id, bad)).status).toBe(400);
    const pending = await makeDriver(w.boss.token, undefined, false);
    expect((await ask(w.cashier.token, pending.id)).body.code).toBe('DRIVER_NOT_ACTIVE');
    expect((await ask(w.driver.token, w.driver.id)).status).toBe(403);
    // Suspended after the request: approval is refused too.
    const r = await ask(w.cashier.token, w.driver.id);
    await api().post(`/v1/admin/drivers/${w.driver.id}/suspend`).set(bearer(w.boss.token)).send({ reason: 'اختبار' }).expect(200);
    expect((await api().post(`/v1/admin/grant-requests/${r.body.id}/approve`).set(bearer(w.boss.token)).send({})).body.code).toBe('DRIVER_NOT_ACTIVE');
  });
});

describe('withdrawals handled by cashiers', () => {
  async function withdrawal(w: Awaited<ReturnType<typeof world>>, method = 'cash') {
    await api().post(`/v1/admin/drivers/${w.driver.id}/grants`).set(bearer(w.boss.token)).set('Idempotency-Key', uuid()).send({ asset: 'EGP', amount: 10000 }).expect(201);
    const r = await api().post('/v1/driver/withdrawals').set(bearer(w.driver.token)).set('Idempotency-Key', uuid())
      .send({ amount_minor: 6000, method, destination: 'driver@instapay', otp: await otp(w.driver.phone, 'withdrawal') });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.id as string;
  }

  it('approves and pays any method; every step is logged with the cashier and device', async () => {
    const w = await world({ newDestinationCooldownHours: 0 });
    const id = await withdrawal(w, 'instapay');
    const t = bearer(w.cashier.token), url = `/v1/scanner/withdrawals/${id}`;
    expect((await api().get('/v1/scanner/pending').set(t)).body).toEqual({ withdrawals: 1 });
    expect((await api().get('/v1/scanner/withdrawals?status=pending').set(t)).body[0].destination).toBe('••••apay');
    expect((await api().get(url).set(t)).body.destination).toBe('driver@instapay');
    expect((await api().post(`${url}/paid`).set(t).send({})).status).toBe(409);
    expect((await api().post(`${url}/approve`).set(t).send({})).body.status).toBe('approved');
    expect((await api().post(`${url}/paid`).set(t).send({ bank_reference: 'IPN-1' })).body).toMatchObject({ status: 'paid', processed_by_name: 'أحمد', bank_reference: 'IPN-1' });
    expect((await api().post(`/v1/admin/withdrawals/${id}/paid`).set(bearer(w.boss.token)).send({})).status).toBe(409);
    const items = (await log(w.boss.token, 'entity_type=withdrawal')).filter((x: any) => x.actor_id === w.cashier.id);
    expect(items.map((x: any) => x.action)).toEqual(['withdrawal.pay', 'withdrawal.approve', 'withdrawal.pii_read']);
    for (const x of items) expect(x).toMatchObject({ actor_name: 'أحمد', actor_role: 'scanner', target: { id: w.driver.id }, about: { device: 'جهاز أحمد' } });
    expect((await api().get('/v1/driver/withdrawals').set(bearer(w.driver.token))).body[0]).not.toHaveProperty('processed_by_name');
    expect((await api().post('/v1/admin/reconcile').set(bearer(w.boss.token))).body).toEqual({ ok: true, violations: [] });
  });

  it('keeps the safety period, returns money on rejection, and stays closed to drivers and revoked devices', async () => {
    const w = await world();
    const id = await withdrawal(w);
    const t = bearer(w.cashier.token), url = `/v1/scanner/withdrawals/${id}`;
    expect((await api().post(`${url}/approve`).set(t).send({})).body.approvable_at).toBeTruthy();
    expect((await api().post(`${url}/approve`).set(bearer(w.driver.token)).send({})).status).toBe(403);
    expect((await api().post(`${url}/reject`).set(t).send({ reason: 'بطلب السائق' })).body.status).toBe('rejected');
    expect(await balance(w.driver.token)).toMatchObject({ cash_minor: 10000 });
    await owner.query(`UPDATE scanner_devices SET status = 'revoked', revoked_at = now()`);
    expect((await api().get('/v1/scanner/withdrawals').set(t)).body.code).toBe('DEVICE_REVOKED');
  });
});
