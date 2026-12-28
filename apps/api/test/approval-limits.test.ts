import { beforeEach, describe, expect, it } from 'vitest';
import { api, bearer, makeAdmin, makeDriver, makeNationality, makeRate, makeScanner, makeVehicleClass, owner, resetDb, setSettings, uuid } from './helpers.js';

async function world(settings: Record<string, unknown> = {}) {
  await resetDb({ cooldownMinutes: 0, ...settings });
  const admin = await makeAdmin();
  const bus = await makeVehicleClass(admin.token, 90, 0, 'BUS');
  const ru = await makeNationality(admin.token, 'روسي');
  const busRu = await makeRate(admin.token, bus, ru, 50_000);
  const s = await makeScanner(admin.token);
  const d = await makeDriver(admin.token);
  const patch = (path: string, b: object) => api().patch(`/v1/admin/${path}`).set(bearer(admin.token)).send(b);
  const reason = (context: string, label_ar: string) => api().post('/v1/admin/reasons').set(bearer(admin.token)).send({ context, label_ar });
  const give = async (extra?: object, outcome = 'POINTS_AND_CASH') =>
    api().post('/v1/scanner/rewards').set(bearer(s.token)).send({
      client_event_id: uuid(), qr: await d.qr(), outcome, vehicle_class_id: bus, ...(outcome === 'POINTS_AND_CASH' ? { nationality_id: ru } : {}), extra,
    });
  const wallet = async () => (await api().get('/v1/driver/wallet').set(bearer(d.token))).body;
  const pending = async () => (await api().get('/v1/admin/grant-requests?status=pending').set(bearer(admin.token))).body;
  const ask = (asset: string, amount: number, why = 'مكافأة من الإدارة') =>
    api().post('/v1/scanner/grant-requests').set(bearer(s.token)).send({ client_key: uuid(), driver_id: d.id, asset, amount, reason: why });
  return { admin, bus, ru, busRu, s, d, patch, reason, give, wallet, pending, ask };
}

describe('gate extra: within the limits at once, the excess to the administration', () => {
  let w: Awaited<ReturnType<typeof world>>;
  beforeEach(async () => { w = await world(); });

  it('the limits live on the vehicle (points) and the vehicle + nationality (cash)', async () => {
    expect((await w.patch(`vehicle-classes/${w.bus}`, { extra_points_max: 20 })).body.extra_points_max).toBe(20);
    expect((await w.patch(`vehicle-rates/${w.busRu}`, { extra_cash_max_minor: 5_000 })).body.extra_cash_max_minor).toBe(5_000);
    const card = await api().post('/v1/scanner/scan').set(bearer(w.s.token)).send({ qr: await w.d.qr() });
    expect(card.body.options.vehicles[0].extra_points_max).toBe(20);
    expect(card.body.options.rates[0].extra_cash_max_minor).toBe(5_000);
    expect(card.body.extra_left).toEqual({ points: 500, cash_minor: 500_00 });
  });

  it('extra within the limit is given with the visit; above it, the rest waits for approval', async () => {
    await w.patch(`vehicle-classes/${w.bus}`, { extra_points_max: 20 });
    await w.patch(`vehicle-rates/${w.busRu}`, { extra_cash_max_minor: 5_000 });

    const inside = await w.give({ points: 10, cash_minor: 5_000, reason: 'عدد الركاب كبير' });
    expect(inside.status, JSON.stringify(inside.body)).toBe(201);
    expect(inside.body.granted).toEqual({ points: 100, cash_minor: 55_000 });
    expect(inside.body.extra).toEqual({ given: { points: 10, cash_minor: 5_000 }, requested: [] });

    const above = await w.give({ points: 30, cash_minor: 8_000, reason: 'رحلة طويلة جداً' });
    expect(above.body.granted).toEqual({ points: 110, cash_minor: 55_000 });
    expect(above.body.extra.given).toEqual({ points: 20, cash_minor: 5_000 });
    expect(above.body.extra.requested.map((r: any) => [r.asset, r.amount]).sort()).toEqual([['EGP', 3_000], ['POINTS', 10]]);
    expect(await w.wallet()).toMatchObject({ points: 210, cash_minor: 110_000 });

    const queue = await w.pending();
    expect(queue).toHaveLength(2);
    expect(queue[0]).toMatchObject({ source: 'reward_extra', visit_id: above.body.visit_id, reason: 'رحلة طويلة جداً' });
    const cash = queue.find((q: any) => q.asset === 'EGP');
    await api().post(`/v1/admin/grant-requests/${cash.id}/approve`).set(bearer(w.admin.token)).send({}).expect(200);
    expect(await w.wallet()).toMatchObject({ points: 210, cash_minor: 113_000 });
    const v = (await owner.query(`SELECT extra_points, extra_cash_minor, extra_reason FROM visits WHERE id = $1`, [above.body.visit_id])).rows[0];
    expect({ ...v, extra_cash_minor: Number(v.extra_cash_minor) }).toEqual({ extra_points: 20, extra_cash_minor: 5_000, extra_reason: 'رحلة طويلة جداً' });
  });

  it('a limit of 0 sends the whole extra for approval; a driver alone gets no extra cash', async () => {
    const r = await w.give({ points: 5, cash_minor: 1_000, reason: 'سائق مميز جداً' });
    expect(r.body.granted).toEqual({ points: 90, cash_minor: 50_000 });
    expect(r.body.extra.requested).toHaveLength(2);
    expect((await w.give({ cash_minor: 100, reason: 'سبب ما' }, 'POINTS')).body.code).toBe('VALIDATION_FAILED');
  });

  it("the cashier's daily extra cap counts every visit; past it, the extra goes for approval", async () => {
    await setSettings({ cooldownMinutes: 0, gateDailyExtraCap: { points: 25, cashMinor: 0 } });
    await w.patch(`vehicle-classes/${w.bus}`, { extra_points_max: 20 });
    expect((await w.give({ points: 20, reason: 'سبب أول' }, 'POINTS')).body.extra.given.points).toBe(20);
    const second = await w.give({ points: 20, reason: 'سبب ثانٍ' }, 'POINTS');
    expect(second.body.extra).toMatchObject({ given: { points: 5 }, requested: [{ asset: 'POINTS', amount: 15 }] });
  });

  it('a replay returns the same visit and asks nothing twice', async () => {
    await w.patch(`vehicle-classes/${w.bus}`, { extra_points_max: 5 });
    const body = { client_event_id: uuid(), qr: await w.d.qr(), outcome: 'POINTS', vehicle_class_id: w.bus, extra: { points: 8, reason: 'سبب مكرر' } };
    const a = await api().post('/v1/scanner/rewards').set(bearer(w.s.token)).send(body);
    const b = await api().post('/v1/scanner/rewards').set(bearer(w.s.token)).send(body);
    expect(b.status).toBe(200);
    expect(b.body.extra).toEqual(a.body.extra);
    expect(await w.pending()).toHaveLength(1);
  });
});

describe('reasons from lists the administration keeps', () => {
  let w: Awaited<ReturnType<typeof world>>;
  beforeEach(async () => { w = await world(); });

  it('the cashier sees the active options of one place; «أخرى» follows the settings', async () => {
    const a = (await w.reason('reward_extra', 'عدد الركاب كبير')).body;
    await w.reason('reward_extra', 'رحلة طويلة');
    await w.reason('grant', 'تعويض');
    await w.patch(`reasons/${a.id}`, { active: false });
    const list = (await api().get('/v1/scanner/reasons/reward_extra').set(bearer(w.s.token))).body;
    expect(list).toEqual({ options: ['رحلة طويلة'], allow_other: true });
    expect((await api().get('/v1/scanner/reasons/nope').set(bearer(w.s.token))).status).toBe(400);
  });

  it('with «أخرى» off only an active option is accepted, everywhere', async () => {
    await w.reason('reward_extra', 'رحلة طويلة');
    await w.reason('grant', 'تعويض');
    await w.patch('settings', { settings: { reasonOther: { reward_extra: false, grant: false } } }).expect(200);
    await w.patch(`vehicle-classes/${w.bus}`, { extra_points_max: 10 });
    expect((await w.give({ points: 5, reason: 'سبب من عندي' }, 'POINTS')).body.code).toBe('REASON_NOT_ALLOWED');
    expect((await w.give({ points: 5, reason: 'رحلة طويلة' }, 'POINTS')).status).toBe(201);
    expect((await w.ask('POINTS', 10, 'سبب من عندي')).body.code).toBe('REASON_NOT_ALLOWED');
    expect((await w.ask('POINTS', 10, 'تعويض')).status).toBe(201);
    expect((await w.give({ points: 5 }, 'POINTS')).body.field).toBe('reason');
  });

  it('only an admin manages the lists; a stopped reason keeps its text on old requests', async () => {
    const r = (await w.reason('grant', 'تعويض')).body;
    await w.ask('POINTS', 10, 'تعويض');
    await w.patch(`reasons/${r.id}`, { label_ar: 'تعويض عن خطأ' }).expect(200);
    expect((await w.pending())[0].reason).toBe('تعويض');
    expect((await api().post('/v1/admin/reasons').set(bearer(w.s.token)).send({ context: 'grant', label_ar: 'x y' })).status).toBe(403);
    expect((await w.reason('grant', 'تعويض عن خطأ')).status).toBe(409);
  });
});

describe('manual additions within the limit pass at once', () => {
  it('up to grantNoApproval and the daily cap: approved by the system; above: waits', async () => {
    const w = await world({ grantNoApproval: { points: 50, cashMinor: 0 }, gateDailyExtraCap: { points: 60, cashMinor: 0 } });
    const small = await w.ask('POINTS', 40);
    expect(small.body).toMatchObject({ status: 'approved', auto_approved: true });
    expect(await w.wallet()).toMatchObject({ points: 40, cash_minor: 0 });
    expect((await w.ask('POINTS', 30)).body.status).toBe('pending'); // 40 + 30 is past the daily 60
    expect((await w.ask('POINTS', 51)).body.status).toBe('pending'); // above the per-request limit
    expect((await w.ask('EGP', 100)).body.status).toBe('pending'); // cash limit 0: always the administration
    const log = (await api().get('/v1/admin/audit-logs?action=grant_request.auto_approve').set(bearer(w.admin.token))).body.items;
    expect(log).toHaveLength(1);
  });

  it('only the owner changes the limits', async () => {
    const w = await world();
    const admin = await makeAdmin('admin');
    expect((await api().patch('/v1/admin/settings').set(bearer(admin.token)).send({ settings: { grantNoApproval: { points: 10 } } })).status).toBe(403);
    const r = await w.patch('settings', { settings: { grantNoApproval: { points: 10 }, gateDailyExtraCap: { cashMinor: 100_00 } } });
    expect(r.body.settings.grantNoApproval).toEqual({ points: 10, cashMinor: 0 });
    expect(r.body.settings.gateDailyExtraCap).toEqual({ points: 500, cashMinor: 100_00 });
  });
});
