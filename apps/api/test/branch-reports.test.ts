import { describe, expect, it } from 'vitest';
import { api, bearer, makeAdmin, makeDriver, makeScanner, makeVehicleClass, resetDb, trip, uuid } from './helpers.js';

/** Reports per branch (stage 4): one branch or all of them; a branch manager sees their own only. */
describe('reports per branch', () => {
  it('visits, flow, ranking, the dashboard and gate cash can show one branch; a branch manager is kept to theirs', async () => {
    await resetDb({ cooldownMinutes: 0 });
    const boss = await makeAdmin();
    await makeVehicleClass(boss.token, 30, 100_00, 'BUS');
    const main = (await api().get('/v1/admin/branches').set(bearer(boss.token))).body[0];
    const tor = (await api().post('/v1/admin/branches').set(bearer(boss.token)).send({ name_ar: 'فرع الطور' })).body;
    const manager = await makeAdmin('admin');
    await api().patch(`/v1/admin/staff/${manager.id}`).set(bearer(boss.token)).send({ branch_id: tor.id }).expect(200);
    const gateA = await makeScanner(boss.token, 'بوابة الرئيسي');
    const gateT = await makeScanner(boss.token, 'بوابة الطور', tor.id);
    const a = await makeDriver(boss.token), b = await makeDriver(boss.token);
    const arrive = async (gate: { token: string }, d: typeof a, outcome = 'POINTS_AND_CASH') =>
      api().post('/v1/scanner/rewards').set(bearer(gate.token)).send({ client_event_id: uuid(), qr: await d.qr(), outcome, ...trip() }).expect(201);
    // a: twice at main, once at Tor; b: three times at Tor.
    await arrive(gateA, a); await arrive(gateA, a); await arrive(gateT, a);
    await arrive(gateT, b); await arrive(gateT, b); await arrive(gateT, b);

    const get = async (who: { token: string }, path: string) => {
      const r = await api().get(`/v1/admin/${path}`).set(bearer(who.token));
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return r.body;
    };
    const at = (id?: string) => (id ? `branch_id=${id}` : '');

    // Visits and flow
    expect((await get(boss, `reports/visits?${at()}`)).total).toBe(6);
    expect((await get(boss, `reports/visits?${at(main.id)}`)).total).toBe(2);
    expect((await get(boss, `reports/flow?${at(tor.id)}`)).totals).toMatchObject({ total: 4, drivers: 2 });
    expect((await get(boss, `reports/flow?${at(main.id)}`)).totals).toMatchObject({ total: 2, drivers: 1 });

    // Ranking: overall a and b tie on 3; in Tor b leads, in main only a.
    const rank = async (id?: string) => (await get(boss, `reports/driver-rank?${at(id)}`)).map((r: any) => [r.driver_id, r.with_passengers]);
    expect(await rank(tor.id)).toEqual([[b.id, 3], [a.id, 1]]);
    expect(await rank(main.id)).toEqual([[a.id, 2]]);
    const mine = async (d: typeof a, id?: string) => (await api().get(`/v1/driver/rank${id ? `?branch_id=${id}` : ''}`).set(bearer(d.token))).body;
    const all = await mine(a);
    expect(all.branches.map((x: any) => x.name)).toEqual([main.name_ar, 'فرع الطور']);
    expect(all.me).toEqual({ place: 1, count: 3 });
    expect((await mine(a, tor.id)).me).toEqual({ place: 2, count: 1 });
    expect((await mine(a, main.id)).drivers).toBe(1);

    // Dashboard: what was given, per branch.
    const issued = async (who: typeof boss, id?: string) => (await get(who, `reports/summary?${at(id)}`)).totals.issued_cash_minor;
    expect(Number(await issued(boss))).toBe(6 * 100_00);
    expect(Number(await issued(boss, main.id))).toBe(2 * 100_00);
    expect(Number(await issued(boss, tor.id))).toBe(4 * 100_00);
    expect((await get(boss, `reports/summary?${at(tor.id)}`)).per_scanner.map((s: any) => s.name)).toEqual(['بوابة الطور']);

    // Gate cash: the cashiers of the branch.
    expect((await get(boss, `staff-reports/cash?${at(tor.id)}`)).cashiers.map((c: any) => c.name)).toEqual(['بوابة الطور']);

    // A branch manager: their branch without asking, never another one.
    expect(Number(await issued(manager))).toBe(4 * 100_00);
    expect((await get(manager, 'reports/visits')).total).toBe(4);
    expect((await get(manager, 'reports/flow')).totals.total).toBe(4);
    expect((await get(manager, 'reports/driver-rank')).map((r: any) => r.driver_id)).toEqual([b.id, a.id]);
    for (const path of ['reports/visits', 'reports/flow', 'reports/driver-rank', 'reports/consumption', 'reports/summary', 'staff-reports/cash']) {
      expect((await api().get(`/v1/admin/${path}?${at(main.id)}`).set(bearer(manager.token))).body.code, path).toBe('OTHER_BRANCH');
    }
  });
});
