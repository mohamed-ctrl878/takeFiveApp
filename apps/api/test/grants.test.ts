import { beforeEach, describe, expect, it } from 'vitest';
import { api, bearer, makeAdmin, makeDriver, makeScanner, makeVehicleClass, owner, resetDb, uuid } from './helpers.js';

const give = (token: string, id: string, body: object, key = uuid()) =>
  api().post(`/v1/admin/drivers/${id}/grants`).set(bearer(token)).set('Idempotency-Key', key).send(body);

async function world() {
  const boss = await makeAdmin();
  const admin = await makeAdmin('admin');
  const vc = await makeVehicleClass(boss.token);
  const driver = await makeDriver(boss.token, vc);
  return { boss, admin, driver };
}

describe('admin grants', () => {
  beforeEach(() => resetDb());

  it('an admin gives points and cash; the audit log names giver, recipient, asset and amount', async () => {
    const { boss, admin, driver } = await world();
    const p = await give(admin.token, driver.id, { asset: 'POINTS', amount: 20, note: 'هدية' });
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    const e = await give(admin.token, driver.id, { asset: 'EGP', amount: 5000 });
    expect(e.body.balance).toEqual({ points: 20, cash_minor: 5000 });

    const log = (await api().get('/v1/admin/audit-logs?action=ledger.grant').set(bearer(admin.token))).body.items;
    const name = (await owner.query(`SELECT name FROM users WHERE id = $1`, [driver.id])).rows[0].name;
    expect(log).toHaveLength(2);
    expect(log[1]).toMatchObject({ actor_id: admin.id, actor_name: 'مدير admin', entity_id: driver.id, target: { id: driver.id, name, role: 'driver', type: 'driver' }, diff: { asset: 'POINTS', amount: 20, note: 'هدية' } });
    expect(log[0].diff).toMatchObject({ asset: 'EGP', amount: 5000 });

    const alerts = (await api().get('/v1/admin/alerts').set(bearer(boss.token))).body;
    expect(alerts.filter((a: { rule: string }) => a.rule === 'ADMIN_CASH_GRANT')).toHaveLength(1);
    expect((await api().post('/v1/admin/reconcile').set(bearer(boss.token))).body).toEqual({ ok: true, violations: [] });
  });

  it('a repeated request pays once; a new key pays again', async () => {
    const { admin, driver } = await world();
    const key = uuid();
    await give(admin.token, driver.id, { asset: 'POINTS', amount: 10 }, key);
    const again = await give(admin.token, driver.id, { asset: 'POINTS', amount: 10 }, key);
    expect(again.status).toBe(200);
    expect(again.body.balance.points).toBe(10);
    expect((await give(admin.token, driver.id, { asset: 'POINTS', amount: 10 })).body.balance.points).toBe(20);
    expect((await api().get('/v1/admin/audit-logs?action=ledger.grant').set(bearer(admin.token))).body.items).toHaveLength(2);
  });

  it('add-only, approved accounts only, and not for cashiers; deductions stay owner-only', async () => {
    const { boss, admin, driver } = await world();
    for (const amount of [0, -5, 1.5]) expect((await give(admin.token, driver.id, { asset: 'POINTS', amount })).status).toBe(400);
    const s = await makeScanner(boss.token);
    expect((await give(s.token, driver.id, { asset: 'POINTS', amount: 5 })).status).toBe(403);
    expect((await give(driver.token, driver.id, { asset: 'POINTS', amount: 5 })).status).toBe(403);
    const adj = await api().post('/v1/admin/adjustments').set(bearer(admin.token)).set('Idempotency-Key', uuid())
      .send({ driver_id: driver.id, asset: 'POINTS', amount: -5, reason: 'محاولة خصم' });
    expect(adj.status).toBe(403);
    await api().post(`/v1/admin/drivers/${driver.id}/suspend`).set(bearer(boss.token)).send({ reason: 'اختبار' }).expect(200);
    expect((await give(admin.token, driver.id, { asset: 'POINTS', amount: 5 })).body.code).toBe('DRIVER_NOT_ACTIVE');
    expect((await give(admin.token, uuid(), { asset: 'POINTS', amount: 5 })).status).toBe(404);
  });
});
