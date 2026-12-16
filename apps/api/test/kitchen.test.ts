import { beforeEach, describe, expect, it } from 'vitest';
import { api, bearer, makeAdmin, makeDriver, makeItem, makeScanner, makeVehicleClass, owner, resetDb, trip, uuid } from './helpers.js';

async function kitchen(admin: string, name = 'كاشير المطبخ') {
  const s = await makeScanner(admin, name);
  await api().patch(`/v1/admin/staff/${s.id}`).set(bearer(admin)).send({ station: 'kitchen' }).expect(200);
  return s;
}
async function world(points = 100) {
  const boss = await makeAdmin();
  await makeVehicleClass(boss.token);
  const driver = await makeDriver(boss.token);
  if (points) await api().post(`/v1/admin/drivers/${driver.id}/grants`).set(bearer(boss.token)).set('Idempotency-Key', uuid()).send({ asset: 'POINTS', amount: points }).expect(201);
  return { boss, driver, cook: await kitchen(boss.token), tea: await makeItem(boss.token, 10, 1500), meal: await makeItem(boss.token, 40, null, 'وجبة') };
}
type W = Awaited<ReturnType<typeof world>>;
const sell = async (w: W, body: object = {}, token = w.cook.token) => api().post('/v1/scanner/kitchen/sales').set(bearer(token))
  .send({ client_event_id: uuid(), qr: await w.driver.qr(), items: [{ item_id: w.tea, qty: 2 }, { item_id: w.meal, qty: 1 }], expected_total: 60, ...body });
const points = async (w: W) => (await api().get('/v1/driver/wallet').set(bearer(w.driver.token))).body.points;

describe('kitchen cashier', () => {
  beforeEach(() => resetDb());

  it('one scan takes the points at once and returns a numbered receipt', async () => {
    const w = await world();
    const r = await sell(w);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ receipt_no: 1001, rest_name: 'استراحة الاختبار', cashier_name: 'كاشير المطبخ', total: 60, pay_asset: 'POINTS', balance_after: 40 });
    expect(r.body.items).toEqual([
      { name_snapshot: 'شاي', qty: 2, unit_price: 10, line_total: 20, extra_qty: 0 }, { name_snapshot: 'وجبة', qty: 1, unit_price: 40, line_total: 40, extra_qty: 0 }]);
    expect(await points(w)).toBe(40);

    const again = await api().get(`/v1/scanner/orders/${r.body.order_id}/receipt`).set(bearer(w.cook.token));
    expect(again.body).toMatchObject({ receipt_no: 1001, total: 60 });
    const other = await kitchen(w.boss.token, 'آخر');
    expect((await api().get(`/v1/scanner/orders/${r.body.order_id}/receipt`).set(bearer(other.token))).status).toBe(404);
    expect((await api().get('/v1/scanner/kitchen/sales').set(bearer(w.cook.token))).body[0]).toMatchObject({ receipt_no: 1001, items: 'شاي × 2، وجبة × 1' });

    const log = (await api().get('/v1/admin/audit-logs?action=order.sale').set(bearer(w.boss.token))).body.items;
    expect(log[0]).toMatchObject({ actor_id: w.cook.id, target: { id: w.driver.id }, about: { cashier: 'كاشير المطبخ', asset: 'POINTS', amount: 60, receipt_no: 1001 } });
    const note = (await api().get('/v1/driver/notifications').set(bearer(w.driver.token))).body;
    expect(JSON.stringify(note)).toContain('تم خصم 60 نقطة');
    expect((await api().post('/v1/admin/reconcile').set(bearer(w.boss.token))).body).toEqual({ ok: true, violations: [] });
  });

  it('never charges twice: a retry is the same sale and a used QR is refused', async () => {
    const w = await world();
    const id = uuid(), qr = await w.driver.qr();
    const first = await sell(w, { client_event_id: id, qr });
    const retry = await sell(w, { client_event_id: id }); // lost response, the driver shows a newer code
    expect(retry.status).toBe(200);
    expect(retry.body.order_id).toBe(first.body.order_id);
    expect((await sell(w, { qr, items: [{ item_id: w.tea, qty: 1 }], expected_total: 10 })).body.code).toBe('QR_REPLAYED');
    const d2 = await makeDriver(w.boss.token);
    expect((await sell(w, { client_event_id: id, qr: await d2.qr() })).body.code).toBe('CONFLICT');
    expect(await points(w)).toBe(40);
  });

  it('charges nothing when points are short, a price changed, the code is old, or the item has no points price', async () => {
    const w = await world(30);
    expect((await sell(w)).body).toMatchObject({ code: 'INSUFFICIENT_FUNDS', points: 30, total: 60 });
    const one = { items: [{ item_id: w.tea, qty: 1 }], expected_total: 9 };
    expect((await sell(w, one)).body.code).toBe('PRICE_CHANGED');
    expect((await sell(w, { ...one, expected_total: 10, qr: await w.driver.qr(Date.now() / 1000 - 3700) })).body.code).toBe('QR_EXPIRED');
    const cashOnly = await makeItem(w.boss.token, null, 500, 'ماء');
    expect((await sell(w, { items: [{ item_id: cashOnly, qty: 1 }], expected_total: 5 })).status).toBeGreaterThanOrEqual(400);
    // Two sales at the same moment cannot overdraw.
    const both = await Promise.all([1, 2].map(() => sell(w, { items: [{ item_id: w.tea, qty: 2 }], expected_total: 20 })));
    expect(both.filter((x) => x.status === 201)).toHaveLength(1);
    expect(await points(w)).toBe(10);
  });

  it('kitchen and gate cashiers cannot do each other’s work, online or by sync', async () => {
    const w = await world();
    const gate = await makeScanner(w.boss.token, 'بوابة');
    expect((await sell(w, {}, gate.token)).status).toBe(403);
    const t = bearer(w.cook.token), qr = await w.driver.qr();
    const blocked: ['get' | 'post', string, object?][] = [
      ['post', '/scan', { qr }], ['post', '/rewards', { client_event_id: uuid(), qr, outcome: 'POINTS', ...trip() }], ['get', '/withdrawals'],
      ['post', '/grant-requests', { client_key: uuid(), driver_id: w.driver.id, asset: 'EGP', amount: 100, reason: 'تجربة' }], ['post', '/orders', {}], ['get', '/activity'],
    ];
    for (const [m, url, body] of blocked) expect((await api()[m](`/v1/scanner${url}`).set(t).send(body)).status, url).toBe(403);
    await api().get('/v1/sync/bootstrap').set(t).expect(200);
    await owner.query(`UPDATE scanner_devices SET last_sync_at = now() - interval '1 hour'`);
    const ev = async (type: string, payload: object) => ({
      client_event_id: uuid(), type, device_id: w.cook.deviceId, scanner_member_id: w.cook.id,
      occurred_at: new Date().toISOString(), driver_proof: { qr: await w.driver.qr() }, payload,
    });
    const r = await api().post('/v1/sync/events').set(t).send({ events: [
      await ev('REWARD', { outcome: 'POINTS', ...trip() }), await ev('PURCHASE', { items: [{ item_id: w.tea, qty: 1 }], pay_asset: 'POINTS' })] });
    expect(r.body.results.map((x: any) => x.reason_code ?? x.status).sort()).toEqual(['FORBIDDEN', 'accepted']);
    expect(await points(w)).toBe(90);
  });

  it('the admin picks the kind of cashier, and login tells the app', async () => {
    const { boss } = await world(0);
    const s = await api().post('/v1/admin/staff').set(bearer(boss.token)).send({ name: 'مطبخ', role: 'scanner', station: 'kitchen', phone: '01012345679', password: 'scannerpass1' });
    expect(s.body.station).toBe('kitchen');
    const d = await api().post('/v1/admin/scanner-devices').set(bearer(boss.token)).send({ name: 'جهاز', staff_ids: [s.body.id] });
    const l = await api().post('/v1/auth/staff/login').send({ login: '01012345679', password: 'scannerpass1', device_id: d.body.id, device_secret: d.body.device_secret });
    expect(l.body.user.station).toBe('kitchen');
    expect((await api().patch(`/v1/admin/staff/${boss.id}`).set(bearer(boss.token)).send({ station: 'kitchen' })).status).toBe(403);
  });
});
