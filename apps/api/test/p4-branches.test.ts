import { BRANCH_SETTING_KEYS } from '@tf/domain';
import { beforeEach, describe, expect, it } from 'vitest';
import { pool, tx } from '../src/db.js';
import { runAnomalyDetection } from '../src/worker/anomaly.js';
import { cleanup } from '../src/worker/jobs.js';
import { api, bearer, makeAdmin, makeDriver, makeScanner, makeVehicleClass, owner as db, resetDb, trip, uuid } from './helpers.js';

/** Test campaign phase 4: branches and settings. */

type Tree = Record<string, unknown>;
/** Every leaf of a settings value: "offline.maxOfflineHours" → 24. */
function leaves(v: unknown, path = ''): Record<string, unknown> {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    return Object.assign({}, ...Object.entries(v as Tree).map(([k, x]) => leaves(x, path ? `${path}.${k}` : k)));
  }
  return { [path]: v };
}
/** A value of the same kind, different from the one given (numbers: + step; switches: the other side). */
function other(v: unknown, step: number): unknown {
  if (typeof v === 'number') return v + step;
  if (typeof v === 'boolean') return step === 1 ? !v : v;
  if (v === 'auto') return step === 1 ? 'manual' : 'auto';
  if (v === 'manual') return step === 1 ? 'auto' : 'manual';
  if (v && typeof v === 'object' && !Array.isArray(v)) return Object.fromEntries(Object.entries(v as Tree).map(([k, x]) => [k, other(x, step)]));
  return v;
}

async function world() {
  await resetDb({ cooldownMinutes: 0 });
  const boss = await makeAdmin();
  const B = bearer(boss.token);
  await makeVehicleClass(boss.token, 30, 100_00, 'BUS');
  const main = (await api().get('/v1/admin/branches').set(B)).body[0];
  const tor = (await api().post('/v1/admin/branches').set(B).send({ name_ar: 'فرع الطور' }).expect(201)).body;
  const gateA = await makeScanner(boss.token, 'بوابة الرئيسي');
  const gateT = await makeScanner(boss.token, 'بوابة الطور', tor.id);
  const own = (settings: object) => api().put(`/v1/admin/branches/${tor.id}/settings`).set(B).send({ settings });
  const shared = (settings: object) => api().patch('/v1/admin/settings').set(B).send({ settings });
  const boot = async (gate: { token: string }) => (await api().get('/v1/sync/bootstrap').set(bearer(gate.token)).expect(200)).body.settings as Tree;
  return { boss, B, main, tor, gateA, gateT, own, shared, boot };
}
type W = Awaited<ReturnType<typeof world>>;

describe('phase 4: every setting a branch may set (T4-01, T4-02)', () => {
  it('set for the branch = the branch\'s value; the shared value changing does not move it; cleared = the shared value again', async () => {
    const w = await world();
    const start = (await api().get('/v1/admin/settings').set(w.B).expect(200)).body.settings as Tree;
    const pick = (step: number) => Object.fromEntries(BRANCH_SETTING_KEYS.map((k) => [k, other(start[k], step)]));
    const ownValues = pick(1);
    const r = await w.own(ownValues);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const s2 = await w.shared(pick(2));
    expect(s2.status, JSON.stringify(s2.body)).toBe(200);
    const newShared = (await api().get('/v1/admin/settings').set(w.B)).body.settings as Tree;

    const only = (t: Tree) => leaves(Object.fromEntries(BRANCH_SETTING_KEYS.map((k) => [k, t[k]])));
    const tor = only(await w.boot(w.gateT));
    const main = only(await w.boot(w.gateA));
    const want = only(ownValues);
    const wrong = Object.keys(want).filter((k) => tor[k] !== want[k]).map((k) => `${k}: tor=${tor[k]} want=${want[k]}`);
    expect(wrong, 'the branch\'s own values').toEqual([]);
    const shared = only(newShared);
    expect(Object.keys(shared).filter((k) => main[k] !== shared[k]), 'the main branch follows the shared values').toEqual([]);
    // some leaves really differ between the two (the test is not empty)
    expect(Object.keys(want).filter((k) => tor[k] !== main[k]).length).toBeGreaterThan(Object.keys(want).length / 2);

    // cleared: every key follows the shared value again
    await w.own({}).expect(200);
    const back = only(await w.boot(w.gateT));
    expect(Object.keys(shared).filter((k) => back[k] !== shared[k])).toEqual([]);
  });

  it('a key of a group left out by the branch follows the shared value of that key, also after the shared one changes', async () => {
    const w = await world();
    await w.own({ offline: { maxGrantsPerDevice: 7 } }).expect(200);
    await w.shared({ offline: { maxOfflineHours: 30 } }).expect(200);
    expect(await w.boot(w.gateT)).toMatchObject({ offline: { maxGrantsPerDevice: 7, maxOfflineHours: 30 } });
  });
});

describe('phase 4: the worker follows each branch\'s settings', () => {
  let w: W;
  beforeEach(async () => { w = await world(); });

  it('the memory of used codes lasts as long as the longest offline window of any branch', async () => {
    const d = await makeDriver(w.boss.token);
    await api().post('/v1/scanner/rewards').set(bearer(w.gateT.token)).send({ client_event_id: uuid(), qr: await d.qr(), outcome: 'POINTS', ...trip() }).expect(201);
    await db.query(`UPDATE qr_nonce_uses SET used_at = now() - interval '100 hours'`);
    const run = async () => { const c = await pool.connect(); try { await cleanup(c); } finally { c.release(); } };
    const left = async () => (await db.query(`SELECT count(*)::int AS n FROM qr_nonce_uses`)).rows[0].n;
    await w.own({ offline: { maxOfflineHours: 168 } }).expect(200); // the Tor tablets may stay offline a week
    await run();
    expect(await left()).toBe(1);
    await w.own({}).expect(200); // back to the shared 24 hours
    await run();
    expect(await left()).toBe(0);
  });

  it('«visit right after the wait» uses each branch\'s wait, and visits in one branch only', async () => {
    await w.shared({ cooldownMinutes: 60 }).expect(200);
    await w.own({ cooldownMinutes: 0 }).expect(200);
    const quick = await makeDriver(w.boss.token); // 4 visits minutes apart in the Tor branch, where there is no wait
    const mixed = await makeDriver(w.boss.token); // main and Tor in turn, 62 minutes apart
    for (let i = 0; i < 4; i++) {
      await api().post('/v1/scanner/rewards').set(bearer(w.gateT.token)).send({ client_event_id: uuid(), qr: await quick.qr(), outcome: 'POINTS', ...trip() }).expect(201);
    }
    await db.query(`UPDATE visits SET occurred_at = now() - make_interval(mins => (5 * r)::int) FROM (
      SELECT id, row_number() OVER (ORDER BY occurred_at) AS r FROM visits WHERE driver_id = $1) x WHERE visits.id = x.id`, [quick.id]);
    // the mixed driver: made at the Tor gate (no wait there), then half moved to the main branch, 62 minutes apart
    for (let i = 0; i < 6; i++) {
      await api().post('/v1/scanner/rewards').set(bearer(w.gateT.token)).send({ client_event_id: uuid(), qr: await mixed.qr(), outcome: 'POINTS', ...trip() }).expect(201);
    }
    await db.query(`UPDATE visits SET occurred_at = now() - make_interval(mins => (62 * r)::int), branch_id = CASE WHEN r % 2 = 0 THEN $2::uuid ELSE branch_id END FROM (
      SELECT id, row_number() OVER (ORDER BY occurred_at) AS r FROM visits WHERE driver_id = $1) x WHERE visits.id = x.id`, [mixed.id, w.main.id]);
    await tx((c) => runAnomalyDetection(c));
    const edge = (await db.query(`SELECT subject_id FROM anomaly_alerts WHERE rule = 'COOLDOWN_EDGE'`)).rows.map((r) => r.subject_id);
    expect(edge).toContain(quick.id);
    expect(edge).not.toContain(mixed.id);
  });

  it('«tablet offline too long» uses its branch\'s offline window', async () => {
    await w.own({ offline: { maxOfflineHours: 168 } }).expect(200);
    await db.query(`UPDATE scanner_devices SET last_sync_at = now() - interval '30 hours'`);
    await tx((c) => runAnomalyDetection(c));
    const long = (await db.query(`SELECT d.branch_id FROM anomaly_alerts a JOIN scanner_devices d ON d.id::text = a.subject_id::text WHERE a.rule = 'DEVICE_OFFLINE_LONG'`)).rows.map((r) => r.branch_id);
    expect(long).toContain(w.main.id);
    expect(long).not.toContain(w.tor.id);
  });
});
