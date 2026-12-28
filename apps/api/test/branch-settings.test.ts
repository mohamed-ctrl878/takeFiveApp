import { beforeEach, describe, expect, it } from 'vitest';
import { api, bearer, makeAdmin, makeDriver, makeItem, makeScanner, makeVehicleClass, resetDb, trip, uuid } from './helpers.js';

/** What differs between branches (stage 3a): a branch's own settings on top of the shared ones, and products per branch. */
async function world() {
  await resetDb({ cooldownMinutes: 60, gateDeductNoApproval: { points: 100, cashMinor: 100_00 } });
  const boss = await makeAdmin();
  await makeVehicleClass(boss.token, 30, 100_00, 'BUS');
  const main = (await api().get('/v1/admin/branches').set(bearer(boss.token))).body[0];
  const tor = (await api().post('/v1/admin/branches').set(bearer(boss.token)).send({ name_ar: 'فرع الطور' })).body;
  const manager = await makeAdmin('admin');
  await api().patch(`/v1/admin/staff/${manager.id}`).set(bearer(boss.token)).send({ branch_id: tor.id }).expect(200);
  const gateA = await makeScanner(boss.token, 'بوابة الرئيسي');
  const gateT = await makeScanner(boss.token, 'بوابة الطور', tor.id);
  const d = await makeDriver(boss.token);
  const arrive = async (gate: { token: string }) =>
    api().post('/v1/scanner/rewards').set(bearer(gate.token)).send({ client_event_id: uuid(), qr: await d.qr(), outcome: 'POINTS_AND_CASH', ...trip() });
  const own = (who: { token: string }, branch: string, settings?: object) => settings
    ? api().put(`/v1/admin/branches/${branch}/settings`).set(bearer(who.token)).send({ settings })
    : api().get(`/v1/admin/branches/${branch}/settings`).set(bearer(who.token));
  return { boss, main, tor, manager, gateA, gateT, d, arrive, own };
}
type W = Awaited<ReturnType<typeof world>>;

describe('a branch\'s own settings', () => {
  let w: W;
  beforeEach(async () => { w = await world(); });

  it('a value the branch sets applies there only; what it leaves out follows the shared settings', async () => {
    const r = await w.own(w.boss, w.tor.id, { cooldownMinutes: 0, gateDeductNoApproval: { points: 0 } }).expect(200);
    expect(r.body.settings.cooldownMinutes).toBe(0);
    expect(r.body.settings.gateDeductNoApproval).toEqual({ points: 0, cashMinor: 100_00 }); // the group's other value stays shared
    expect(r.body.shared.cooldownMinutes).toBe(60);

    // The wait: none in the Tor branch, 60 minutes in the main one.
    expect((await w.arrive(w.gateT)).status).toBe(201);
    expect((await w.arrive(w.gateT)).status).toBe(201);
    expect((await w.arrive(w.gateA)).status).toBe(201);
    expect((await w.arrive(w.gateA)).body.code).toBe('COOLDOWN_ACTIVE');
    expect((await api().post('/v1/scanner/scan').set(bearer(w.gateT.token)).send({ qr: await w.d.qr() })).body.cooldown.active).toBe(false);

    // Taking points off: the Tor cashier always asks; the main one takes up to 100 at once.
    const deduct = (gate: { token: string }) => api().post('/v1/scanner/grant-requests').set(bearer(gate.token))
      .send({ client_key: uuid(), direction: 'deduct', driver_id: w.d.id, asset: 'POINTS', amount: 5, reason: 'مكافأة أُضيفت بالخطأ' });
    expect((await deduct(w.gateT)).body.status).toBe('pending');
    expect((await deduct(w.gateA)).body.status).toBe('approved');

    // Clearing the branch's values: it follows the shared settings again.
    expect((await w.own(w.boss, w.tor.id, {}).expect(200)).body.settings.cooldownMinutes).toBe(60);
    expect((await w.arrive(w.gateT)).body.code).toBe('COOLDOWN_ACTIVE');
  });

  it('only what a branch may set; only the owner changes it; a branch manager sees their own branch', async () => {
    expect((await w.own(w.boss, w.tor.id, { driverView: { points: false } })).status).toBe(400);
    expect((await w.own(w.boss, w.tor.id, { cooldownMinutes: -1 })).status).toBe(400);
    expect((await w.own(w.manager, w.tor.id, { cooldownMinutes: 0 })).status).toBe(403);
    expect((await w.own(w.manager, w.tor.id)).status).toBe(200);
    expect((await w.own(w.manager, w.main.id)).body.code).toBe('OTHER_BRANCH');
    await w.own(w.boss, w.tor.id, { kitchenDailyExtraCap: 3 }).expect(200);
    const a = (await api().get('/v1/admin/audit-logs?action=branch.settings').set(bearer(w.boss.token))).body;
    expect(JSON.stringify(a)).toContain('kitchenDailyExtraCap');
  });

  it('an offline tablet gets its branch\'s settings', async () => {
    await w.own(w.boss, w.tor.id, { cooldownMinutes: 15, offline: { maxGrantsPerDevice: 7 } }).expect(200);
    const boot = async (gate: { token: string }) => (await api().get('/v1/sync/bootstrap').set(bearer(gate.token)).expect(200)).body.settings;
    expect(await boot(w.gateT)).toMatchObject({ cooldownMinutes: 15, offline: { maxGrantsPerDevice: 7, maxOfflineHours: 24 } });
    expect((await boot(w.gateA)).cooldownMinutes).toBe(60);
  });
});

describe('products per branch', () => {
  it('a product sold in some branches only: the other branches\' cashiers neither see nor sell it', async () => {
    const w = await world();
    await api().patch('/v1/admin/settings').set(bearer(w.boss.token)).send({ settings: { pointsSpendingEnabled: true } }).expect(200);
    await w.arrive(w.gateA); await w.arrive(w.gateT);
    const tea = await makeItem(w.boss.token, 5, null, 'شاي');
    const fish = await makeItem(w.boss.token, 10, null, 'سمك الطور');
    const p = await api().patch(`/v1/admin/catalog-items/${fish}`).set(bearer(w.boss.token)).send({ branch_ids: [w.tor.id] }).expect(200);
    expect(p.body.branch_ids).toEqual([w.tor.id]);
    const listed = (await api().get('/v1/admin/catalog-items').set(bearer(w.boss.token))).body.find((i: any) => i.id === fish);
    expect(listed.branch_names).toEqual(['فرع الطور']);

    const menu = async (gate: { token: string }) => (await api().get('/v1/scanner/catalog').set(bearer(gate.token))).body.map((i: any) => i.name_ar).sort();
    expect(await menu(w.gateA)).toEqual(['شاي']);
    expect(await menu(w.gateT)).toEqual(['سمك الطور', 'شاي']);

    const sell = async (gate: { token: string }, item: string) => api().post('/v1/scanner/orders').set(bearer(gate.token))
      .send({ client_event_id: uuid(), qr: await w.d.qr(), pay_asset: 'POINTS', items: [{ item_id: item, qty: 1 }] });
    expect((await sell(w.gateA, fish)).body.code).toBe('ITEM_UNAVAILABLE');
    expect((await sell(w.gateT, fish)).status).toBe(201);
    expect((await sell(w.gateA, tea)).status).toBe(201);

    // The offline list: stopped for the other branch, so the tablet drops it.
    const boot = async (gate: { token: string }) => (await api().get('/v1/sync/bootstrap').set(bearer(gate.token))).body.catalog.find((i: any) => i.id === fish).active;
    expect(await boot(w.gateA)).toBe(false);
    expect(await boot(w.gateT)).toBe(true);
    expect((await api().patch(`/v1/admin/catalog-items/${fish}`).set(bearer(w.boss.token)).send({ branch_ids: [uuid()] })).status).toBe(400);
  });
});
