import { beforeEach, describe, expect, it } from 'vitest';
import { tx } from '../src/db.js';
import { reconcile } from '../src/ledger/ledger.js';
import { expireFood } from '../src/services/food.js';
import { loadPriceList } from '../src/services/price-list.js';
import { api, bearer, makeAdmin, makeCompanion, makeDriver, makeItem, makeScanner, makeVehicleClass, owner, resetDb, setSettings, trip, uuid } from './helpers.js';

type Admin = Awaited<ReturnType<typeof makeAdmin>>;

async function kitchen(admin: string, name = 'كاشير المطبخ') {
  const s = await makeScanner(admin, name);
  await api().patch(`/v1/admin/staff/${s.id}`).set(bearer(admin)).send({ station: 'food' }).expect(200);
  return s;
}
let sort = 0;
const kind = async (admin: string, code: string, name_ar: string, extra_max = 1) =>
  (await api().post('/v1/admin/food/kinds').set(bearer(admin)).send({ code, name_ar, extra_max, sort: ++sort }).expect(201)).body.id as string;
const item = async (admin: string, name: string, kindId: string) => {
  const id = await makeItem(admin, 10, null, name);
  await api().patch(`/v1/admin/catalog-items/${id}`).set(bearer(admin)).send({ food_kind_id: kindId }).expect(200);
  return id;
};
const allow = (admin: string, classId: string, items: { food_kind_id: string; qty: number }[]) =>
  api().put(`/v1/admin/vehicle-classes/${classId}/food`).set(bearer(admin)).send({ items }).expect(200);

/** The visit meal of the tips list: sandwich + water + hot drink (tea or Turkish coffee). */
async function world() {
  const boss = await makeAdmin();
  const vehicle = await makeVehicleClass(boss.token, 50, 20000, 'BUS');
  const k = { sandwich: await kind(boss.token, 'SANDWICH', 'ساندويتش'), water: await kind(boss.token, 'WATER', 'مياه'), hot: await kind(boss.token, 'HOT', 'مشروب ساخن', 2) };
  const items = {
    sandwich: await item(boss.token, 'سندوتش', k.sandwich), water: await item(boss.token, 'مياه 1 لتر', k.water),
    tea: await item(boss.token, 'شاي', k.hot), coffee: await item(boss.token, 'قوة تركي', k.hot),
  };
  await allow(boss.token, vehicle, [{ food_kind_id: k.sandwich, qty: 1 }, { food_kind_id: k.water, qty: 1 }, { food_kind_id: k.hot, qty: 1 }]);
  return { boss, vehicle, k, items, gate: await makeScanner(boss.token, 'البوابة'), cook: await kitchen(boss.token), driver: await makeDriver(boss.token) };
}
type W = Awaited<ReturnType<typeof world>>;

const arrive = (w: W, qr: string, outcome = 'POINTS_AND_CASH', id = uuid()) =>
  api().post('/v1/scanner/rewards').set(bearer(w.gate.token)).send({ client_event_id: id, qr, outcome, ...trip() });
const scan = async (w: W, qr: string, token = w.cook.token) => api().post('/v1/scanner/kitchen/scan').set(bearer(token)).send({ qr });
const redeem = (w: W, qr: string, lines: { item_id: string; qty: number }[], more: object = {}, token = w.cook.token) =>
  api().post('/v1/scanner/kitchen/redeem').set(bearer(token)).send({ client_event_id: uuid(), qr, lines, ...more });
const wallet = async (w: W) => {
  const r = (await api().get('/v1/driver/food').set(bearer(w.driver.token))).body.wallet;
  return Object.fromEntries(r.kinds.map((k: any) => [k.code, k.available]));
};
const clean = async () => expect(await tx((c) => reconcile(c))).toEqual([]);

describe('food wallet', () => {
  let w: W;
  beforeEach(async () => { await resetDb({ cooldownMinutes: 60 }); w = await world(); });

  it('a visit gives the meal of its vehicle, and the kitchen hands it out after a scan', async () => {
    expect(await wallet(w)).toEqual({ SANDWICH: 0, WATER: 0, HOT: 0 });
    const g = await arrive(w, await w.driver.qr());
    expect(g.status, JSON.stringify(g.body)).toBe(201);
    expect(g.body.granted).toEqual({ points: 50, cash_minor: 20000 }); // points and cash as before
    expect(g.body.food).toEqual([{ kind_id: w.k.sandwich, name_ar: 'ساندويتش', qty: 1 }, { kind_id: w.k.water, name_ar: 'مياه', qty: 1 }, { kind_id: w.k.hot, name_ar: 'مشروب ساخن', qty: 1 }]);
    expect(await wallet(w)).toEqual({ SANDWICH: 1, WATER: 1, HOT: 1 });
    const note = (await api().get('/v1/driver/notifications').set(bearer(w.driver.token))).body;
    expect(JSON.stringify(note)).toContain('ساندويتش 1، مياه 1، مشروب ساخن 1');

    const qr = await w.driver.qr();
    const s = await scan(w, qr);
    expect(s.status, JSON.stringify(s.body)).toBe(200);
    expect(s.body.person).toMatchObject({ driver_id: w.driver.id, member_type: 'driver' });
    expect(s.body.cashier_extra_left).toBe(30);
    const hot = s.body.wallet.kinds.find((k: any) => k.code === 'HOT');
    expect(hot).toMatchObject({ available: 1, extra_max: 2, extra_used: 0 });
    expect(hot.items.map((i: any) => i.name_ar).sort()).toEqual(['شاي', 'قوة تركي'].sort());

    // Turkish coffee is handed out from "hot drink".
    const r = await redeem(w, qr, [{ item_id: w.items.sandwich, qty: 1 }, { item_id: w.items.coffee, qty: 1 }]);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ pay_asset: 'FOOD', total: 2, cashier_name: 'كاشير المطبخ', receipt_no: 1001 });
    expect(r.body.items).toEqual(expect.arrayContaining([expect.objectContaining({ name_snapshot: 'قوة تركي', qty: 1, extra_qty: 0 })]));
    expect(await wallet(w)).toEqual({ SANDWICH: 0, WATER: 1, HOT: 0 });
    // A second time: what is left, with the same code within the cashier's 10 minutes.
    expect((await redeem(w, qr, [{ item_id: w.items.water, qty: 1 }])).status).toBe(201);
    expect(await wallet(w)).toEqual({ SANDWICH: 0, WATER: 0, HOT: 0 });
    // Nothing above the balance without an extra.
    const none = await redeem(w, qr, [{ item_id: w.items.tea, qty: 1 }]);
    expect(none.body).toMatchObject({ code: 'FOOD_INSUFFICIENT', short: [{ kind: 'مشروب ساخن', extra: 1 }] });
    // Points still add up, but nothing touched them; the kitchen list shows the food receipts.
    expect((await api().get('/v1/driver/wallet').set(bearer(w.driver.token))).body).toMatchObject({ points: 50, cash_minor: 20000 });
    expect((await api().get('/v1/scanner/kitchen/sales').set(bearer(w.cook.token))).body[1]).toMatchObject({ pay_asset: 'FOOD', total: 2, extra_units: 0 });
    expect((await api().get('/v1/admin/audit-logs?action=food.redeem').set(bearer(w.boss.token))).body.items).toHaveLength(2);
    await clean();
  });

  it('no food when the visit gives nothing, during the cooldown, or for a vehicle without a meal', async () => {
    expect((await arrive(w, await w.driver.qr(), 'NONE')).status).toBe(201);
    expect(await wallet(w)).toEqual({ SANDWICH: 0, WATER: 0, HOT: 0 });
    expect((await arrive(w, await w.driver.qr())).status).toBe(201);
    expect((await arrive(w, await w.driver.qr())).body.code).toBe('COOLDOWN_ACTIVE');
    expect(await wallet(w)).toEqual({ SANDWICH: 1, WATER: 1, HOT: 1 });

    // Setting a quantity to 0 removes it.
    await allow(w.boss.token, w.vehicle, [{ food_kind_id: w.k.sandwich, qty: 0 }, { food_kind_id: w.k.water, qty: 2 }, { food_kind_id: w.k.hot, qty: 0 }]);
    expect((await api().get('/v1/admin/food').set(bearer(w.boss.token))).body.allowances).toEqual([{ vehicle_class_id: w.vehicle, food_kind_id: w.k.water, qty: 2 }]);
    const d2 = await makeDriver(w.boss.token);
    await arrive(w, await d2.qr());
    const r = (await api().get('/v1/driver/food').set(bearer(d2.token))).body.wallet.kinds;
    expect(Object.fromEntries(r.map((k: any) => [k.code, k.available]))).toEqual({ SANDWICH: 0, WATER: 2, HOT: 0 });
  });

  it('companions get the meal of their type', async () => {
    const rows = (await api().get('/v1/admin/vehicle-classes').set(bearer(w.boss.token))).body;
    const security = rows.find((r: any) => r.member_type === 'security').id;
    await allow(w.boss.token, security, [{ food_kind_id: w.k.sandwich, qty: 2 }]);
    const guard = await makeCompanion(w.boss.token, 'security');
    const g = await api().post('/v1/scanner/rewards').set(bearer(w.gate.token)).send({ client_event_id: uuid(), qr: await guard.qr(), outcome: 'POINTS' });
    expect(g.status, JSON.stringify(g.body)).toBe(201);
    expect(g.body.granted.points).toBe(0); // no points set for the type: food alone still counts as the visit
    expect(g.body.food).toEqual([{ kind_id: w.k.sandwich, name_ar: 'ساندويتش', qty: 2 }]);
    const again = await api().post('/v1/scanner/rewards').set(bearer(w.gate.token)).send({ client_event_id: uuid(), qr: await guard.qr(), outcome: 'POINTS' });
    expect(again.body.code).toBe('COOLDOWN_ACTIVE');
  });

  it('extras: a reason, a valid visit, the kind limit per visit and the cashier daily limit', async () => {
    const qr0 = await w.driver.qr();
    expect((await scan(w, qr0)).status).toBe(200);
    // No visit yet: nothing extra without the administration.
    expect((await redeem(w, qr0, [{ item_id: w.items.tea, qty: 1 }], { allow_extra: true, reason: 'ضيف' })).body.code).toBe('FOOD_NO_VISIT');

    await arrive(w, await w.driver.qr());
    const qr = await w.driver.qr();
    await scan(w, qr);
    const tea3 = [{ item_id: w.items.tea, qty: 3 }]; // 1 from the meal + 2 extra (extra_max 2)
    expect((await redeem(w, qr, tea3, { allow_extra: true })).body).toMatchObject({ code: 'VALIDATION_FAILED', field: 'reason' });
    const r = await redeem(w, qr, tea3, { allow_extra: true, reason: 'رحلة طويلة' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.items).toEqual([expect.objectContaining({ name_snapshot: 'شاي', qty: 3, extra_qty: 2 })]);
    // The kind's limit for this visit is used up.
    expect((await redeem(w, qr, [{ item_id: w.items.coffee, qty: 1 }], { allow_extra: true, reason: 'مرة أخرى' })).body)
      .toMatchObject({ code: 'FOOD_EXTRA_LIMIT', over: [{ kind: 'مشروب ساخن', allowed: 0, asked: 1 }] });
    expect((await scan(w, await w.driver.qr())).body.wallet.kinds.find((k: any) => k.code === 'HOT')).toMatchObject({ available: 0, extra_used: 2 });
    expect((await api().get('/v1/admin/audit-logs?action=food.extra').set(bearer(w.boss.token))).body.items[0].about).toBeDefined();

    // Cashier daily limit.
    await setSettings({ cooldownMinutes: 60, kitchenDailyExtraCap: 3 });
    const d2 = await makeDriver(w.boss.token);
    await arrive(w, await d2.qr());
    const q2 = await d2.qr();
    await scan(w, q2);
    expect((await redeem(w, q2, [{ item_id: w.items.sandwich, qty: 3 }], { allow_extra: true, reason: 'جائع' })).body.code).toBe('FOOD_EXTRA_LIMIT'); // kind limit 1
    const left = (await scan(w, await d2.qr())).body.cashier_extra_left;
    expect(left).toBe(1);
    expect((await redeem(w, q2, [{ item_id: w.items.tea, qty: 3 }], { allow_extra: true, reason: 'جائع' })).body)
      .toMatchObject({ code: 'FOOD_EXTRA_LIMIT', cashier_left: 1, asked: 2 });
    expect(await wallet(w)).toEqual({ SANDWICH: 1, WATER: 1, HOT: 0 }); // refused tries changed nothing
    await clean();
  });

  it('the extra reason comes from the food list when the administration turns «أخرى» off', async () => {
    await api().post('/v1/admin/reasons').set(bearer(w.boss.token)).send({ context: 'food_extra', label_ar: 'رحلة طويلة' }).expect(201);
    await api().patch('/v1/admin/settings').set(bearer(w.boss.token)).send({ settings: { reasonOther: { food_extra: false } } }).expect(200);
    expect((await api().get('/v1/scanner/reasons/food_extra').set(bearer(w.cook.token))).body).toEqual({ options: ['رحلة طويلة'], allow_other: false });
    await arrive(w, await w.driver.qr());
    const qr = await w.driver.qr();
    await scan(w, qr);
    const tea2 = [{ item_id: w.items.tea, qty: 2 }];
    expect((await redeem(w, qr, tea2, { allow_extra: true, reason: 'ضيف عزيز' })).body.code).toBe('REASON_NOT_ALLOWED');
    const ask = (reason: string) => api().post('/v1/scanner/kitchen/extra-requests').set(bearer(w.cook.token))
      .send({ client_key: uuid(), qr, lines: [{ item_id: w.items.sandwich, qty: 5 }], reason });
    expect((await ask('ضيف عزيز')).body.code).toBe('REASON_NOT_ALLOWED');
    expect((await redeem(w, qr, tea2, { allow_extra: true, reason: 'رحلة طويلة' })).status).toBe(201);
    expect((await ask('رحلة طويلة')).status).toBe(201);
  });

  it('above the limits the administration decides; approval hands it out once and tells the cashier', async () => {
    await arrive(w, await w.driver.qr());
    const qr = await w.driver.qr();
    await scan(w, qr);
    const key = uuid();
    const ask = (body: object = {}) => api().post('/v1/scanner/kitchen/extra-requests').set(bearer(w.cook.token))
      .send({ client_key: key, qr, lines: [{ item_id: w.items.sandwich, qty: 3 }], reason: 'وفد كبير', ...body });
    expect((await ask({ lines: [{ item_id: w.items.sandwich, qty: 1 }], client_key: uuid() })).body.code).toBe('VALIDATION_FAILED'); // the meal covers it
    const r = await ask();
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect((await ask()).body.id).toBe(r.body.id); // retry = same request
    const admins = await owner.query(`SELECT kind, body FROM notifications WHERE user_id = $1 AND kind = 'food_extra.pending'`, [w.boss.id]);
    expect(admins.rows[0].body).toContain('سندوتش × 3');
    expect((await api().get('/v1/admin/reports/summary').set(bearer(w.boss.token))).body.pending.food_requests).toBe(1);

    const list = (await api().get('/v1/admin/food-requests?status=pending').set(bearer(w.boss.token))).body;
    expect(list[0]).toMatchObject({ id: r.body.id, cashier_name: 'كاشير المطبخ', lines_text: 'سندوتش × 3', balance_text: 'ساندويتش 1، مياه 1، مشروب ساخن 1', reason: 'وفد كبير' });
    // Two admins approving at the same time: handed out once.
    const both = await Promise.all([1, 2].map(() => api().post(`/v1/admin/food-requests/${r.body.id}/approve`).set(bearer(w.boss.token)).send({})));
    expect(both.map((x) => x.status).sort()).toEqual([200, 409]);
    expect(await wallet(w)).toMatchObject({ SANDWICH: 0 });
    const mine = (await api().get('/v1/scanner/kitchen/extra-requests').set(bearer(w.cook.token))).body;
    expect(mine[0]).toMatchObject({ status: 'approved', lines_text: 'سندوتش × 3' });
    expect(mine[0].receipt_no).toBeGreaterThan(1000);
    const told = await owner.query(`SELECT title FROM notifications WHERE user_id = $1 AND kind = 'food_extra.approved'`, [w.cook.id]);
    expect(told.rows[0].title).toContain('وافقت الإدارة');
    // Approved extras do not use the cashier's own daily limit.
    expect((await scan(w, await w.driver.qr())).body.cashier_extra_left).toBe(30);

    const r2 = await ask({ client_key: uuid(), lines: [{ item_id: w.items.water, qty: 4 }] });
    await api().post(`/v1/admin/food-requests/${r2.body.id}/reject`).set(bearer(w.boss.token)).send({ reason: 'كثير' }).expect(200);
    expect((await owner.query(`SELECT body FROM notifications WHERE user_id = $1 AND kind = 'food_extra.rejected'`, [w.cook.id])).rows[0].body).toContain('كثير');
    expect(await wallet(w)).toMatchObject({ WATER: 1 });

    // An old request cannot be approved.
    const r3 = await ask({ client_key: uuid(), lines: [{ item_id: w.items.water, qty: 3 }] });
    await owner.query(`UPDATE food_extra_requests SET expires_at = now() - interval '1 minute' WHERE id = $1`, [r3.body.id]);
    expect((await api().post(`/v1/admin/food-requests/${r3.body.id}/approve`).set(bearer(w.boss.token)).send({})).body.code).toBe('INVALID_STATE');
    await clean();
  });

  it('the meal ends after its hours, also when the visit is synced late', async () => {
    await arrive(w, await w.driver.qr());
    await owner.query(`UPDATE food_lots SET expires_at = now() - interval '1 second'`);
    expect(await wallet(w)).toEqual({ SANDWICH: 0, WATER: 0, HOT: 0 }); // ended even before the worker runs
    expect(await tx((c) => expireFood(c))).toBe(3);
    expect(await tx((c) => expireFood(c))).toBe(0);
    const h = (await api().get('/v1/driver/food/history').set(bearer(w.driver.token))).body;
    expect(h.filter((e: any) => e.reason === 'expire')).toHaveLength(3);
    await clean();

    // Synced after its time is over (here: valid 0 hours): given and ended at once.
    await setSettings({ cooldownMinutes: 60, foodValidHours: 0 });
    const d2 = await makeDriver(w.boss.token);
    // Approved before the offline scan (the server checks the account as it was at that time).
    await owner.query(`UPDATE user_status_events SET at = at - interval '1 day' WHERE user_id = $1`, [d2.id]);
    await owner.query(`UPDATE driver_devices SET approved_at = approved_at - interval '1 day' WHERE user_id = $1`, [d2.id]);
    const at = Date.now() - 60_000;
    const sync = await api().post('/v1/sync/events').set(bearer(w.gate.token)).send({ events: [{
      client_event_id: uuid(), type: 'REWARD', device_id: w.gate.deviceId, scanner_member_id: w.gate.id, occurred_at: new Date(at).toISOString(),
      driver_proof: { qr: await d2.qr(at / 1000) }, payload: { outcome: 'POINTS', ...trip() },
    }] });
    expect(sync.body.summary, JSON.stringify(sync.body)).toEqual({ accepted: 1, flagged: 0, retry: 0 });
    const h2 = (await api().get('/v1/driver/food/history').set(bearer(d2.token))).body;
    expect(h2.map((e: any) => e.reason).sort()).toEqual(['expire', 'expire', 'expire', 'grant', 'grant', 'grant']);
    await clean();
  });

  it('only the kitchen, only the person scanned, and each person sees only their own food', async () => {
    await arrive(w, await w.driver.qr());
    expect((await scan(w, await w.driver.qr(), w.gate.token)).status).toBe(403);
    const qr = await w.driver.qr();
    await scan(w, qr);
    const other = await kitchen(w.boss.token, 'مطبخ 2');
    expect((await scan(w, qr, other.token)).body.code).toBe('QR_REPLAYED');
    expect((await redeem(w, qr, [{ item_id: w.items.water, qty: 1 }], {}, other.token)).body.code).toBe('QR_REPLAYED');
    // A retry with the same id hands out once.
    const id = uuid();
    const a = await redeem(w, qr, [{ item_id: w.items.water, qty: 1 }], { client_event_id: id });
    const b = await redeem(w, qr, [{ item_id: w.items.water, qty: 1 }], { client_event_id: id });
    expect([a.status, b.status]).toEqual([201, 200]);
    expect(b.body.order_id).toBe(a.body.order_id);
    expect(await wallet(w)).toMatchObject({ WATER: 0 });
    // An item not linked to a kind is not handed out.
    const cola = await makeItem(w.boss.token, 20, null, 'كولا');
    expect((await redeem(w, qr, [{ item_id: cola, qty: 1 }])).body.code).toBe('ITEM_UNAVAILABLE');

    const d2 = await makeDriver(w.boss.token);
    expect((await api().get('/v1/driver/food').set(bearer(d2.token))).body.wallet.kinds.every((k: any) => k.available === 0)).toBe(true);
    expect((await api().get(`/v1/admin/drivers/${w.driver.id}/food`).set(bearer(w.boss.token))).body.wallet.kinds.find((k: any) => k.code === 'SANDWICH').available).toBe(1);
    expect((await api().get('/v1/scanner/kitchen/extra-requests').set(bearer(w.gate.token))).status).toBe(403);
  });

  it('the administration corrects the food balance with a reason', async () => {
    const adj = (qty: number, reason = 'تعويض عن نقص') => api().post(`/v1/admin/drivers/${w.driver.id}/food-adjust`).set(bearer(w.boss.token)).send({ food_kind_id: w.k.water, qty, reason });
    expect((await adj(2)).status).toBe(200);
    expect(await wallet(w)).toMatchObject({ WATER: 2 });
    expect((await adj(-3)).body.code).toBe('FOOD_INSUFFICIENT');
    expect((await adj(-1)).status).toBe(200);
    expect(await wallet(w)).toMatchObject({ WATER: 1 });
    expect((await adj(1, 'x')).status).toBe(400);
    expect((await api().get('/v1/admin/audit-logs?action=food.adjust').set(bearer(w.boss.token))).body.items).toHaveLength(2);
    await clean();
  });
});

describe('points spending switch', () => {
  beforeEach(() => resetDb({ pointsSpendingEnabled: false }));

  it('points still add up but buy nothing, at the kitchen, the gate, or offline; turning it on brings it back', async () => {
    const boss: Admin = await makeAdmin();
    await makeVehicleClass(boss.token, 50, 0);
    const driver = await makeDriver(boss.token);
    await api().post(`/v1/admin/drivers/${driver.id}/grants`).set(bearer(boss.token)).set('Idempotency-Key', uuid()).send({ asset: 'POINTS', amount: 100 }).expect(201);
    const tea = await makeItem(boss.token, 10, 500);
    const cook = await kitchen(boss.token);
    const gate = await makeScanner(boss.token, 'البوابة');
    const sale = async () => api().post('/v1/scanner/kitchen/sales').set(bearer(cook.token))
      .send({ client_event_id: uuid(), qr: await driver.qr(), items: [{ item_id: tea, qty: 1 }], expected_total: 10 });
    expect((await sale()).body.code).toBe('POINTS_SPENDING_OFF');
    const gateSale = async (pay_asset: string) => api().post('/v1/scanner/orders').set(bearer(gate.token))
      .send({ client_event_id: uuid(), qr: await driver.qr(), items: [{ item_id: tea, qty: 1 }], pay_asset });
    expect((await gateSale('POINTS')).body.code).toBe('POINTS_SPENDING_OFF');
    await api().post(`/v1/admin/drivers/${driver.id}/grants`).set(bearer(boss.token)).set('Idempotency-Key', uuid()).send({ asset: 'EGP', amount: 1000 }).expect(201);
    expect((await gateSale('EGP')).status).toBe(201); // cash purchases are not affected
    const sync = await api().post('/v1/sync/events').set(bearer(cook.token)).send({ events: [{
      client_event_id: uuid(), type: 'PURCHASE', device_id: cook.deviceId, scanner_member_id: cook.id, occurred_at: new Date().toISOString(),
      driver_proof: { qr: await driver.qr() }, payload: { items: [{ item_id: tea, qty: 1 }], pay_asset: 'POINTS' },
    }] });
    expect(sync.body.results[0]).toMatchObject({ status: 'flagged', reason_code: 'POINTS_SPENDING_OFF' });
    expect((await api().get('/v1/driver/food').set(bearer(driver.token))).body.points_spending).toBe(false);
    expect((await api().get('/v1/driver/wallet').set(bearer(driver.token))).body.points).toBe(100);

    await api().patch('/v1/admin/settings').set(bearer(boss.token)).send({ settings: { pointsSpendingEnabled: true } }).expect(200);
    expect((await sale()).status).toBe(201);
    expect((await api().get('/v1/driver/wallet').set(bearer(driver.token))).body.points).toBe(90);
  });
});

describe('tips list sets the meal', () => {
  beforeEach(() => resetDb());

  it('kinds, items and 1+1+1 for every listed vehicle and companion type; runs twice without change', async () => {
    const boss = await makeAdmin();
    await makeItem(boss.token, 30, null, 'سندوتش');
    await makeItem(boss.token, 15, null, 'كوباية شاي');
    await makeItem(boss.token, 15, null, 'قوة تركي');
    await makeItem(boss.token, 5, null, 'مياه 1 لتر');
    await makeVehicleClass(boss.token, 90, 0, 'MMM'); // a vehicle not in the list keeps no meal
    const preview = await tx(async (c) => { const r = await loadPriceList(c); throw Object.assign(new Error('rollback'), { r }); }).catch((e) => e.r);
    expect(preview.changes).toEqual(expect.arrayContaining(['بند طعام جديد: ساندويتش', 'وجبة الزيارة: أمن = ساندويتش 1، مياه 1 لتر 1، مشروب ساخن 1']));
    expect((await owner.query(`SELECT count(*)::int AS n FROM food_kinds`)).rows[0].n).toBe(0); // preview changed nothing

    await tx((c) => loadPriceList(c));
    const setup = (await api().get('/v1/admin/food').set(bearer(boss.token))).body;
    expect(setup.kinds.map((k: any) => k.code)).toEqual(['SANDWICH', 'WATER', 'HOT']);
    const classes = (await api().get('/v1/admin/vehicle-classes').set(bearer(boss.token))).body;
    const meal = (code: string) => setup.allowances.filter((a: any) => a.vehicle_class_id === classes.find((v: any) => v.code === code).id).length;
    for (const code of ['BUS', 'COASTER', 'HIACE', 'LIMOUSINE', 'H1', 'JEEP', 'SECURITY', 'PHOTOGRAPHER', 'TRIP_LEADER']) expect(meal(code), code).toBe(3);
    expect(meal('MMM')).toBe(0);
    const items = (await api().get('/v1/admin/catalog-items').set(bearer(boss.token))).body;
    const kindOf = (name: string) => setup.kinds.find((k: any) => k.id === items.find((i: any) => i.name_ar === name).food_kind_id)?.code;
    expect([kindOf('سندوتش'), kindOf('كوباية شاي'), kindOf('قوة تركي'), kindOf('مياه 1 لتر')]).toEqual(['SANDWICH', 'HOT', 'HOT', 'WATER']);

    expect((await tx((c) => loadPriceList(c))).changes).toEqual([]);
  });
});
