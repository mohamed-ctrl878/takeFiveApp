import { beforeEach, describe, expect, it } from 'vitest';
import { api, bearer, makeAdmin, makeDriver, makeNationality, makeRate, makeScanner, makeVehicleClass, owner, resetDb, uuid } from './helpers.js';

async function world() {
  await resetDb({ cooldownMinutes: 0 });
  const admin = await makeAdmin();
  const bus = await makeVehicleClass(admin.token, 90, 0, 'BUS');
  const van = await makeVehicleClass(admin.token, 40, 0, 'VAN');
  const ru = await makeNationality(admin.token, 'روسي');
  const de = await makeNationality(admin.token, 'ألماني');
  const busRu = await makeRate(admin.token, bus, ru, 50_000);
  await makeRate(admin.token, bus, de, 70_000);
  await makeRate(admin.token, van, ru, 20_000);
  const s = await makeScanner(admin.token);
  const d = await makeDriver(admin.token);
  const give = async (outcome: string, vehicle_class_id?: string, nationality_id?: string) =>
    api().post('/v1/scanner/rewards').set(bearer(s.token)).send({ client_event_id: uuid(), qr: await d.qr(), outcome, vehicle_class_id, nationality_id });
  const patch = (path: string, b: object) => api().patch(`/v1/admin/${path}`).set(bearer(admin.token)).send(b);
  const event = async (payload: object, rules_version?: number) => ({
    client_event_id: uuid(), type: 'REWARD', device_id: s.deviceId, scanner_member_id: s.id, occurred_at: new Date().toISOString(),
    rules_version, driver_proof: { qr: await d.qr() }, payload,
  });
  const sync = async (payload: object, v?: number) => (await api().post('/v1/sync/events').set(bearer(s.token)).send({ events: [await event(payload, v)] })).body.results[0];
  const approve = (id: string) => api().post(`/v1/admin/flagged-events/${id}/resolve`).set(bearer(admin.token)).send({ action: 'approve' });
  const wallet = async () => (await api().get('/v1/driver/wallet').set(bearer(d.token))).body;
  return { admin, bus, van, ru, de, busRu, s, d, give, patch, sync, approve, wallet };
}

describe('vehicle + nationality rewards', () => {
  let w: Awaited<ReturnType<typeof world>>;
  beforeEach(async () => { w = await world(); });

  it('driver alone gets the vehicle points only, whatever nationality is sent', async () => {
    expect((await w.give('POINTS', w.bus)).body.granted).toEqual({ points: 90, cash_minor: 0 });
    expect((await w.give('POINTS', w.van, w.ru)).body.granted).toEqual({ points: 40, cash_minor: 0 });
    expect((await owner.query(`SELECT nationality_id FROM visits WHERE nationality_id IS NOT NULL`)).rowCount).toBe(0);
  });

  it('with passengers, the pair decides the cash', async () => {
    expect((await w.give('POINTS_AND_CASH', w.bus, w.ru)).body.granted).toEqual({ points: 90, cash_minor: 50_000 });
    expect((await w.give('POINTS_AND_CASH', w.bus, w.de)).body.granted).toEqual({ points: 90, cash_minor: 70_000 });
    expect((await w.give('POINTS_AND_CASH', w.van, w.ru)).body.granted).toEqual({ points: 40, cash_minor: 20_000 });
    expect(await w.wallet()).toMatchObject({ points: 220, cash_minor: 140_000 });
  });

  it('refuses an unpriced, stopped or incomplete choice and grants nothing', async () => {
    expect((await w.give('POINTS_AND_CASH', w.van, w.de)).body.code).toBe('RATE_NOT_SET');
    expect((await w.give('POINTS_AND_CASH', w.bus)).body.code).toBe('RATE_NOT_SET');
    expect((await w.give('POINTS_AND_CASH')).body.field).toBe('vehicle_class_id');
    expect((await w.give('POINTS')).body.field).toBe('vehicle_class_id');
    await w.patch(`vehicle-rates/${w.busRu}`, { active: false });
    expect((await w.give('POINTS_AND_CASH', w.bus, w.ru)).body.code).toBe('RATE_NOT_SET');
    await w.patch(`nationalities/${w.de}`, { active: false });
    expect((await w.give('POINTS_AND_CASH', w.bus, w.de)).body.code).toBe('RATE_NOT_SET');
    await w.patch(`vehicle-classes/${w.van}`, { active: false });
    expect((await w.give('POINTS', w.van)).status).toBe(400);
    expect(await w.wallet()).toMatchObject({ points: 0, cash_minor: 0 });
    const none = await w.give('NONE');
    expect(none.body).toMatchObject({ txn_id: null, granted: { points: 0, cash_minor: 0 } });
  });

  it('scan and bootstrap offer only active, priced choices', async () => {
    await w.patch(`vehicle-rates/${w.busRu}`, { active: false });
    const card = (await api().post('/v1/scanner/scan').set(bearer(w.s.token)).send({ qr: await w.d.qr() })).body;
    expect(card.options.vehicles).toHaveLength(2);
    expect(card.options.rates.map((r: any) => r.cash_minor).sort()).toEqual([20_000, 70_000]);
    const boot = (await api().get('/v1/sync/bootstrap').set(bearer(w.s.token))).body;
    expect(boot.vehicle_rates).toHaveLength(2);
    expect(boot.nationalities).toHaveLength(2);
  });

  it('a new price applies to later visits only; the same pair or name cannot repeat', async () => {
    await w.give('POINTS_AND_CASH', w.bus, w.ru);
    expect((await w.patch(`vehicle-rates/${w.busRu}`, { cash_minor: 60_000 })).body.cash_minor).toBe(60_000);
    expect((await w.give('POINTS_AND_CASH', w.bus, w.ru)).body.granted.cash_minor).toBe(60_000);
    expect((await owner.query(`SELECT cash_minor::int AS c FROM visits ORDER BY occurred_at`)).rows).toEqual([{ c: 50_000 }, { c: 60_000 }]);
    await expect(makeRate(w.admin.token, w.bus, w.ru, 1)).rejects.toThrow(/DUPLICATE/);
    await expect(makeNationality(w.admin.token, 'روسي')).rejects.toThrow(/DUPLICATE/);
    for (const cash_minor of [0, -5, 1.5]) expect((await w.patch(`vehicle-rates/${w.busRu}`, { cash_minor })).status).toBe(400);
    const scanner = await api().post('/v1/admin/nationalities').set(bearer(w.s.token)).send({ name_ar: 'تجربة' });
    expect(scanner.status).toBe(403);
  });

  it('offline: synced at the pair price; a stopped price is flagged and the admin can approve it', async () => {
    const payload = { outcome: 'POINTS_AND_CASH', vehicle_class_id: w.bus, nationality_id: w.ru };
    const v = (await api().get('/v1/sync/bootstrap').set(bearer(w.s.token))).body.rules_version;
    expect((await w.sync(payload, v)).granted).toEqual({ points: 90, cash_minor: 50_000 });
    await w.patch(`vehicle-rates/${w.busRu}`, { cash_minor: 55_000 });
    expect((await w.sync(payload, v)).granted.cash_minor).toBe(55_000);
    expect((await owner.query(`SELECT 1 FROM ledger_transactions WHERE meta->'rules_version_mismatch'->'scanner_amounts'->>'cash_minor' = '50000'`)).rowCount).toBe(1);
    await w.patch(`vehicle-rates/${w.busRu}`, { active: false });
    const f = await w.sync(payload, v);
    expect(f).toMatchObject({ status: 'flagged', reason_code: 'RATE_NOT_SET' });
    const list = (await api().get('/v1/admin/flagged-events').set(bearer(w.admin.token))).body;
    expect(list[0]).toMatchObject({ nationality: 'روسي', vehicle: 'ميكروباص' });
    expect((await w.approve(f.flagged_event_id)).status).toBe(200);
    expect((await w.wallet()).cash_minor).toBe(160_000);
  });

  it('an event saved before nationalities existed waits for the admin and pays the old amount', async () => {
    await owner.query(`UPDATE vehicle_classes SET reward_cash_minor = 30000 WHERE id = $1`, [w.bus]);
    const f = await w.sync({ outcome: 'POINTS_AND_CASH', vehicle_class_id: w.bus });
    expect(f).toMatchObject({ status: 'flagged', reason_code: 'RATE_NOT_SET' });
    expect((await w.wallet()).cash_minor).toBe(0);
    expect((await w.approve(f.flagged_event_id)).status).toBe(200);
    expect(await w.wallet()).toMatchObject({ points: 90, cash_minor: 30_000 });
  });

  it('the audit log names the vehicle, nationality and price change', async () => {
    await w.give('POINTS_AND_CASH', w.bus, w.ru);
    await w.patch(`vehicle-rates/${w.busRu}`, { cash_minor: 60_000 });
    const log = (await api().get('/v1/admin/audit-logs').set(bearer(w.admin.token))).body.items;
    expect(log[0]).toMatchObject({ action: 'vehicle_rate.update', about: { vehicle_class: 'ميكروباص', nationality: 'روسي' }, diff: { before: { cash_minor: 50_000 }, after: { cash_minor: 60_000 } } });
    expect(log[1]).toMatchObject({ action: 'visit.record', about: { vehicle_class: 'ميكروباص', nationality: 'روسي' } });
    expect((await api().get('/v1/admin/visits').set(bearer(w.admin.token))).body[0]).toMatchObject({ vehicle: 'ميكروباص', nationality: 'روسي' });
    expect((await api().get('/v1/scanner/activity').set(bearer(w.s.token))).body.visits[0].nationality).toBe('روسي');
  });
});
