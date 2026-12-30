import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../src/config.js';
import { api, bearer, makeAdmin, makeDriver, makeItem, makeScanner, makeVehicleClass, owner as db, resetDb, trip, uuid } from './helpers.js';

/** Staging only: the owner wipes test data by group; the owner, branches, settings and audit log always stay. */
describe('wiping the test data (staging)', () => {
  let boss: Awaited<ReturnType<typeof makeAdmin>>;
  const env = config.deployEnv;
  afterEach(() => { (config as { deployEnv: string }).deployEnv = env; });
  const count = async (t: string, where = 'true') => Number((await db.query(`SELECT count(*) FROM ${t} WHERE ${where}`)).rows[0].count);
  const wipe = (groups: string[], confirm = 'امسح', token = boss.token) => api().post('/v1/admin/staging-reset').set(bearer(token)).send({ groups, confirm });

  beforeEach(async () => {
    await resetDb({ cooldownMinutes: 0 });
    boss = await makeAdmin();
    await makeVehicleClass(boss.token, 10, 1000, 'BUS');
    const gate = await makeScanner(boss.token, 'البوابة');
    const d = await makeDriver(boss.token);
    await api().post('/v1/scanner/rewards').set(bearer(gate.token)).send({ client_event_id: uuid(), qr: await d.qr(), outcome: 'POINTS_AND_CASH', ...trip() }).expect(201);
    await makeItem(boss.token, 10, null, 'شاي');
    await api().post('/v1/admin/stock-materials').set(bearer(boss.token)).send({ name_ar: 'سكر', station: 'drinks', measure: 'weight' }).expect(201);
  });

  it('the screen knows it is allowed here; only the owner, only with the typed word', async () => {
    expect((await api().get('/v1/admin/staging-reset').set(bearer(boss.token))).body).toMatchObject({ enabled: true });
    const manager = await makeAdmin('admin');
    expect((await api().get('/v1/admin/staging-reset').set(bearer(manager.token))).status).toBe(403);
    expect((await wipe(['activity'], 'امسح', manager.token)).status).toBe(403);
    expect((await wipe(['activity'], 'نعم')).status).toBe(400);
    expect((await wipe([])).status).toBe(400);
    expect(await count('visits')).toBe(1);
  });

  it('never on production, whatever is sent', async () => {
    (config as { deployEnv: string }).deployEnv = 'production';
    expect((await api().get('/v1/admin/staging-reset').set(bearer(boss.token))).body).toMatchObject({ enabled: false });
    expect((await wipe(['activity', 'drivers', 'staff', 'catalog', 'rewards'])).status).toBe(403);
    expect(await count('visits')).toBe(1);
    expect(await count('users', `role = 'driver'`)).toBe(1);
  });

  it('activity only: what happened is gone, balances are zero, people and the menu stay, and the books still balance', async () => {
    const r = await wipe(['activity']);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ groups: ['activity'], counts: { visits: 1 } });
    for (const t of ['visits', 'ledger_transactions', 'ledger_entries', 'orders', 'notifications']) expect(await count(t), t).toBe(0);
    expect(await count('wallets', `kind = 'driver' AND balance <> 0`)).toBe(0);
    expect(await count('users', `role = 'driver'`)).toBe(1);
    expect(await count('users', `role = 'scanner'`)).toBe(1);
    expect(await count('catalog_items')).toBe(1);
    expect((await api().post('/v1/admin/reconcile').set(bearer(boss.token))).body).toEqual({ ok: true, violations: [] });
    // The wipe itself is in the audit log.
    expect(await count('audit_logs', `action = 'staging.reset'`)).toBe(1);
  });

  it('everything: only the owner, the branches, the settings and the system wallets are left', async () => {
    await makeAdmin('admin');
    const r = await wipe(['drivers', 'staff', 'catalog', 'rewards']);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.groups).toEqual(['activity', 'drivers', 'staff', 'catalog', 'rewards']);
    expect(r.body.counts).toMatchObject({ drivers: 1, staff: 2, items: 1, vehicles: 1 });
    expect((await db.query(`SELECT role FROM users`)).rows.map((x) => x.role)).toEqual(['owner']);
    for (const t of ['catalog_items', 'stock_materials', 'food_kinds', 'nationalities', 'vehicle_nationality_rates', 'cards', 'driver_profiles']) expect(await count(t), t).toBe(0);
    expect(await count('vehicle_classes', `member_type = 'driver'`)).toBe(0);
    expect(await count('vehicle_classes', `member_type <> 'driver'`)).toBe(4); // the companion types stay
    expect(await count('wallets', `kind = 'system'`)).toBe(10);
    expect(await count('branches')).toBe(1);
    expect(await count('rest_settings')).toBe(1);
    // The owner keeps working: a new driver, a new reward table, a new visit.
    expect((await api().get('/v1/admin/settings').set(bearer(boss.token))).status).toBe(200);
    await makeVehicleClass(boss.token, 5, 500, 'MINI');
    const gate = await makeScanner(boss.token, 'بوابة جديدة');
    const d = await makeDriver(boss.token);
    await api().post('/v1/scanner/rewards').set(bearer(gate.token)).send({ client_event_id: uuid(), qr: await d.qr(), outcome: 'POINTS_AND_CASH', ...trip() }).expect(201);
  });

  it('the reward tables take the drivers with them; the report numbers start again from 1', async () => {
    const r = await wipe(['rewards']);
    expect(r.body.groups).toEqual(['activity', 'drivers', 'rewards']);
    expect(await count('users', `role = 'scanner'`)).toBe(1); // staff not asked: kept
    const cashier = await makeScanner(boss.token, 'نقدية');
    const rep = await api().post('/v1/scanner/reports').set(bearer(cashier.token)).send({ client_key: uuid(), kind: 'cash_in', amount_minor: 1000 });
    expect(rep.status, JSON.stringify(rep.body)).toBe(201);
    expect(Number(rep.body.ref)).toBe(1);
  });
});
