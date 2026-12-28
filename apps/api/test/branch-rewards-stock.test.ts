import { beforeEach, describe, expect, it } from 'vitest';
import { api, bearer, makeAdmin, makeDriver, makeScanner, makeVehicleClass, resetDb, trip, uuid } from './helpers.js';

/** What differs between branches (stage 3b): reward amounts, the visit meal, and stock. Two branches: main and Tor. */
async function world() {
  await resetDb({ cooldownMinutes: 0 });
  const boss = await makeAdmin();
  const bus = await makeVehicleClass(boss.token, 30, 100_00, 'BUS');
  const main = (await api().get('/v1/admin/branches').set(bearer(boss.token))).body[0];
  const tor = (await api().post('/v1/admin/branches').set(bearer(boss.token)).send({ name_ar: 'فرع الطور' })).body;
  const manager = await makeAdmin('admin');
  await api().patch(`/v1/admin/staff/${manager.id}`).set(bearer(boss.token)).send({ branch_id: tor.id }).expect(200);
  const station = async (name: string, s: 'gate' | 'food' | 'drinks', branch?: string) => {
    const c = await makeScanner(boss.token, name, branch);
    if (s !== 'gate') await api().patch(`/v1/admin/staff/${c.id}`).set(bearer(boss.token)).send({ station: s }).expect(200);
    return c;
  };
  const gateA = await station('بوابة الرئيسي', 'gate');
  const gateT = await station('بوابة الطور', 'gate', tor.id);
  const d = await makeDriver(boss.token);
  const arrive = async (gate: { token: string }) =>
    (await api().post('/v1/scanner/rewards').set(bearer(gate.token)).send({ client_event_id: uuid(), qr: await d.qr(), outcome: 'POINTS_AND_CASH', ...trip() }).expect(201)).body;
  const put = (who: { token: string }, path: string, body: object) => api().put(`/v1/admin/branches/${tor.id}/${path}`).set(bearer(who.token)).send(body);
  return { boss, bus, main, tor, manager, station, gateA, gateT, d, arrive, put };
}
type W = Awaited<ReturnType<typeof world>>;

describe('a branch\'s own reward amounts', () => {
  let w: W;
  beforeEach(async () => { w = await world(); });

  it('points and trip cash set for a branch apply there only; cleared, the shared table applies again', async () => {
    const v0 = (await api().get('/v1/sync/bootstrap').set(bearer(w.gateA.token))).body.rules_version;
    await w.put(w.boss, `vehicles/${w.bus}`, { reward_points: 50, extra_points_max: 5 }).expect(200);
    const r = await w.put(w.boss, 'trip-rates', { vehicle_class_id: w.bus, nationality_id: trip().nationality_id, cash_minor: 150_00 }).expect(200);
    expect(r.body.vehicles.find((v: any) => v.id === w.bus)).toMatchObject({ reward_points: 30, own_points: 50, own_extra: 5 });
    expect(Number(r.body.rates[0].own_cash)).toBe(150_00);

    expect((await w.arrive(w.gateT)).granted).toEqual({ points: 50, cash_minor: 150_00 });
    expect((await w.arrive(w.gateA)).granted).toEqual({ points: 30, cash_minor: 100_00 });

    // What the cashier picks from, online and offline, is the branch's.
    const card = (await api().post('/v1/scanner/scan').set(bearer(w.gateT.token)).send({ qr: await w.d.qr() })).body;
    expect(card.options.vehicles[0]).toMatchObject({ reward_points: 50, extra_points_max: 5 });
    expect(Number(card.options.rates[0].cash_minor)).toBe(150_00);
    const boot = (await api().get('/v1/sync/bootstrap').set(bearer(w.gateT.token))).body;
    expect(boot.vehicle_classes.find((v: any) => v.id === w.bus).reward_points).toBe(50);
    expect(boot.rules_version).toBeGreaterThan(v0); // a new table version for offline tablets

    await w.put(w.boss, `vehicles/${w.bus}`, { reward_points: null }).expect(200);
    await w.put(w.boss, 'trip-rates', { vehicle_class_id: w.bus, nationality_id: trip().nationality_id, cash_minor: null }).expect(200);
    expect((await w.arrive(w.gateT)).granted).toEqual({ points: 30, cash_minor: 100_00 });
  });

  it('only the owner changes them; a branch manager sees their own branch', async () => {
    expect((await w.put(w.manager, `vehicles/${w.bus}`, { reward_points: 1 })).status).toBe(403);
    expect((await api().get(`/v1/admin/branches/${w.tor.id}/rewards`).set(bearer(w.manager.token))).status).toBe(200);
    expect((await api().get(`/v1/admin/branches/${w.main.id}/rewards`).set(bearer(w.manager.token))).body.code).toBe('OTHER_BRANCH');
    expect((await w.put(w.boss, 'trip-rates', { vehicle_class_id: w.bus, nationality_id: uuid(), cash_minor: 1 })).body.code).toBe('RATE_NOT_SET');
  });
});

describe('a branch\'s own visit meal', () => {
  it('the branch\'s list replaces the shared one there (an empty list = no meal); cleared, the shared meal again', async () => {
    const w = await world();
    const kind = async (code: string, name_ar: string) => (await api().post('/v1/admin/food/kinds').set(bearer(w.boss.token)).send({ code, name_ar, extra_max: 0, sort: 1 }).expect(201)).body.id;
    const tea = await kind('TEA', 'شاي'), sandwich = await kind('SANDWICH', 'ساندويتش');
    await api().put(`/v1/admin/vehicle-classes/${w.bus}/food`).set(bearer(w.boss.token)).send({ items: [{ food_kind_id: tea, qty: 1 }] }).expect(200);
    const food = (visit: any) => (visit.food ?? []).map((f: any) => [f.name_ar, f.qty]);

    await w.put(w.boss, `vehicles/${w.bus}/meal`, { items: [{ food_kind_id: sandwich, qty: 2 }] }).expect(200);
    expect(food(await w.arrive(w.gateT))).toEqual([['ساندويتش', 2]]);
    expect(food(await w.arrive(w.gateA))).toEqual([['شاي', 1]]);
    await w.put(w.boss, `vehicles/${w.bus}/meal`, { items: [] }).expect(200);
    expect(food(await w.arrive(w.gateT))).toEqual([]);
    await w.put(w.boss, `vehicles/${w.bus}/meal`, { items: null }).expect(200);
    expect(food(await w.arrive(w.gateT))).toEqual([['شاي', 1]]);
    expect((await w.put(w.boss, `vehicles/${w.bus}/meal`, { items: [{ food_kind_id: uuid(), qty: 1 }] })).status).toBe(400);
  });
});

describe('stock per branch', () => {
  it('each branch counts its own counter: handovers, materials kept, and the stock summary stay in the branch', async () => {
    const w = await world();
    const material = async (body: object) => (await api().post('/v1/admin/stock-materials').set(bearer(w.boss.token)).send(body).expect(201)).body.id as string;
    const sugar = await material({ name_ar: 'سكر', station: 'drinks', measure: 'weight' });
    const fish = await material({ name_ar: 'سمك', station: 'drinks', measure: 'count', unit_ar: 'كيلو', branch_ids: [w.tor.id] });
    const a1 = await w.station('مشروبات الرئيسي 1', 'drinks');
    const a2 = await w.station('مشروبات الرئيسي 2', 'drinks');
    const t1 = await w.station('مشروبات الطور', 'drinks', w.tor.id);
    const form = async (who: { token: string }) => (await api().get('/v1/scanner/reports/form').set(bearer(who.token))).body;
    const report = (who: { token: string }, body: object) => api().post('/v1/scanner/reports').set(bearer(who.token)).send({ client_key: uuid(), ...body });

    // Materials kept: the Tor counter has the fish too.
    expect((await form(a1)).materials.map((m: any) => m.name_ar)).toEqual(['سكر']);
    expect((await form(t1)).materials.map((m: any) => m.name_ar).sort()).toEqual(['سكر', 'سمك']);
    expect((await report(a1, { kind: 'stock_in', lines: [{ material_id: fish, qty: 2 }] })).status).toBe(400);

    // What the main cashier left waits for the main branch's next cashier only.
    const left = await report(a1, { kind: 'stock_count', lines: [{ material_id: sugar, qty: 3 }] });
    expect(left.status, JSON.stringify(left.body)).toBe(201);
    expect((await form(t1)).handover).toBeNull();
    expect((await form(a2)).handover.id).toBe(left.body.id);
    await report(t1, { kind: 'shift_in', lines: [{ material_id: sugar, qty: 7 }, { material_id: fish, qty: 1 }] }).then((r) => expect(r.status).toBe(201));
    expect((await form(a2)).handover.id).toBe(left.body.id); // the Tor receipt did not answer it

    // The summary is per branch.
    const pending = (await api().get('/v1/admin/staff-reports?status=pending').set(bearer(w.boss.token))).body.items ?? [];
    for (const r of pending) await api().post(`/v1/admin/staff-reports/${r.id}/approve`).set(bearer(w.boss.token)).send({});
    await api().post(`/v1/admin/staff-reports/${left.body.id}/approve`).set(bearer(w.boss.token)).send({});
    const summary = async (branch?: string, who = w.boss) =>
      (await api().get(`/v1/admin/staff-reports/stock?station=drinks${branch ? `&branch_id=${branch}` : ''}`).set(bearer(who.token))).body;
    const last = (s: any, name: string) => s.materials.find((m: any) => m.name_ar === name)?.last_count?.qty;
    expect(Number(last(await summary(), 'سكر'))).toBe(3);
    expect((await summary()).materials.map((m: any) => m.name_ar)).toEqual(['سكر']);
    expect(Number(last(await summary(w.tor.id), 'سكر'))).toBe(7);
    expect(Number(last(await summary(undefined, w.manager), 'سمك'))).toBe(1); // a branch manager sees their own branch
    // The shifts of a counter are per branch too.
    const shifts = (await api().get(`/v1/admin/shift-analysis/shifts?station=drinks&branch_id=${w.tor.id}`).set(bearer(w.boss.token))).body;
    expect(shifts.map((s: any) => s.scanner_name)).toEqual(['مشروبات الطور']);
  });
});
