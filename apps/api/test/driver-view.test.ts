import { beforeEach, describe, expect, it } from 'vitest';
import { api, bearer, makeAdmin, makeDriver, makeItem, makeScanner, makeVehicleClass, otp, owner, resetDb, trip, uuid } from './helpers.js';

/** A driver with points, cash, a visit meal and a place in the ranking; a second driver above them. */
async function world() {
  await resetDb({ cooldownMinutes: 0 });
  const boss = await makeAdmin();
  const vehicle = await makeVehicleClass(boss.token, 50, 20000, 'BUS');
  const hot = (await api().post('/v1/admin/food/kinds').set(bearer(boss.token)).send({ code: 'HOT', name_ar: 'مشروب ساخن', extra_max: 1, sort: 1 }).expect(201)).body.id;
  const tea = await makeItem(boss.token, 10, null, 'شاي');
  await api().patch(`/v1/admin/catalog-items/${tea}`).set(bearer(boss.token)).send({ food_kind_id: hot }).expect(200);
  await api().put(`/v1/admin/vehicle-classes/${vehicle}/food`).set(bearer(boss.token)).send({ items: [{ food_kind_id: hot, qty: 1 }] }).expect(200);
  const gate = await makeScanner(boss.token, 'البوابة');
  const driver = await makeDriver(boss.token);
  const other = await makeDriver(boss.token);
  await owner.query(`UPDATE users SET name = 'أحمد علي حسن' WHERE id = $1`, [driver.id]);
  const arrive = async (d: typeof driver) => {
    const r = await api().post('/v1/scanner/rewards').set(bearer(gate.token)).send({ client_event_id: uuid(), qr: await d.qr(), outcome: 'POINTS_AND_CASH', ...trip() });
    if (r.status !== 201) throw new Error(JSON.stringify(r.body));
  };
  await arrive(driver); await arrive(other); await arrive(other);
  return { boss, gate, driver, other, arrive };
}
type W = Awaited<ReturnType<typeof world>>;
const hide = (w: W, view: Record<string, boolean>) => api().patch('/v1/admin/settings').set(bearer(w.boss.token)).send({ settings: { driverView: view } }).expect(200);
const get = async (w: W, path: string) => { const r = await api().get(`/v1/driver/${path}`).set(bearer(w.driver.token)); expect(r.status).toBe(200); return r.body; };

describe('what the driver app shows, set by the administration (seeing only)', () => {
  let w: W;
  beforeEach(async () => { w = await world(); });

  it('everything shows at first, and the app is told what it may show', async () => {
    expect((await get(w, 'me')).view).toEqual({ points: true, cash: true, food: true, rank: true, rankList: true });
    expect(await get(w, 'wallet')).toMatchObject({ points: 50, cash_minor: 20000 });
    expect((await get(w, 'food')).wallet.kinds).toHaveLength(1);
    const rank = await get(w, 'rank');
    expect(rank).toMatchObject({ me: { place: 2, count: 1 }, show: { me: true, list: true } });
    expect(rank.top.map((x: any) => x.name)).toContain('أحمد علي حسن');
  });

  it('hiding the balances leaves them out of the wallet, the history and the notifications, but the rewards still add up', async () => {
    const saved = await hide(w, { points: false, cash: false });
    expect(saved.body.settings.driverView).toEqual({ points: false, cash: false, food: true, rank: true, rankList: true });
    expect((await get(w, 'me')).view).toMatchObject({ points: false, cash: false });
    expect(await get(w, 'wallet')).toMatchObject({ points: null, cash_minor: null });

    // Entitlement is unchanged: a new visit still adds to the ledger.
    await w.arrive(w.driver);
    const bal = (await owner.query(`SELECT w.asset, w.balance FROM wallets w WHERE w.user_id = $1 ORDER BY w.asset`, [w.driver.id])).rows;
    expect(Object.fromEntries(bal.map((r) => [r.asset, Number(r.balance)]))).toEqual({ EGP: 40000, POINTS: 100 });

    // The history keeps what happened and when, without the amounts.
    const items = (await get(w, 'transactions')).items;
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((e: any) => e.amount === null && e.direction === 'in')).toBe(true);

    // A grant from the administration: the driver is told, without the amount (also in the push).
    await api().post(`/v1/admin/drivers/${w.driver.id}/grants`).set(bearer(w.boss.token)).set('Idempotency-Key', uuid()).send({ asset: 'EGP', amount: 12345, note: 'تجربة' }).expect(201);
    const [n] = await get(w, 'notifications');
    expect(n).toMatchObject({ kind: 'grant', body: 'تمت إضافة رصيد إلى حسابك' });
    expect(n.data.amount).toBeUndefined();
    const push = (await owner.query(`SELECT payload FROM outbox_events WHERE topic = 'notify.push' ORDER BY id DESC LIMIT 1`)).rows[0].payload;
    expect(push.body).toBe('تمت إضافة رصيد إلى حسابك');
    expect(JSON.stringify(push)).not.toContain('12345');
  });

  it('hiding only the cash keeps the points; the driver can still ask to withdraw, and the server still checks the balance', async () => {
    await hide(w, { cash: false });
    expect(await get(w, 'wallet')).toMatchObject({ points: 50, cash_minor: null });
    const items = (await get(w, 'transactions')).items;
    expect(items.find((e: any) => e.asset === 'POINTS').amount).toBe(50);
    expect(items.find((e: any) => e.asset === 'EGP').amount).toBeNull();

    const code = await otp(w.driver.phone, 'withdrawal');
    const ask = (amount_minor: number) => api().post('/v1/driver/withdrawals').set(bearer(w.driver.token)).set('Idempotency-Key', uuid())
      .send({ amount_minor, method: 'cash', destination: '01012345678', otp: code });
    const over = await ask(999_999);
    expect(over.status).toBe(409);
    expect(over.body.code).toBe('INSUFFICIENT_FUNDS');
    const ok = await ask(10000);
    expect(ok.status).toBe(201);
    expect((await get(w, 'withdrawals'))[0].amount_minor).toBe(10000);
  });

  it('an older notification no longer shows an amount once that balance is hidden; showing it again brings it back', async () => {
    await api().post(`/v1/admin/drivers/${w.driver.id}/grants`).set(bearer(w.boss.token)).set('Idempotency-Key', uuid()).send({ asset: 'POINTS', amount: 7 }).expect(201);
    expect((await get(w, 'notifications'))[0].body).toContain('7');
    await hide(w, { points: false });
    expect((await get(w, 'notifications'))[0].body).toBe('تمت إضافة رصيد إلى حسابك');
    await hide(w, { points: true });
    expect((await get(w, 'notifications'))[0].body).toContain('7');
  });

  it('hiding the food leaves out the meal and its history, but the kitchen still gives it', async () => {
    await hide(w, { food: false });
    expect(await get(w, 'food')).toMatchObject({ hidden: true, wallet: { valid_until: null, kinds: [] } });
    expect(await get(w, 'food/history')).toEqual([]);
    const cook = await makeScanner(w.boss.token, 'المطبخ');
    await api().patch(`/v1/admin/staff/${cook.id}`).set(bearer(w.boss.token)).send({ station: 'food' }).expect(200);
    const s = await api().post('/v1/scanner/kitchen/scan').set(bearer(cook.token)).send({ qr: await w.driver.qr() }).expect(200);
    expect(s.body.wallet.kinds[0].available).toBe(1);
  });

  it('the ranking: the own place and the top list are hidden apart', async () => {
    await hide(w, { rank: false });
    let r = await get(w, 'rank');
    expect(r.me).toBeNull();
    expect(r.show).toEqual({ me: false, list: true });
    // In the list the driver is no longer marked, nor named in full: the place would show.
    expect(r.top.map((x: any) => [x.name, x.me])).toEqual([[expect.any(String), false], ['أحمد ع.', false]]);

    await hide(w, { rank: true, rankList: false });
    r = await get(w, 'rank');
    expect(r).toMatchObject({ me: { place: 2, count: 1 }, top: [], show: { me: true, list: false } });

    await hide(w, { rank: false });
    expect(await get(w, 'rank')).toEqual({ month: null, drivers: 0, top: [], me: null, show: { me: false, list: false } });
  });

  it('only the owner changes it, it is audited, and saving other settings keeps it', async () => {
    await hide(w, { food: false });
    await api().patch('/v1/admin/settings').set(bearer(w.boss.token)).send({ settings: { cooldownMinutes: 30 } }).expect(200);
    expect((await get(w, 'me')).view.food).toBe(false);
    const admin = await makeAdmin('admin');
    expect((await api().patch('/v1/admin/settings').set(bearer(admin.token)).send({ settings: { driverView: { food: true } } })).status).toBe(403);
    const bad = await api().patch('/v1/admin/settings').set(bearer(w.boss.token)).send({ settings: { driverView: { food: 'no' } } });
    expect(bad.status).toBe(400);
    const log = (await api().get('/v1/admin/audit-logs?entity_type=rest_settings').set(bearer(w.boss.token))).body.items;
    expect(JSON.stringify(log)).toContain('"food":false');
  });
});
