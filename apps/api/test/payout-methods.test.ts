import { beforeEach, describe, expect, it } from 'vitest';
import { api, bearer, makeAdmin, makeDriver, makeScanner, makeVehicleClass, otp, owner, resetDb, uuid } from './helpers.js';

async function world() {
  await resetDb();
  const boss = await makeAdmin();
  await makeVehicleClass(boss.token);
  const driver = await makeDriver(boss.token);
  await api().post(`/v1/admin/drivers/${driver.id}/grants`).set(bearer(boss.token)).set('Idempotency-Key', uuid()).send({ asset: 'EGP', amount: 50000 }).expect(201);
  return { boss, driver, cashier: await makeScanner(boss.token, 'أحمد') };
}
type W = Awaited<ReturnType<typeof world>>;
const turn = (w: W, methods: Record<string, boolean>) => api().patch('/v1/admin/settings').set(bearer(w.boss.token)).send({ settings: { withdrawalMethods: methods } });
const options = async (w: W) => (await api().get('/v1/driver/withdrawal-options').set(bearer(w.driver.token))).body;
const request = (w: W, method: string, code: string) => api().post('/v1/driver/withdrawals').set(bearer(w.driver.token)).set('Idempotency-Key', uuid())
  .send({ amount_minor: 6000, method, destination: '01012345678', otp: code });

describe('ways of paying a driver, turned on and off by the administration', () => {
  let w: W;
  beforeEach(async () => { w = await world(); });

  it('all four are on at first; turning one off hides it and refuses it, the others stay', async () => {
    expect(await options(w)).toEqual({ methods: ['cash', 'instapay', 'wallet', 'bank'], min_withdrawal_minor: 5000 });
    expect((await turn(w, { instapay: false })).body.settings.withdrawalMethods).toEqual({ cash: true, instapay: false, wallet: true, bank: true });
    expect((await options(w)).methods).toEqual(['cash', 'wallet', 'bank']);

    // Refused before the code is used: the same code then works for a method that is on.
    const code = await otp(w.driver.phone, 'withdrawal');
    const off = await request(w, 'instapay', code);
    expect(off.status).toBe(409);
    expect(off.body).toMatchObject({ code: 'WITHDRAWAL_METHOD_OFF', method: 'instapay' });
    expect((await request(w, 'wallet', code)).status).toBe(201);

    // Saving the other settings does not turn it back on.
    await api().patch('/v1/admin/settings').set(bearer(w.boss.token)).send({ settings: { cooldownMinutes: 30 } }).expect(200);
    expect((await options(w)).methods).toEqual(['cash', 'wallet', 'bank']);
    const log = (await api().get('/v1/admin/audit-logs?entity_type=rest_settings').set(bearer(w.boss.token))).body.items;
    expect(log.length).toBeGreaterThanOrEqual(2);
  });

  it('the counter offers and accepts only the methods that are on', async () => {
    await turn(w, { cash: false, bank: false }).expect(200);
    const card = (await api().post('/v1/scanner/scan').set(bearer(w.cashier.token)).send({ qr: await w.driver.qr() })).body;
    expect(card.withdrawal_methods).toEqual(['instapay', 'wallet']);
    const qr = await w.driver.qr();
    await api().post('/v1/scanner/scan').set(bearer(w.cashier.token)).send({ qr });
    const refused = await api().post('/v1/scanner/cash-outs').set(bearer(w.cashier.token)).send({ client_event_id: uuid(), qr, amount_minor: 10000, method: 'cash' });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('WITHDRAWAL_METHOD_OFF');
    expect((await api().get('/v1/driver/wallet').set(bearer(w.driver.token))).body.cash_minor).toBe(50000);
    const ok = await api().post('/v1/scanner/cash-outs').set(bearer(w.cashier.token)).send({ client_event_id: uuid(), qr, amount_minor: 10000, method: 'wallet' });
    expect(ok.status).toBe(201);
  });

  it('a request sent before the method was turned off can still be paid', async () => {
    const r = await request(w, 'bank', await otp(w.driver.phone, 'withdrawal'));
    expect(r.status).toBe(201);
    await turn(w, { bank: false }).expect(200);
    await owner.query(`UPDATE withdrawals SET created_at = now() - interval '25 hours' WHERE id = $1`, [r.body.id]);
    expect((await api().post(`/v1/admin/withdrawals/${r.body.id}/approve`).set(bearer(w.boss.token)).send({})).body.status).toBe('approved');
    expect((await api().post(`/v1/admin/withdrawals/${r.body.id}/paid`).set(bearer(w.boss.token)).send({})).body.status).toBe('paid');
  });

  it('only the owner changes them; with all off the form offers nothing', async () => {
    const admin = await makeAdmin('admin');
    expect((await api().patch('/v1/admin/settings').set(bearer(admin.token)).send({ settings: { withdrawalMethods: { cash: false } } })).status).toBe(403);
    expect((await turn(w, { cash: 'no' as unknown as boolean })).status).toBe(400);
    await turn(w, { cash: false, instapay: false, wallet: false, bank: false }).expect(200);
    expect((await options(w)).methods).toEqual([]);
  });
});

describe('moving a cashier to another counter', () => {
  it('applies at once to the same session, keeps it signed in, and the app learns the new station', async () => {
    const w = await world();
    const active = async () => (await owner.query(`SELECT count(*)::int AS n FROM refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL`, [w.cashier.id])).rows[0].n;
    expect(await active()).toBe(1);
    const boot = async () => (await api().get('/v1/sync/bootstrap').set(bearer(w.cashier.token))).body.me;
    expect(await boot()).toEqual({ id: w.cashier.id, name: 'أحمد', station: 'gate' });

    await api().patch(`/v1/admin/staff/${w.cashier.id}`).set(bearer(w.boss.token)).send({ station: 'drinks' }).expect(200);
    expect(await active()).toBe(1); // not signed out
    expect((await boot()).station).toBe('drinks');
    const scan = await api().post('/v1/scanner/kitchen/scan').set(bearer(w.cashier.token)).send({ qr: await w.driver.qr() });
    expect(scan.status).toBe(200);
    expect((await api().get('/v1/scanner/pending').set(bearer(w.cashier.token))).status).toBe(403); // gate work is gone

    await api().patch(`/v1/admin/staff/${w.cashier.id}`).set(bearer(w.boss.token)).send({ station: 'gate' }).expect(200);
    expect((await boot()).station).toBe('gate');
    expect((await api().get('/v1/scanner/pending').set(bearer(w.cashier.token))).status).toBe(200);

    // A password reset still signs them out.
    await api().patch(`/v1/admin/staff/${w.cashier.id}`).set(bearer(w.boss.token)).send({ password: 'another-pass-1' }).expect(200);
    expect(await active()).toBe(0);
  });
});
