import { beforeEach, describe, expect, it } from 'vitest';
import { api, bearer, makeAdmin, makeCompanion, makeDriver, makeItem, makeScanner, makeVehicleClass, owner as db, resetDb, trip, uuid } from './helpers.js';

/**
 * Gate modes per branch: «الجداول» (the tables, as before) or «يدوي»: alone = the vehicle's meal only; with passengers =
 * the points and cash the cashier typed, up to the branch's most for one visit, without approval.
 */
async function world() {
  await resetDb({ cooldownMinutes: 0 });
  const boss = await makeAdmin();
  const bus = await makeVehicleClass(boss.token, 30, 100_00, 'BUS');
  const main = (await api().get('/v1/admin/branches').set(bearer(boss.token))).body[0];
  const tor = (await api().post('/v1/admin/branches').set(bearer(boss.token)).send({ name_ar: 'فرع الطور' })).body;
  const hot = (await api().post('/v1/admin/food/kinds').set(bearer(boss.token)).send({ code: 'HOT', name_ar: 'مشروب ساخن', extra_max: 0, sort: 1 }).expect(201)).body.id;
  const tea = await makeItem(boss.token, 10, null, 'شاي');
  await api().patch(`/v1/admin/catalog-items/${tea}`).set(bearer(boss.token)).send({ food_kind_id: hot }).expect(200);
  await api().put(`/v1/admin/vehicle-classes/${bus}/food`).set(bearer(boss.token)).send({ items: [{ food_kind_id: hot, qty: 1 }] }).expect(200);
  // The Tor branch types the reward; the main branch keeps the tables.
  const setMode = (branchId: string, settings: object) => api().put(`/v1/admin/branches/${branchId}/settings`).set(bearer(boss.token)).send({ settings });
  await setMode(tor.id, { gateMode: 'manual', manualRewardMax: { points: 50, cashMinor: 300_00 } }).expect(200);
  const gateMain = await makeScanner(boss.token, 'بوابة الرئيسي');
  const gateTor = await makeScanner(boss.token, 'بوابة الطور', tor.id);
  const d = await makeDriver(boss.token);
  const give = async (gate: { token: string }, body: object, who: { qr: () => Promise<string> } = d) =>
    api().post('/v1/scanner/rewards').set(bearer(gate.token)).send({ client_event_id: uuid(), qr: await who.qr(), vehicle_class_id: bus, ...body });
  const food = async () => (await api().get('/v1/driver/food').set(bearer(d.token))).body.wallet.kinds.find((k: any) => k.id === hot)?.available ?? 0;
  const pending = async () => Number((await db.query(`SELECT count(*) FROM grant_requests WHERE status = 'pending'`)).rows[0].count);
  return { boss, bus, main, tor, hot, setMode, gateMain, gateTor, d, give, food, pending };
}
type W = Awaited<ReturnType<typeof world>>;

describe('gate modes per branch', () => {
  let w: W;
  beforeEach(async () => { w = await world(); });

  it('the card tells the cashier the branch mode and its most for one visit', async () => {
    const card = async (gate: { token: string }) => (await api().post('/v1/scanner/scan').set(bearer(gate.token)).send({ qr: await w.d.qr() }).expect(200)).body;
    expect((await card(w.gateMain)).gate).toEqual({ mode: 'tables', manual_max: { points: 100, cash_minor: 500_00 } });
    expect((await card(w.gateTor)).gate).toEqual({ mode: 'manual', manual_max: { points: 50, cash_minor: 300_00 } });
  });

  it('manual, alone: the vehicle meal only, no points or cash', async () => {
    const r = await w.give(w.gateTor, { outcome: 'POINTS' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.granted).toEqual({ points: 0, cash_minor: 0 });
    expect(r.body.food).toEqual([expect.objectContaining({ name_ar: 'مشروب ساخن', qty: 1 })]);
    expect(await w.food()).toBe(1);
    // Typing an amount when alone is refused.
    expect((await w.give(w.gateTor, { outcome: 'POINTS', manual: { points: 5 } })).status).toBe(400);
  });

  it('manual, with passengers: exactly what the cashier typed, no nationality, no approval, plus the meal', async () => {
    const r = await w.give(w.gateTor, { outcome: 'POINTS_AND_CASH', manual: { points: 40, cash_minor: 250_00 } });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.granted).toEqual({ points: 40, cash_minor: 250_00 });
    expect(r.body.driver_balance).toMatchObject({ points: 40, cash_minor: 250_00 });
    expect(await w.food()).toBe(1);
    expect(await w.pending()).toBe(0);
    // Points only or cash only are fine too.
    expect((await w.give(w.gateTor, { outcome: 'POINTS_AND_CASH', manual: { points: 0, cash_minor: 10_00 } })).body.granted).toEqual({ points: 0, cash_minor: 10_00 });
    expect((await w.give(w.gateTor, { outcome: 'POINTS_AND_CASH', manual: { points: 7 } })).body.granted).toEqual({ points: 7, cash_minor: 0 });
    const log = (await api().get('/v1/admin/audit-logs?action=visit.record').set(bearer(w.boss.token))).body.items[0];
    expect(log.diff ?? log.about ?? {}).toBeTruthy();
    expect((await api().post('/v1/admin/reconcile').set(bearer(w.boss.token))).body).toEqual({ ok: true, violations: [] });
  });

  it('manual limits: nothing typed, above the most for one visit, the cashier daily cash cap', async () => {
    expect((await w.give(w.gateTor, { outcome: 'POINTS_AND_CASH' })).status).toBe(400);
    expect((await w.give(w.gateTor, { outcome: 'POINTS_AND_CASH', manual: { points: 0, cash_minor: 0 } })).status).toBe(400);
    const tooMany = await w.give(w.gateTor, { outcome: 'POINTS_AND_CASH', manual: { points: 51 } });
    expect(tooMany.status).toBe(400);
    expect(tooMany.body).toMatchObject({ field: 'manual.points', max: 50 });
    const tooMuch = await w.give(w.gateTor, { outcome: 'POINTS_AND_CASH', manual: { cash_minor: 300_01 } });
    expect(tooMuch.body).toMatchObject({ field: 'manual.cash_minor', max: 300_00 });
    // The cashier's daily cash cap still applies.
    await w.setMode(w.tor.id, { gateMode: 'manual', manualRewardMax: { points: 50, cashMinor: 300_00 }, scannerDailyCashCapMinor: 400_00 }).expect(200);
    expect((await w.give(w.gateTor, { outcome: 'POINTS_AND_CASH', manual: { cash_minor: 300_00 } })).status).toBe(201);
    expect((await w.give(w.gateTor, { outcome: 'POINTS_AND_CASH', manual: { cash_minor: 200_00 } })).body.code).toBe('LIMIT_EXCEEDED');
  });

  it('manual: no table extras, reductions or overrides; the vehicle must be chosen', async () => {
    expect((await w.give(w.gateTor, { outcome: 'POINTS_AND_CASH', manual: { points: 5 }, extra: { points: 5, reason: 'x' } })).status).toBe(400);
    expect((await w.give(w.gateTor, { outcome: 'POINTS_AND_CASH', manual: { points: 5 }, reduce: { points: 1 } })).status).toBe(400);
    const noVehicle = await api().post('/v1/scanner/rewards').set(bearer(w.gateTor.token))
      .send({ client_event_id: uuid(), qr: await w.d.qr(), outcome: 'POINTS_AND_CASH', manual: { points: 5 } });
    expect(noVehicle.body.field).toBe('vehicle_class_id');
  });

  it('tables branch: unchanged, and typed amounts are refused there', async () => {
    const r = await w.give(w.gateMain, { outcome: 'POINTS_AND_CASH', nationality_id: trip().nationality_id });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.granted).toEqual({ points: 30, cash_minor: 100_00 });
    expect((await w.give(w.gateMain, { outcome: 'POINTS_AND_CASH', nationality_id: trip().nationality_id, manual: { points: 5 } })).status).toBe(400);
  });

  it('switching a branch back to the tables, or setting it for every branch', async () => {
    await w.setMode(w.tor.id, {}).expect(200); // follows the shared setting again: tables
    expect((await w.give(w.gateTor, { outcome: 'POINTS_AND_CASH', manual: { points: 5 } })).status).toBe(400);
    await api().patch('/v1/admin/settings').set(bearer(w.boss.token)).send({ settings: { gateMode: 'manual' } }).expect(200);
    const r = await w.give(w.gateMain, { outcome: 'POINTS_AND_CASH', manual: { points: 5 } });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.granted.points).toBe(5);
    // Only the two known modes.
    expect((await w.setMode(w.tor.id, { gateMode: 'other' })).status).toBe(400);
  });

  it('companions keep their fixed points in the manual mode', async () => {
    const guard = await makeCompanion(w.boss.token, 'security');
    const r = await api().post('/v1/scanner/rewards').set(bearer(w.gateTor.token)).send({ client_event_id: uuid(), qr: await guard.qr(), outcome: 'POINTS' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect((await api().post('/v1/scanner/rewards').set(bearer(w.gateTor.token)).send({ client_event_id: uuid(), qr: await guard.qr(), outcome: 'POINTS', manual: { points: 3 } })).status).toBe(400);
  });

  it('a cash reward typed by hand can be paid out at once', async () => {
    const r = await w.give(w.gateTor, { outcome: 'POINTS_AND_CASH', manual: { cash_minor: 120_00 }, cash_out: true });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.cash_out).toMatchObject({ amount_minor: 120_00 });
    expect(r.body.driver_balance.cash_minor).toBe(0);
  });
});
