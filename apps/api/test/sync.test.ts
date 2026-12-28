import { beforeEach, describe, expect, it } from 'vitest';
import { api, bearer, makeAdmin, makeDriver, makeItem, makeScanner, makeVehicleClass, owner, resetDb, trip, uuid } from './helpers.js';

type Scanner = Awaited<ReturnType<typeof makeScanner>>;
type Driver = Awaited<ReturnType<typeof makeDriver>>;

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

async function rewardEvent(s: Scanner, d: Driver, at: Date, outcome = 'POINTS_AND_CASH', id = uuid()) {
  return {
    client_event_id: id, type: 'REWARD', device_id: s.deviceId, scanner_member_id: s.id, occurred_at: at.toISOString(),
    rules_version: 1, driver_proof: { qr: await d.qr(at.getTime() / 1000) }, payload: { outcome, ...trip() },
  };
}
async function purchaseEvent(s: Scanner, d: Driver, at: Date, itemId: string, qty: number, payAsset = 'POINTS') {
  return {
    client_event_id: uuid(), type: 'PURCHASE', device_id: s.deviceId, scanner_member_id: s.id, occurred_at: at.toISOString(),
    driver_proof: { qr: await d.qr(at.getTime() / 1000) }, payload: { items: [{ item_id: itemId, qty }], pay_asset: payAsset },
  };
}
const upload = (s: Scanner, events: unknown[]) => api().post('/v1/sync/events').set(bearer(s.token)).send({ events });
const wallet = async (d: Driver) => (await api().get('/v1/driver/wallet').set(bearer(d.token))).body;
const txnCount = async () => Number((await owner.query(`SELECT count(*) FROM ledger_transactions`)).rows[0].count);

async function world(settings: Record<string, unknown> = {}) {
  await resetDb(settings);
  const admin = await makeAdmin();
  const vc = await makeVehicleClass(admin.token, 30, 8000);
  const s1 = await makeScanner(admin.token, 'ماسح 1');
  const s2 = await makeScanner(admin.token, 'ماسح 2');
  const driver = await makeDriver(admin.token, vc);
  // Devices took their last bootstrap 3 hours ago, then went offline.
  await owner.query(`UPDATE scanner_devices SET last_sync_at = now() - interval '3 hours'`);
  // Approval events must predate the offline events being replayed.
  await owner.query(`UPDATE user_status_events SET at = at - interval '1 day'`);
  await owner.query(`UPDATE driver_devices SET approved_at = approved_at - interval '1 day'`);
  return { admin, vc, s1, s2, driver };
}

describe('bootstrap', () => {
  beforeEach(() => resetDb());
  it('returns directory, keys, rules, catalog, balances and the offline window', async () => {
    const { admin, s1, driver } = await world();
    await makeItem(admin.token, 10, 1500);
    const b = await api().get('/v1/sync/bootstrap').set(bearer(s1.token));
    expect(b.status).toBe(200);
    expect(b.body.full).toBe(true);
    expect(b.body.drivers).toHaveLength(1);
    expect(b.body.drivers[0].keys[0].kid).toBe(driver.kid);
    expect(b.body.drivers[0]).not.toHaveProperty('license_no');
    expect(b.body.rules_version).toBeGreaterThan(0);
    expect(b.body.catalog).toHaveLength(1);
    expect(new Date(b.body.offline_valid_until).getTime()).toBeGreaterThan(Date.now() + 23 * 3600_000);
    const delta = await api().get(`/v1/sync/bootstrap?cursor=${encodeURIComponent(b.body.cursor)}`).set(bearer(s1.token));
    expect(delta.body.drivers).toHaveLength(0);
  });
});

describe('offline sync — doc 06 §12 must-pass scenarios', () => {
  it('1. offline grant then sync: one transaction; retrying the sync creates none', async () => {
    const { s1, driver } = await world();
    const ev = await rewardEvent(s1, driver, minutesAgo(90));
    const before = await txnCount();
    const r1 = await upload(s1, [ev]);
    expect(r1.body.results[0].status).toBe('accepted');
    expect(await txnCount()).toBe(before + 1);
    const r2 = await upload(s1, [ev]);
    expect(r2.body.results[0]).toMatchObject({ status: 'accepted', replayed: true });
    expect(await txnCount()).toBe(before + 1);
    expect(await wallet(driver)).toMatchObject({ points: 30, cash_minor: 8000 });
  });

  it('2. two scanners reward the same driver offline: earliest wins, later is COOLDOWN_CONFLICT', async () => {
    const { s1, s2, driver } = await world();
    const early = await rewardEvent(s1, driver, minutesAgo(120));
    const late = await rewardEvent(s2, driver, minutesAgo(60));
    // Uploaded in occurred_at order. (If the later event had already been posted, the earlier one
    // would be the one flagged: a posted ledger entry is never reversed automatically.)
    const a = await upload(s1, [early]);
    const b = await upload(s2, [late]);
    expect(a.body.results[0].status).toBe('accepted');
    expect(b.body.results[0]).toMatchObject({ status: 'flagged', reason_code: 'COOLDOWN_CONFLICT' });
    expect((await wallet(driver)).points).toBe(30);
  });

  it('3. offline purchase above the real balance is flagged and the wallet is unchanged', async () => {
    const { admin, s1, driver } = await world({ offline: { purchaseCapPointsPerDriver: 10_000 } });
    const tea = await makeItem(admin.token, 10, null);
    await upload(s1, [await rewardEvent(s1, driver, minutesAgo(100), 'POINTS')]); // 30 points
    const r = await upload(s1, [await purchaseEvent(s1, driver, minutesAgo(50), tea, 5)]); // 50 points
    expect(r.body.results[0]).toMatchObject({ status: 'flagged', reason_code: 'INSUFFICIENT_FUNDS' });
    expect((await wallet(driver)).points).toBe(30);
    const ok = await upload(s1, [await purchaseEvent(s1, driver, minutesAgo(40), tea, 2)]);
    expect(ok.body.results[0].status).toBe('accepted');
    expect((await wallet(driver)).points).toBe(10);
  });

  it('4. driver suspended while the scanner was offline: events after the suspension are flagged', async () => {
    const { admin, s1, driver } = await world({ cooldownMinutes: 0 });
    const before = await rewardEvent(s1, driver, minutesAgo(120), 'POINTS');
    await api().post(`/v1/admin/drivers/${driver.id}/suspend`).set(bearer(admin.token)).send({ reason: 'مشبوه' });
    await owner.query(`UPDATE user_status_events SET at = now() - interval '90 minutes' WHERE status = 'suspended'`);
    const after = await rewardEvent(s1, driver, minutesAgo(60), 'POINTS');
    const r = await upload(s1, [before, after]);
    expect(r.body.results.map((x: { status: string }) => x.status)).toEqual(['accepted', 'flagged']);
    expect(r.body.results[1].reason_code).toBe('DRIVER_NOT_ACTIVE');
  });

  it('5. reward rules changed during the outage: server amounts win and the mismatch is recorded', async () => {
    const { admin, vc, s1, driver } = await world();
    const ev = await rewardEvent(s1, driver, minutesAgo(30));
    await api().patch(`/v1/admin/vehicle-classes/${vc}`).set(bearer(admin.token)).send({ reward_points: 50 });
    const r = await upload(s1, [ev]);
    expect(r.body.results[0].granted).toEqual({ points: 50, cash_minor: 8000 });
    const meta = (await owner.query(`SELECT meta FROM ledger_transactions WHERE kind = 'GRANT'`)).rows[0].meta;
    expect(meta.rules_version_mismatch.scanner_version).toBe(1);
  });

  it('6. a large backlog uploads in batches without duplicates', async () => {
    const { admin, s1, vc } = await world({ cooldownMinutes: 0, scannerDailyGrantCap: 10_000, scannerDailyCashCapMinor: 1e9,
      offline: { maxGrantsPerDevice: 10_000, maxCashPerDeviceMinor: 1e9 } });
    const drivers = await Promise.all(Array.from({ length: 5 }, () => makeDriver(admin.token, vc)));
    await owner.query(`UPDATE user_status_events SET at = at - interval '1 day' WHERE at > now() - interval '1 hour'`);
    await owner.query(`UPDATE driver_devices SET approved_at = approved_at - interval '1 day' WHERE approved_at > now() - interval '1 hour'`);
    const events = [];
    for (let i = 0; i < 400; i++) events.push(await rewardEvent(s1, drivers[i % 5]!, new Date(Date.now() - (170 - i * 0.4) * 60_000), 'POINTS'));
    const before = await txnCount();
    for (let i = 0; i < events.length; i += 200) {
      const r = await upload(s1, events.slice(i, i + 200));
      expect(r.status).toBe(200);
      expect(r.body.summary.accepted).toBe(200);
    }
    // the whole backlog again (e.g. the app lost its acks): nothing new
    for (let i = 0; i < events.length; i += 200) await upload(s1, events.slice(i, i + 200));
    expect(await txnCount()).toBe(before + 400);
  }, 120_000);

  it('7. upload interrupted and retried concurrently: no duplicate and no loss', async () => {
    const { s1, driver } = await world();
    const ev = await rewardEvent(s1, driver, minutesAgo(20));
    const results = await Promise.all([upload(s1, [ev]), upload(s1, [ev]), upload(s1, [ev])]);
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 200).length).toBeGreaterThanOrEqual(1);
    expect(await txnCount()).toBe(1);
    const again = await upload(s1, [ev]);
    expect(again.body.results[0]).toMatchObject({ status: 'accepted', replayed: true });
  });
});

describe('offline sync — validation and safety valves', () => {
  it('flags tampered proofs, implausible clocks, and QR reuse', async () => {
    const { s1, driver } = await world({ cooldownMinutes: 0 });
    const future = await rewardEvent(s1, driver, new Date(Date.now() + 10 * 60_000), 'POINTS');
    const ancient = await rewardEvent(s1, driver, minutesAgo(48 * 60), 'POINTS');
    const ev = await rewardEvent(s1, driver, minutesAgo(30), 'POINTS');
    const mismatch = { ...(await rewardEvent(s1, driver, minutesAgo(90), 'POINTS')), occurred_at: minutesAgo(10).toISOString() }; // QR 80 min old
    const reused = { ...ev, client_event_id: uuid() };
    const r = await upload(s1, [future, ancient, ev, mismatch, reused]);
    const byId = Object.fromEntries(r.body.results.map((x: { client_event_id: string }) => [x.client_event_id, x]));
    expect(byId[future.client_event_id].reason_code).toBe('CLOCK_SUSPECT');
    expect(byId[ancient.client_event_id].reason_code).toBe('CLOCK_SUSPECT');
    expect(byId[ev.client_event_id].status).toBe('accepted');
    expect(byId[mismatch.client_event_id].reason_code).toBe('QR_PROOF_INVALID');
    expect(byId[reused.client_event_id].reason_code).toBe('QR_REPLAYED');
  });

  it('enforces offline caps per device and disables offline cash purchases by default', async () => {
    const { admin, s1, vc } = await world({ cooldownMinutes: 0, offline: { maxGrantsPerDevice: 1 } });
    const d2 = await makeDriver(admin.token, vc);
    const d3 = await makeDriver(admin.token, vc);
    await owner.query(`UPDATE user_status_events SET at = at - interval '1 day' WHERE at > now() - interval '1 hour'`);
    await owner.query(`UPDATE driver_devices SET approved_at = approved_at - interval '1 day' WHERE approved_at > now() - interval '1 hour'`);
    const r = await upload(s1, [await rewardEvent(s1, d2, minutesAgo(30), 'POINTS'), await rewardEvent(s1, d3, minutesAgo(20), 'POINTS')]);
    expect(r.body.results[1].reason_code).toBe('CAP_EXCEEDED');
    const tea = await makeItem(admin.token, null, 100);
    const cash = await upload(s1, [await purchaseEvent(s1, d2, minutesAgo(10), tea, 1, 'EGP')]);
    expect(cash.body.results[0].reason_code).toBe('CAP_EXCEEDED');
  });

  it('a revoked scanner can still upload; events after revocation are flagged DEVICE_REVOKED', async () => {
    const { admin, s1, driver } = await world({ cooldownMinutes: 0 });
    const before = await rewardEvent(s1, driver, minutesAgo(60), 'POINTS');
    await api().post(`/v1/admin/scanner-devices/${s1.deviceId}/revoke`).set(bearer(admin.token));
    await owner.query(`UPDATE scanner_devices SET revoked_at = now() - interval '30 minutes' WHERE id = $1`, [s1.deviceId]);
    const after = await rewardEvent(s1, driver, minutesAgo(10), 'POINTS');
    const r = await upload(s1, [before, after]);
    expect(r.body.results.map((x: { status: string }) => x.status)).toEqual(['accepted', 'flagged']);
    expect(r.body.results[1].reason_code).toBe('DEVICE_REVOKED');
    // but it can no longer bootstrap or scan
    expect((await api().get('/v1/sync/bootstrap').set(bearer(s1.token))).status).toBe(403);
  });

  it('rejects events claiming another device or scanner', async () => {
    const { s1, s2, driver } = await world();
    const ev = await rewardEvent(s2, driver, minutesAgo(30));
    const r = await upload(s1, [ev]);
    expect(r.body.results[0]).toMatchObject({ status: 'flagged', reason_code: 'VALIDATION_FAILED' });
  });

  it('admin resolves flagged events: approve posts the transaction, reject does nothing', async () => {
    const { admin, s1, s2, driver } = await world();
    await upload(s1, [await rewardEvent(s1, driver, minutesAgo(120))]);
    const f = await upload(s2, [await rewardEvent(s2, driver, minutesAgo(60))]);
    const flagId = f.body.results[0].flagged_event_id;
    const list = await api().get('/v1/admin/flagged-events').set(bearer(admin.token));
    expect(list.body).toHaveLength(1);
    expect(list.body[0].reason_code).toBe('COOLDOWN_CONFLICT');
    const res = await api().post(`/v1/admin/flagged-events/${flagId}/resolve`).set(bearer(admin.token)).send({ action: 'approve', note: 'كانت زيارتين فعلاً' });
    expect(res.body.status).toBe('approved');
    expect(res.body.txn_id).toBeTruthy();
    expect(await wallet(driver)).toMatchObject({ points: 60, cash_minor: 16000 });
    const again = await api().post(`/v1/admin/flagged-events/${flagId}/resolve`).set(bearer(admin.token)).send({ action: 'reject' });
    expect(again.status).toBe(409);
    // the original client_event_id still returns the flag on re-upload
    const original = (await owner.query(`SELECT payload FROM flagged_events WHERE id = $1`, [flagId])).rows[0].payload;
    const reup = await upload(s2, [original]);
    expect(reup.body.results[0].status).toBe('flagged');
    const rec = await api().post('/v1/admin/reconcile').set(bearer(admin.token));
    expect(rec.body.ok).toBe(true);
  });
});
