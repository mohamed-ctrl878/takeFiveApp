import { beforeEach, describe, expect, it } from 'vitest';
import { owner as db } from './helpers.js';
import { api, bearer, makeAdmin, makeDriver, makeItem, makeScanner, makeVehicleClass, resetDb, trip, uuid } from './helpers.js';

type Admin = Awaited<ReturnType<typeof makeAdmin>>;
type Cashier = Awaited<ReturnType<typeof makeScanner>>;

const station = async (boss: Admin, name: string, s: 'gate' | 'food' | 'drinks') => {
  const c = await makeScanner(boss.token, name);
  if (s !== 'gate') await api().patch(`/v1/admin/staff/${c.id}`).set(bearer(boss.token)).send({ station: s }).expect(200);
  return c;
};
const report = (who: Cashier, body: object, key = uuid()) => api().post('/v1/scanner/reports').set(bearer(who.token)).send({ client_key: key, ...body });
const decide = (boss: Admin, id: string, action: 'approve' | 'reject', note?: string) =>
  api().post(`/v1/admin/staff-reports/${id}/${action}`).set(bearer(boss.token)).send(note ? { note } : {});
const material = async (boss: Admin, body: object) => (await api().post('/v1/admin/stock-materials').set(bearer(boss.token)).send(body).expect(201)).body.id as string;
const notes = async (userId: string) => (await db.query(`SELECT kind, title, body FROM notifications WHERE user_id = $1`, [userId])).rows;
const form = async (who: Cashier) => (await api().get('/v1/scanner/reports/form').set(bearer(who.token))).body;

describe('gate cashier: cash received from the administration, handed back, paid to drivers', () => {
  let boss: Admin; let gate: Cashier;
  beforeEach(async () => { await resetDb(); boss = await makeAdmin(); await makeVehicleClass(boss.token); gate = await station(boss, 'أحمد', 'gate'); });

  it('counts only after approval, and pays out are taken from it', async () => {
    const r = await report(gate, { kind: 'cash_in', amount_minor: 500000, note: 'عهدة الصباح' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ kind: 'cash_in', status: 'pending', amount_minor: 500000, scanner_name: 'أحمد', ref: expect.any(Number) });
    expect((await form(gate)).cash).toMatchObject({ balance_minor: 0, pending_in_minor: 500000 });
    // The administration sees it to review, with a count in the menu and a notification.
    expect((await api().get('/v1/admin/reports/summary').set(bearer(boss.token))).body.pending.staff_reports).toBe(1);
    expect(JSON.stringify((await notes(boss.id)))).toContain('استلام نقدية من الإدارة');

    // A cashier cannot approve; an admin approves once.
    expect((await api().post(`/v1/admin/staff-reports/${r.body.id}/approve`).set(bearer(gate.token)).send({})).status).toBe(403);
    const both = await Promise.all([1, 2].map(() => decide(boss, r.body.id, 'approve')));
    expect(both.map((x) => x.status).sort()).toEqual([200, 409]);
    expect((await form(gate)).cash).toMatchObject({ received_minor: 500000, balance_minor: 500000, pending_in_minor: 0 });

    // A cash withdrawal paid at the counter leaves the drawer; one by bank transfer does not.
    const driver = await makeDriver(boss.token);
    await api().post(`/v1/admin/drivers/${driver.id}/grants`).set(bearer(boss.token)).set('Idempotency-Key', uuid()).send({ asset: 'EGP', amount: 50000 }).expect(201);
    for (const method of ['cash', 'instapay']) {
      const qr = await driver.qr();
      await api().post('/v1/scanner/scan').set(bearer(gate.token)).send({ qr }).expect(200);
      await api().post('/v1/scanner/cash-outs').set(bearer(gate.token)).send({ client_event_id: uuid(), qr, amount_minor: 10000, method }).expect(201);
    }
    const f = await form(gate);
    expect(f.cash).toMatchObject({ received_minor: 500000, paid_cash_minor: 10000, balance_minor: 490000 });
    expect(f.movements.map((m: any) => [m.kind, m.delta_minor, m.balance_minor])).toEqual([['paid_cash', -10000, 490000], ['cash_in', 500000, 500000]]);

    // Handing back more than is held is refused; within it, it waits for approval.
    const big = await report(gate, { kind: 'cash_out', amount_minor: 490001 });
    expect(big.status).toBe(400);
    expect(big.body).toMatchObject({ available_minor: 490000 });
    const back = await report(gate, { kind: 'cash_out', amount_minor: 400000 });
    expect(back.status).toBe(201);
    expect((await report(gate, { kind: 'cash_out', amount_minor: 100000 })).status).toBe(400); // the pending one is reserved
    await decide(boss, back.body.id, 'approve').then((x) => expect(x.status).toBe(200));

    // Period summary for the administration, and the cashier's movements.
    const sum = (await api().get('/v1/admin/staff-reports/cash').set(bearer(boss.token))).body;
    expect(sum.cashiers).toEqual([expect.objectContaining({
      name: 'أحمد', opening_minor: 0, received_minor: 500000, returned_minor: 400000, paid_cash_minor: 10000, paid_count: 1, closing_minor: 90000, pending: 0,
    })]);
    const tomorrow = new Date(Date.now() + 2 * 86400_000).toISOString().slice(0, 10);
    const later = (await api().get(`/v1/admin/staff-reports/cash?from=${tomorrow}&scanner_id=${gate.id}`).set(bearer(boss.token))).body;
    expect(later.cashiers[0]).toMatchObject({ opening_minor: 90000, received_minor: 0, closing_minor: 90000 });
    expect(later.movements).toEqual([]);
    const now = (await api().get(`/v1/admin/staff-reports/cash?scanner_id=${gate.id}`).set(bearer(boss.token))).body;
    expect(now.movements.map((m: any) => m.balance_minor)).toEqual([90000, 490000, 500000]);
  });

  it('a rejection needs a reason, tells the cashier, and the report never changes again', async () => {
    const r = await report(gate, { kind: 'cash_in', amount_minor: 100000 });
    expect((await decide(boss, r.body.id, 'reject')).status).toBe(400);
    const x = await decide(boss, r.body.id, 'reject', 'المبلغ 900 وليس 1000');
    expect(x.body).toMatchObject({ status: 'rejected', decision_note: 'المبلغ 900 وليس 1000', decided_by_name: expect.any(String) });
    expect((await decide(boss, r.body.id, 'approve')).status).toBe(409);
    expect((await form(gate)).cash.balance_minor).toBe(0);
    const n = JSON.stringify(await notes(gate.id));
    expect(n).toContain('رفضت الإدارة');
    expect(n).toContain('المبلغ 900 وليس 1000');
    // Not even the database owner's app role can edit or delete it.
    await expect(db.query(`UPDATE staff_reports SET amount_minor = 1 WHERE id = $1`, [r.body.id])).rejects.toThrow(/already rejected/);
    await expect(db.query(`DELETE FROM staff_reports WHERE id = $1`, [r.body.id])).rejects.toThrow(/never deleted/);
    const log = (await api().get('/v1/admin/audit-logs?entity_type=staff_report').set(bearer(boss.token))).body.items;
    expect(log.map((l: any) => l.action)).toEqual(['staff_report.reject', 'staff_report.cash_in']);
  });

  it('sent twice is recorded once; a gate cashier cannot report materials', async () => {
    const key = uuid();
    const a = await report(gate, { kind: 'cash_in', amount_minor: 1000 }, key);
    const b = await report(gate, { kind: 'cash_in', amount_minor: 1000 }, key);
    expect([a.status, b.status]).toEqual([201, 200]);
    expect(b.body.id).toBe(a.body.id);
    expect((await report(gate, { kind: 'stock_in', lines: [] })).status).toBe(403);
    expect((await report(gate, { kind: 'cash_in' })).status).toBe(400);
  });
});

describe('food and drinks counters', () => {
  let boss: Admin; let food: Cashier; let drinks: Cashier;
  let m: { bread: string; cheese: string; sugar: string; tea: string; water: string };
  beforeEach(async () => {
    await resetDb(); boss = await makeAdmin();
    food = await station(boss, 'مطبخ', 'food'); drinks = await station(boss, 'مشروبات', 'drinks');
    m = {
      bread: await material(boss, { name_ar: 'عيش', station: 'food', measure: 'count', unit_ar: 'رغيف' }),
      cheese: await material(boss, { name_ar: 'جبن', station: 'food', measure: 'weight' }),
      sugar: await material(boss, { name_ar: 'سكر', station: 'drinks', measure: 'weight' }),
      tea: await material(boss, { name_ar: 'شاي', station: 'drinks', measure: 'weight' }),
      water: await material(boss, { name_ar: 'مياه 1 لتر', station: 'drinks', measure: 'count', unit_ar: 'زجاجة' }),
    };
  });

  it('each counter sees and reports its own materials; counts are whole, weights to the gram', async () => {
    expect((await form(drinks)).materials.map((x: any) => x.name_ar).sort()).toEqual(['سكر', 'شاي', 'مياه 1 لتر'].sort());
    expect((await form(food)).materials.map((x: any) => [x.name_ar, x.measure, x.unit_ar])).toEqual(expect.arrayContaining([['عيش', 'count', 'رغيف'], ['جبن', 'weight', 'كجم']]));
    expect((await report(food, { kind: 'stock_in', lines: [{ material_id: m.sugar, qty: 1 }] })).status).toBe(400); // drinks material
    expect((await report(food, { kind: 'stock_in', lines: [{ material_id: m.bread, qty: 1.5 }] })).status).toBe(400);
    expect((await report(food, { kind: 'stock_in', lines: [{ material_id: m.cheese, qty: 1.2345 }] })).status).toBe(400);
    expect((await report(food, { kind: 'cash_in', amount_minor: 100 })).status).toBe(403);
    const ok = await report(food, { kind: 'stock_in', lines: [{ material_id: m.bread, qty: 40 }, { material_id: m.cheese, qty: 2.5 }] });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.lines).toEqual([expect.objectContaining({ name_ar: 'جبن', qty: 2.5 }), expect.objectContaining({ name_ar: 'عيش', qty: 40, unit_ar: 'رغيف' })]);
    // A count must list every material of the counter.
    const part = await report(drinks, { kind: 'stock_count', lines: [{ material_id: m.sugar, qty: 1 }] });
    expect(part.status).toBe(400);
    expect(part.body.missing.sort()).toEqual(['شاي', 'مياه 1 لتر'].sort());
  });

  it('use between two counts, compared with what was handed out', async () => {
    // Water is handed out from the drinks counter; the material is linked to that kind.
    await makeVehicleClass(boss.token, 50, 20000, 'BUS');
    const kind = (await api().post('/v1/admin/food/kinds').set(bearer(boss.token)).send({ code: 'WATER', name_ar: 'مياه', station: 'drinks' }).expect(201)).body.id;
    await api().patch(`/v1/admin/stock-materials/${m.water}`).set(bearer(boss.token)).send({ food_kind_id: kind }).expect(200);
    const all = (sugar: number, tea: number, water: number) => [{ material_id: m.sugar, qty: sugar }, { material_id: m.tea, qty: tea }, { material_id: m.water, qty: water }];
    const ok = async (r: Promise<any>) => { const x = await r; expect(x.status, JSON.stringify(x.body)).toBe(201); await decide(boss, x.body.id, 'approve').then((d) => expect(d.status).toBe(200)); return x.body; };

    await ok(report(drinks, { kind: 'stock_count', lines: all(2, 0.5, 10) }));
    await ok(report(drinks, { kind: 'stock_in', lines: [{ material_id: m.sugar, qty: 5 }, { material_id: m.water, qty: 24 }] }));
    const rejected = await report(drinks, { kind: 'stock_in', lines: [{ material_id: m.tea, qty: 99 }] });
    await decide(boss, rejected.body.id, 'reject', 'لم يُستلم');
    // Three waters handed out at the drinks counter in between (orders written directly: the kitchen flow has its own tests).
    const driver = await makeDriver(boss.token);
    const item = await makeItem(boss.token, 10, null, 'مياه 1 لتر');
    const o = await db.query(`INSERT INTO orders (driver_id, scanner_id, pay_asset, total, status, source, client_event_id, occurred_at, confirmed_at)
      VALUES ($1,$2,'FOOD',3,'paid','online',$3,now(),now()) RETURNING id`, [driver.id, drinks.id, uuid()]);
    await db.query(`INSERT INTO order_items (order_id, item_id, name_snapshot, qty, unit_price, line_total, food_kind_id) VALUES ($1,$2,'مياه',3,0,3,$3)`, [o.rows[0].id, item, kind]);
    await ok(report(drinks, { kind: 'stock_count', lines: all(5.25, 0.3, 30) }));

    const s = (await api().get('/v1/admin/staff-reports/stock?station=drinks').set(bearer(boss.token))).body.materials;
    const by = Object.fromEntries(s.map((x: any) => [x.name_ar, x]));
    expect(by['سكر']).toMatchObject({ received: 5, last_count: { qty: 5.25 }, use: { start_qty: 2, received: 5, end_qty: 5.25, used: 1.75, served: null } });
    expect(by['شاي'].use).toMatchObject({ start_qty: 0.5, received: 0, end_qty: 0.3, used: 0.2 }); // the rejected 99 kg does not count
    expect(by['مياه 1 لتر']).toMatchObject({ food_kind: 'مياه', use: { used: 4, served: 3 }, per_served: 1.333 });
    // The counter sees its last approved count.
    expect((await form(drinks)).materials.find((x: any) => x.name_ar === 'سكر').last_count.qty).toBe(5.25);

    // The log: filters by kind, status, counter and material, with counts.
    const log = (q: string) => api().get(`/v1/admin/staff-reports?${q}`).set(bearer(boss.token)).then((r) => r.body);
    expect((await log('station=drinks')).totals).toMatchObject({ total: 4, approved: 3, rejected: 1, pending: 0 });
    expect((await log('kind=stock_count')).items).toHaveLength(2);
    expect((await log(`material_id=${m.tea}&status=rejected`)).items[0]).toMatchObject({ decision_note: 'لم يُستلم', scanner_name: 'مشروبات' });
    expect((await log('station=food')).items).toEqual([]);
  });

  it('shift handover: the next cashier accepts what was left (approved by itself) or finds a difference (the administration is told)', async () => {
    const all = (sugar: number, tea: number, water: number) => [{ material_id: m.sugar, qty: sugar }, { material_id: m.tea, qty: tea }, { material_id: m.water, qty: water }];
    const pending = async () => (await api().get('/v1/admin/reports/summary').set(bearer(boss.token))).body.pending.staff_reports;
    const second = await station(boss, 'وردية المساء', 'drinks');
    const third = await station(boss, 'وردية الليل', 'drinks');

    // The morning cashier leaves the counter: it waits for the next cashier, not for the administration.
    const left = await report(drinks, { kind: 'stock_count', lines: all(2, 0.5, 10) });
    expect(left.status, JSON.stringify(left.body)).toBe(201);
    expect(await pending()).toBe(0);
    expect(await notes(boss.id)).toEqual([]);
    expect((await form(drinks)).handover).toBeNull(); // not offered to the one who left it
    const h = (await form(second)).handover;
    expect(h).toMatchObject({ id: left.body.id, scanner_name: 'مشروبات', lines: expect.arrayContaining([expect.objectContaining({ name_ar: 'سكر', qty: 2 })]) });
    expect((await api().get('/v1/scanner/reports/handover').set(bearer(second.token))).body.handover.id).toBe(left.body.id);

    // Accepted as it is: both approved by themselves, the morning cashier is told.
    const got = await report(second, { kind: 'shift_in', handover_id: h.id, lines: all(2, 0.5, 10) });
    expect(got.status, JSON.stringify(got.body)).toBe(201);
    expect(got.body).toMatchObject({ kind: 'shift_in', status: 'approved', auto_approved: true, mismatch: false, diff: [], handover: { ref: left.body.ref } });
    expect((await db.query(`SELECT status, auto_approved FROM staff_reports WHERE id = $1`, [left.body.id])).rows[0]).toEqual({ status: 'approved', auto_approved: true });
    expect((await notes(drinks.id)).map((n: any) => n.kind)).toContain('staff_report.received');
    expect(await pending()).toBe(0);
    expect((await form(second)).handover).toBeNull();
    // A receipt counts as a count for the use of materials.
    expect((await form(second)).materials.find((x: any) => x.name_ar === 'شاي').last_count.qty).toBe(0.5);

    // The evening cashier leaves; the night cashier finds less sugar and more water.
    const left2 = await report(second, { kind: 'stock_count', lines: all(1.5, 0.4, 8) });
    expect((await report(third, { kind: 'shift_in', handover_id: left.body.id, lines: all(1.5, 0.4, 8) })).status).toBe(409); // an older handover
    const diff = await report(third, { kind: 'shift_in', handover_id: left2.body.id, lines: all(1.25, 0.4, 9) });
    expect(diff.status, JSON.stringify(diff.body)).toBe(201);
    expect(diff.body).toMatchObject({ status: 'pending', mismatch: true, auto_approved: false });
    expect(diff.body.diff.map((d: any) => [d.name_ar, d.left, d.received, d.diff]).sort()).toEqual([['سكر', 1.5, 1.25, -0.25], ['مياه 1 لتر', 8, 9, 1]].sort());
    const urgent = (await notes(boss.id)).filter((n: any) => n.kind === 'staff_report.mismatch');
    expect(urgent).toHaveLength(1);
    expect(urgent[0].body).toContain('وردية المساء ← وردية الليل');
    expect(await pending()).toBe(2); // the receipt and the handover it received
    const log = (await api().get('/v1/admin/staff-reports?kind=mismatch').set(bearer(boss.token))).body;
    expect(log.items.map((x: any) => x.id)).toEqual([diff.body.id]);
    const handoverRow = (await api().get(`/v1/admin/staff-reports?kind=stock_count&status=pending`).set(bearer(boss.token))).body.items[0];
    expect(handoverRow.received_by).toMatchObject({ scanner_name: 'وردية الليل', mismatch: true });

    // Nothing left to receive now: a new count is a plain receipt for the administration.
    expect((await form(drinks)).handover).toBeNull();
    const fresh = await report(drinks, { kind: 'shift_in', lines: all(1, 1, 1) });
    expect(fresh.body).toMatchObject({ status: 'pending', mismatch: false, handover: null });
    expect((await report(drinks, { kind: 'stock_in', handover_id: left2.body.id, lines: [{ material_id: m.sugar, qty: 1 }] })).status).toBe(400);
    // A receipt is a full count too.
    expect((await report(third, { kind: 'shift_in', lines: [{ material_id: m.sugar, qty: 1 }] })).status).toBe(400);
  });

  it('a meal option needs no sale price, is not sold, and shows under its kind at the counter', async () => {
    const kind = (await api().post('/v1/admin/food/kinds').set(bearer(boss.token)).send({ code: 'SANDWICH', name_ar: 'ساندويتش', station: 'food' }).expect(201)).body.id;
    const add = (body: object) => api().post('/v1/admin/catalog-items').set(bearer(boss.token)).send({ category: 'مأكولات', ...body });
    expect((await add({ name_ar: 'بلا سعر' })).status).toBe(400);
    const beans = await add({ name_ar: 'ساندويتش فول', food_kind_id: kind });
    expect(beans.status, JSON.stringify(beans.body)).toBe(201);
    await add({ name_ar: 'ساندويتش بطاطس', food_kind_id: kind }).then((r) => expect(r.status).toBe(201));
    // Unlinking it without giving a price is refused.
    expect((await api().patch(`/v1/admin/catalog-items/${beans.body.id}`).set(bearer(boss.token)).send({ food_kind_id: null })).status).toBe(400);
    const gate = await station(boss, 'بوابة', 'gate');
    expect((await api().get('/v1/scanner/catalog').set(bearer(gate.token))).body.map((i: any) => i.name_ar)).not.toContain('ساندويتش فول');
    const k = (await api().get('/v1/admin/food').set(bearer(boss.token))).body.kinds.find((x: any) => x.id === kind);
    expect(k).toBeTruthy();
  });

  it('a counter hands out only its own kinds of the meal', async () => {
    const vehicle = await makeVehicleClass(boss.token, 50, 20000, 'BUS');
    const kind = async (code: string, st: string) => (await api().post('/v1/admin/food/kinds').set(bearer(boss.token)).send({ code, name_ar: code, station: st }).expect(201)).body.id;
    const k = { s: await kind('SANDWICH', 'food'), w: await kind('WATER', 'drinks') };
    const items = { s: await makeItem(boss.token, 10, null, 'سندوتش'), w: await makeItem(boss.token, 10, null, 'مياه') };
    await api().patch(`/v1/admin/catalog-items/${items.s}`).set(bearer(boss.token)).send({ food_kind_id: k.s }).expect(200);
    await api().patch(`/v1/admin/catalog-items/${items.w}`).set(bearer(boss.token)).send({ food_kind_id: k.w }).expect(200);
    await api().put(`/v1/admin/vehicle-classes/${vehicle}/food`).set(bearer(boss.token)).send({ items: [{ food_kind_id: k.s, qty: 1 }, { food_kind_id: k.w, qty: 1 }] }).expect(200);
    const gate = await station(boss, 'بوابة', 'gate');
    const driver = await makeDriver(boss.token);
    await api().post('/v1/scanner/rewards').set(bearer(gate.token)).send({ client_event_id: uuid(), qr: await driver.qr(), outcome: 'POINTS_AND_CASH', ...trip() }).expect(201);

    const qr1 = await driver.qr();
    const seen = (await api().post('/v1/scanner/kitchen/scan').set(bearer(food.token)).send({ qr: qr1 })).body;
    expect(seen.wallet.kinds.map((x: any) => [x.code, x.available])).toEqual([['SANDWICH', 1]]);
    const wrong = await api().post('/v1/scanner/kitchen/redeem').set(bearer(food.token)).send({ client_event_id: uuid(), qr: qr1, lines: [{ item_id: items.w, qty: 1 }] });
    expect(wrong.status).toBe(422);
    expect(wrong.body).toMatchObject({ code: 'ITEM_UNAVAILABLE', station: 'drinks' });
    await api().post('/v1/scanner/kitchen/redeem').set(bearer(food.token)).send({ client_event_id: uuid(), qr: qr1, lines: [{ item_id: items.s, qty: 1 }] }).expect(201);

    const qr2 = await driver.qr();
    const d = (await api().post('/v1/scanner/kitchen/scan').set(bearer(drinks.token)).send({ qr: qr2 })).body;
    expect(d.wallet.kinds.map((x: any) => [x.code, x.available])).toEqual([['WATER', 1]]);
    await api().post('/v1/scanner/kitchen/redeem').set(bearer(drinks.token)).send({ client_event_id: uuid(), qr: qr2, lines: [{ item_id: items.w, qty: 1 }] }).expect(201);
    // Gate routes stay closed to both counters.
    expect((await api().post('/v1/scanner/scan').set(bearer(drinks.token)).send({ qr: await driver.qr() })).status).toBe(403);
  });

  it('the old "kitchen" station still works and means food', async () => {
    const s = await makeScanner(boss.token, 'قديم');
    const r = await api().patch(`/v1/admin/staff/${s.id}`).set(bearer(boss.token)).send({ station: 'kitchen' });
    expect(r.body.station).toBe('food');
  });
});
