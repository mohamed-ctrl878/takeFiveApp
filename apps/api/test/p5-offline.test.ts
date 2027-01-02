import { beforeEach, describe, expect, it } from 'vitest';
import { api, bearer, makeAdmin, makeDriver, makeItem, makeScanner, makeVehicleClass, owner as db, resetDb, trip, uuid } from './helpers.js';

/** Test campaign phase 5: the cashier tablet without internet, and what it uploads later. */

type Scanner = Awaited<ReturnType<typeof makeScanner>>;
type Driver = Awaited<ReturnType<typeof makeDriver>>;
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

const reward = async (s: Scanner, d: Driver, at: Date, outcome = 'POINTS', extra: object = {}) => ({
  client_event_id: uuid(), type: 'REWARD', device_id: s.deviceId, scanner_member_id: s.id, occurred_at: at.toISOString(),
  rules_version: 1, driver_proof: { qr: await d.qr(at.getTime() / 1000) }, payload: { outcome, ...trip(), ...extra },
});
const purchase = async (s: Scanner, d: Driver, at: Date, itemId: string, qty: number, payAsset = 'POINTS') => ({
  client_event_id: uuid(), type: 'PURCHASE', device_id: s.deviceId, scanner_member_id: s.id, occurred_at: at.toISOString(),
  driver_proof: { qr: await d.qr(at.getTime() / 1000) }, payload: { items: [{ item_id: itemId, qty }], pay_asset: payAsset },
});
const upload = async (s: Scanner, events: unknown[]) => {
  const r = await api().post('/v1/sync/events').set(bearer(s.token)).send({ events });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return (r.body.results as { status: string; reason_code?: string }[]).map((x) => x.status === 'accepted' ? 'accepted' : x.reason_code ?? x.status);
};
const bootstrap = (s: Scanner) => api().get('/v1/sync/bootstrap').set(bearer(s.token)).expect(200);

async function world(settings: Record<string, unknown> = {}) {
  await resetDb({ cooldownMinutes: 0, ...settings });
  const admin = await makeAdmin();
  const vc = await makeVehicleClass(admin.token, 30, 80_00);
  const gate = await makeScanner(admin.token, 'بوابة');
  const drivers = await Promise.all(Array.from({ length: 4 }, () => makeDriver(admin.token, vc)));
  const started = await bootstrap(gate); // the tablet was online, then the connection went
  void started;
  await db.query(`UPDATE scanner_devices SET last_sync_at = now() - interval '3 hours'`);
  await db.query(`UPDATE scanner_device_syncs SET at = now() - interval '3 hours'`).catch(() => undefined);
  await db.query(`UPDATE user_status_events SET at = at - interval '1 day'`);
  await db.query(`UPDATE driver_devices SET approved_at = approved_at - interval '1 day'`);
  return { admin, vc, gate, drivers };
}

describe('phase 5: the tablet\'s offline limits (T5-01, T5-04)', () => {
  it('opening the app online refreshes the data before uploading: the saved events still count against the limit', async () => {
    const w = await world({ offline: { maxGrantsPerDevice: 2 } });
    const saved = [];
    for (const [i, d] of w.drivers.slice(0, 3).entries()) saved.push(await reward(w.gate, d, minutesAgo(60 - i * 10)));
    await bootstrap(w.gate); // the app opens: it refreshes first...
    expect(await upload(w.gate, saved)).toEqual(['accepted', 'accepted', 'CAP_EXCEEDED']); // ...then uploads
  });

  it('the saved events uploaded in two parts with a refresh between: still one limit', async () => {
    const w = await world({ offline: { maxGrantsPerDevice: 2 } });
    const e = [];
    for (const [i, d] of w.drivers.slice(0, 3).entries()) e.push(await reward(w.gate, d, minutesAgo(60 - i * 10)));
    expect(await upload(w.gate, e.slice(0, 2))).toEqual(['accepted', 'accepted']);
    await bootstrap(w.gate);
    expect(await upload(w.gate, e.slice(2))).toEqual(['CAP_EXCEEDED']);
  });

  it('the cash limit of the tablet, the same way', async () => {
    const w = await world({ offline: { maxGrantsPerDevice: 100, maxCashPerDeviceMinor: 100_00 } });
    const e = [await reward(w.gate, w.drivers[0]!, minutesAgo(50), 'POINTS_AND_CASH'), await reward(w.gate, w.drivers[1]!, minutesAgo(40), 'POINTS_AND_CASH')];
    await bootstrap(w.gate);
    expect(await upload(w.gate, e)).toEqual(['accepted', 'CAP_EXCEEDED']);
  });

  it('a new offline stretch after the tablet came back starts a new count', async () => {
    const w = await world({ offline: { maxGrantsPerDevice: 2 } });
    const before = [await reward(w.gate, w.drivers[0]!, minutesAgo(120)), await reward(w.gate, w.drivers[1]!, minutesAgo(110))];
    expect(await upload(w.gate, before)).toEqual(['accepted', 'accepted']);
    await bootstrap(w.gate); // online again: the stretch ended
    await new Promise((r) => setTimeout(r, 20));
    const after = [await reward(w.gate, w.drivers[2]!, new Date(Date.now() + 5)), await reward(w.gate, w.drivers[3]!, new Date(Date.now() + 10))];
    await new Promise((r) => setTimeout(r, 30));
    expect(await upload(w.gate, after)).toEqual(['accepted', 'accepted']);
  });

  it('a driver\'s offline purchases at a counter: one limit for the stretch, also with a refresh between', async () => {
    const w = await world({ offline: { purchaseCapPointsPerDriver: 15 } });
    const bar = await makeScanner(w.admin.token, 'مشروبات');
    await api().patch(`/v1/admin/staff/${bar.id}`).set(bearer(w.admin.token)).send({ station: 'drinks' }).expect(200);
    await bootstrap(bar);
    await db.query(`UPDATE scanner_device_syncs SET at = now() - interval '3 hours'`).catch(() => undefined);
    await db.query(`UPDATE scanner_devices SET last_sync_at = now() - interval '3 hours' WHERE id = $1`, [bar.deviceId]);
    const d = w.drivers[0]!;
    await api().post(`/v1/admin/drivers/${d.id}/grants`).set(bearer(w.admin.token)).set('Idempotency-Key', uuid()).send({ asset: 'POINTS', amount: 100 }).expect(201);
    const tea = await makeItem(w.admin.token, 10, null);
    const e = [await purchase(bar, d, minutesAgo(50), tea, 1), await purchase(bar, d, minutesAgo(40), tea, 1)];
    await bootstrap(bar);
    expect(await upload(bar, e)).toEqual(['accepted', 'CAP_EXCEEDED']);
  });
});

describe('phase 5: what a tablet may upload', () => {
  it('T5-03: a reward given online, and an offline one for the same driver inside the wait: the later one is a conflict', async () => {
    const w = await world({ cooldownMinutes: 60 });
    const d = w.drivers[0]!;
    await api().post('/v1/scanner/rewards').set(bearer(w.gate.token)).send({ client_event_id: uuid(), qr: await d.qr(), outcome: 'POINTS', ...trip() }).expect(201);
    const other = await makeScanner(w.admin.token, 'بوابة 2');
    await bootstrap(other);
    expect(await upload(other, [await reward(other, d, minutesAgo(20))])).toEqual(['COOLDOWN_CONFLICT']);
    expect(await upload(other, [await reward(other, w.drivers[1]!, minutesAgo(20))])).toEqual(['accepted']);
  });

  it('a gate cashier\'s sale («بيع من الاستراحة»): allowed online and offline alike', async () => {
    const w = await world();
    const d = w.drivers[0]!;
    await api().post(`/v1/admin/drivers/${d.id}/grants`).set(bearer(w.admin.token)).set('Idempotency-Key', uuid()).send({ asset: 'POINTS', amount: 100 }).expect(201);
    const tea = await makeItem(w.admin.token, 10, null);
    expect((await api().post('/v1/scanner/orders').set(bearer(w.gate.token))
      .send({ client_event_id: uuid(), qr: await d.qr(), pay_asset: 'POINTS', items: [{ item_id: tea, qty: 1 }] })).status).toBe(201);
    expect(await upload(w.gate, [await purchase(w.gate, d, minutesAgo(10), tea, 1)])).toEqual(['accepted']);
  });

  it('T5-05: in a branch where the gate cashier types the amount, an offline reward is not given by itself', async () => {
    const w = await world();
    const main = (await api().get('/v1/admin/branches').set(bearer(w.admin.token))).body[0];
    await api().put(`/v1/admin/branches/${main.id}/settings`).set(bearer(w.admin.token)).send({ settings: { gateMode: 'manual' } }).expect(200);
    const r = await upload(w.gate, [await reward(w.gate, w.drivers[0]!, minutesAgo(10), 'POINTS_AND_CASH')]);
    expect(r[0]).not.toBe('accepted');
    expect(Number((await db.query(`SELECT count(*) FROM visits`)).rows[0].count)).toBe(0);
  });

  it('an item not sold in the tablet\'s branch is refused when uploaded', async () => {
    const w = await world();
    const tor = (await api().post('/v1/admin/branches').set(bearer(w.admin.token)).send({ name_ar: 'فرع الطور' }).expect(201)).body;
    const bar = await makeScanner(w.admin.token, 'مشروبات');
    await api().patch(`/v1/admin/staff/${bar.id}`).set(bearer(w.admin.token)).send({ station: 'drinks' }).expect(200);
    await bootstrap(bar);
    const d = w.drivers[0]!;
    await api().post(`/v1/admin/drivers/${d.id}/grants`).set(bearer(w.admin.token)).set('Idempotency-Key', uuid()).send({ asset: 'POINTS', amount: 100 }).expect(201);
    const torTea = (await api().post('/v1/admin/catalog-items').set(bearer(w.admin.token)).send({ name_ar: 'شاي الطور', price_points: 10, branch_ids: [tor.id] }).expect(201)).body.id;
    expect(await upload(bar, [await purchase(bar, d, minutesAgo(5), torTea, 1)])).toEqual(['ITEM_UNAVAILABLE']);
  });

  it('T5-02: the same upload sent twice at once, and events out of order: each counted once, in the order they happened', async () => {
    const w = await world({ cooldownMinutes: 60 });
    const d = w.drivers[0]!;
    const late = await reward(w.gate, d, minutesAgo(10));
    const early = await reward(w.gate, d, minutesAgo(50));
    const [a, b] = await Promise.all([
      api().post('/v1/sync/events').set(bearer(w.gate.token)).send({ events: [late, early] }),
      api().post('/v1/sync/events').set(bearer(w.gate.token)).send({ events: [late, early] }),
    ]);
    const ok = [a, b].filter((r) => r.status === 200);
    expect(ok.length).toBeGreaterThan(0);
    for (const r of ok) {
      const by = Object.fromEntries(r.body.results.map((x: any) => [x.client_event_id, x.status === 'accepted' ? 'accepted' : x.reason_code]));
      expect(by[early.client_event_id]).toBe('accepted');
      expect(by[late.client_event_id]).toBe('COOLDOWN_CONFLICT');
    }
    expect(Number((await db.query(`SELECT count(*) FROM visits WHERE driver_id = $1`, [d.id])).rows[0].count)).toBe(1);
    expect(Number((await db.query(`SELECT count(*) FROM flagged_events`)).rows[0].count)).toBe(1);
  });
});

void beforeEach;
