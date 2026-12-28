import { beforeEach, describe, expect, it } from 'vitest';
import { api, bearer, makeAdmin, makeDriver, makeScanner, makeVehicleClass, resetDb, trip, uuid } from './helpers.js';

/** Branches: cashiers work in one; what they record belongs to it; a branch manager sees and decides only their branch. */
async function world() {
  await resetDb({ cooldownMinutes: 0 });
  const boss = await makeAdmin();
  await makeVehicleClass(boss.token, 30, 0, 'BUS');
  const branches = (await api().get('/v1/admin/branches').set(bearer(boss.token))).body;
  const main = branches[0];
  const tor = (await api().post('/v1/admin/branches').set(bearer(boss.token)).send({ name_ar: 'فرع الطور', address: 'طريق الطور' })).body;
  const a = await makeScanner(boss.token, 'كاشير الرئيسي');
  const t = await makeScanner(boss.token, 'كاشير الطور', tor.id);
  const manager = await makeAdmin('admin');
  await api().patch(`/v1/admin/staff/${manager.id}`).set(bearer(boss.token)).send({ branch_id: tor.id }).expect(200);
  const d = await makeDriver(boss.token);
  const ask = (s: { token: string }) => api().post('/v1/scanner/grant-requests').set(bearer(s.token)).send({ client_key: uuid(), driver_id: d.id, asset: 'POINTS', amount: 5, reason: 'مكافأة' });
  return { boss, main, tor, a, t, manager, d, ask };
}
type W = Awaited<ReturnType<typeof world>>;
const as = (who: { token: string }) => ({
  get: (path: string) => api().get(`/v1/admin/${path}`).set(bearer(who.token)),
  post: (path: string, body: object = {}) => api().post(`/v1/admin/${path}`).set(bearer(who.token)).send(body),
  patch: (path: string, body: object) => api().patch(`/v1/admin/${path}`).set(bearer(who.token)).send(body),
});

describe('branches', () => {
  let w: W;
  beforeEach(async () => { w = await world(); });

  it('the owner adds branches; existing records are in the main branch; a name is unique', async () => {
    const list = (await as(w.boss).get('branches')).body;
    expect(list.map((b: any) => [b.name_ar, b.main, b.cashiers, b.admins])).toEqual([['الفرع الرئيسي', true, 1, 0], ['فرع الطور', false, 1, 1]]);
    expect((await as(w.boss).post('branches', { name_ar: 'فرع الطور' })).body.code).toBe('DUPLICATE');
    expect((await as(w.manager).post('branches', { name_ar: 'فرع آخر' })).status).toBe(403);
    expect((await as(w.boss).patch(`branches/${w.tor.id}`, { phone: '0123' })).body).toMatchObject({ phone: '0123', address: 'طريق الطور' });
    expect((await as(w.boss).get('audit-logs?action=branch.create')).body.items).toHaveLength(1);
  });

  it('what a cashier records belongs to the cashier\'s branch', async () => {
    const give = async (s: { token: string }) => api().post('/v1/scanner/rewards').set(bearer(s.token))
      .send({ client_event_id: uuid(), qr: await w.d.qr(), outcome: 'POINTS', ...trip() });
    expect((await give(w.a)).status).toBe(201);
    expect((await give(w.t)).status).toBe(201);
    const visits = (await as(w.boss).get('visits')).body;
    expect(visits.map((v: any) => v.branch_name).sort()).toEqual(['الفرع الرئيسي', 'فرع الطور']);
    expect((await as(w.boss).get(`visits?branch_id=${w.tor.id}`)).body).toHaveLength(1);
    expect((await as(w.boss).get(`reports/visits?branch_id=${w.tor.id}`)).body.total).toBe(1);
    await w.ask(w.t);
    expect((await as(w.boss).get('grant-requests')).body[0]).toMatchObject({ branch_id: w.tor.id, branch_name: 'فرع الطور' });
  });

  it('a branch manager sees and decides only their own branch', async () => {
    const mine = (await w.ask(w.t)).body;
    const other = (await w.ask(w.a)).body;
    const m = as(w.manager);
    expect((await m.get('grant-requests?status=pending')).body.map((g: any) => g.id)).toEqual([mine.id]);
    expect((await m.get(`grant-requests?branch_id=${w.main.id}`)).body.code).toBe('OTHER_BRANCH');
    expect((await m.post(`grant-requests/${other.id}/approve`)).body.code).toBe('OTHER_BRANCH');
    expect((await m.post(`grant-requests/${mine.id}/approve`)).status).toBe(200);
    // The owner sees both, and may filter.
    expect((await as(w.boss).get('grant-requests')).body).toHaveLength(2);
    expect((await as(w.boss).get(`grant-requests?branch_id=${w.main.id}`)).body.map((g: any) => g.id)).toEqual([other.id]);

    // Staff and tablets: only their branch; new cashiers go to their branch, never another.
    const staff = (await m.get('staff')).body;
    expect(staff.map((s: any) => s.name).sort()).toEqual(['كاشير الطور', 'مدير admin'].sort());
    expect((await m.get('scanner-devices')).body.map((d: any) => d.branch_name)).toEqual(['فرع الطور']);
    const created = (await m.post('staff', { name: 'كاشير جديد', role: 'scanner', phone: '+201011112222', password: 'scannerpass1' })).body;
    expect(created.branch_id).toBe(w.tor.id);
    expect((await m.post('staff', { name: 'كاشير ثان', role: 'scanner', phone: '+201011113333', password: 'scannerpass1', branch_id: w.main.id })).body.code).toBe('OTHER_BRANCH');
    expect((await m.patch(`staff/${w.a.id}`, { name: 'تغيير' })).body.code).toBe('OTHER_BRANCH');
    expect((await m.post(`scanner-devices/${w.a.deviceId}/revoke`)).body.code).toBe('OTHER_BRANCH');
    // What all branches share is the owner's (or an untied admin's).
    expect((await m.patch('settings', { cooldownMinutes: 5 })).status).toBe(403);
    expect((await m.post('vehicle-classes', { code: 'VAN', name_ar: 'فان', reward_points: 1, reward_cash_minor: 0 })).status).toBe(403);
  });

  it('a tablet takes only its branch\'s cashiers; moving a cashier ends their old tablets', async () => {
    expect((await api().put(`/v1/admin/scanner-devices/${w.t.deviceId}/staff`).set(bearer(w.boss.token)).send({ staff_ids: [w.t.id, w.a.id] })).body.code).toBe('OTHER_BRANCH');
    expect((await as(w.boss).patch(`staff/${w.a.id}`, { branch_id: null })).body.code).toBe('VALIDATION_FAILED');
    expect((await as(w.boss).patch(`staff/${w.a.id}`, { branch_id: w.tor.id })).body.branch_id).toBe(w.tor.id);
    expect((await api().post('/v1/scanner/scan').set(bearer(w.a.token)).send({ qr: await w.d.qr() })).status).toBe(403); // old tablet
    const staff = (await as(w.boss).get('staff')).body.find((s: any) => s.id === w.a.id);
    expect(staff).toMatchObject({ branch_name: 'فرع الطور', devices: [] });
  });

  it('a stopped branch: its cashiers stop; the last open branch cannot be stopped', async () => {
    await as(w.boss).patch(`branches/${w.tor.id}`, { active: false }).expect(200);
    expect((await api().post('/v1/scanner/scan').set(bearer(w.t.token)).send({ qr: await w.d.qr() })).body.code).toBe('BRANCH_INACTIVE');
    expect((await api().post('/v1/scanner/scan').set(bearer(w.a.token)).send({ qr: await w.d.qr() })).status).toBe(200);
    expect((await as(w.boss).patch(`branches/${w.main.id}`, { active: false })).body.code).toBe('INVALID_STATE');
    expect((await as(w.boss).post('staff', { name: 'كاشير', role: 'scanner', phone: '+201011114444', password: 'scannerpass1', branch_id: w.tor.id })).body.code).toBe('BRANCH_INACTIVE');
  });
});
