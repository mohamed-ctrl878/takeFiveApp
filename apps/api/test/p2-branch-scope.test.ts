import { beforeAll, describe, expect, it } from 'vitest';
import { app, api, bearer, owner, resetDb, uuid } from './helpers.js';
import { factory, type Factory } from './factories.js';

/**
 * Phase 2, T2-02: a branch manager sees and decides only their own branch.
 * A day of work happens in the main branch only. The Tor manager then opens every admin page (also asking for the main
 * branch by name), and nothing that happened in the main branch may show: not one id of it. Then the Tor manager tries to
 * decide each kind of request of the main branch: refused, and nothing changes.
 */

const ACTIVITY = ['flagged_events', 'food_extra_requests', 'grant_requests', 'ledger_transactions', 'manual_identifications', 'orders',
  'qr_scans', 'scanner_devices', 'staff_reports', 'visits', 'withdrawals'];

function adminGets(): string[] {
  const admin = (app as any)._router.stack.find((l: any) => l.name === 'router' && String(l.regexp).includes('admin'));
  const out: string[] = [];
  for (const l of admin.handle.stack) if (l.route?.methods.get && !l.route.path.includes(':')) out.push(`/v1/admin${l.route.path}`);
  return [...out, '/v1/admin/withdrawals'];
}

describe('phase 2: a branch manager is kept to their own branch', () => {
  let ids: Set<string>;
  let mainId: string;
  let torBoss: { token: string };
  let ownerToken: string;
  let req: Record<string, string>;
  let mainGate: { id: string; deviceId: string };
  let f: Factory;
  let torId: string;

  beforeAll(async () => {
    await resetDb({ cooldownMinutes: 0, grantNoApproval: { points: 0, cashMinor: 0 }, gateDailyExtraCap: { points: 0, cashMinor: 0 } });
    f = await factory();
    ownerToken = f.boss.token;
    mainId = (await f.mainBranch()).id;
    const tor = await f.branch('طور');
    torId = tor.id;
    const torManager = await f.manager();
    await owner.query(`UPDATE users SET branch_id = $1 WHERE id = $2`, [tor.id, torManager.id]);
    torBoss = torManager;

    // A day in the main branch: rewards, an extra and a deduction to the administration, a cash-out, a sale, a meal, an
    // extra meal asked for, a cash report, a manual identification request.
    const v = await f.vehicle(30, 100_00);
    const sand = await f.foodKind('سندوتش', 'food', 0);
    await f.meal(v.id, [{ food_kind_id: sand.id, qty: 1 }]);
    const water = await f.item('مياه', 5);
    const gate = await f.cashier('gate');
    mainGate = gate;
    const cook = await f.cashier('food');
    const d = await f.driver({ points: 500 });
    const d2 = await f.driver();
    const trip = { vehicle_class_id: v.id, nationality_id: v.nationalityId };
    await f.must(await f.reward(gate, d, { outcome: 'POINTS_AND_CASH', ...trip, extra: { points: 20, cash_minor: 0, reason: 'وفد كبير' } }));
    await f.must(await f.reward(gate, d2, { outcome: 'POINTS_AND_CASH', ...trip, cash_out: true }));
    const deduct = await f.must(await api().post('/v1/scanner/grant-requests').set(bearer(gate.token))
      .send({ client_key: uuid(), direction: 'deduct', driver_id: d.id, asset: 'POINTS', amount: 5, reason: 'أُضيفت بالخطأ' }));
    await f.must(await api().post('/v1/scanner/orders').set(bearer(gate.token))
      .send({ client_event_id: uuid(), qr: await d.qr(), pay_asset: 'POINTS', items: [{ item_id: water, qty: 1 }] }));
    const qr = await d.qr();
    await f.must(await api().post('/v1/scanner/kitchen/scan').set(bearer(cook.token)).send({ qr }), 200);
    const extra = await f.must(await api().post('/v1/scanner/kitchen/extra-requests').set(bearer(cook.token))
      .send({ client_key: uuid(), qr, lines: [{ item_id: sand.itemId, qty: 3 }], reason: 'وفد كبير' }));
    const cash = await f.must(await f.report(gate, { kind: 'cash_in', amount_minor: 1_000_00 }));
    const manual = await f.must(await api().post('/v1/scanner/manual/requests').set(bearer(gate.token))
      .send({ client_key: uuid(), token: `TFMAN-${uuid().replace(/-/g, '')}`, driver_id: d2.id, reason: 'نسي الرقم السري' }));
    const pendingGrant = (await owner.query(`SELECT id FROM grant_requests WHERE status = 'pending' AND direction = 'add' LIMIT 1`)).rows[0]?.id;
    const wd = (await owner.query(`SELECT id FROM withdrawals LIMIT 1`)).rows[0]?.id;
    req = { grant: pendingGrant, deduct: deduct.request?.id ?? deduct.id, extra: extra.id, cash: cash.id, manual: manual.id, withdrawal: wd };

    ids = new Set<string>();
    for (const t of ACTIVITY) for (const r of (await owner.query(`SELECT ${t === 'qr_scans' ? 'nonce' : 'id'}::text AS id FROM ${t} WHERE branch_id = $1`, [mainId])).rows) ids.add(r.id);
    for (const r of (await owner.query(`SELECT id::text FROM users WHERE role = 'scanner' AND branch_id = $1`, [mainId])).rows) ids.add(r.id);
  }, 120_000);

  it('the day really happened in the main branch (every kind of record the test relies on)', async () => {
    for (const [k, v] of Object.entries(req)) expect(v, k).toBeTruthy();
    const kinds = await owner.query(
      `SELECT t, n FROM (VALUES ${ACTIVITY.map((t) => `('${t}', (SELECT count(*) FROM ${t} WHERE branch_id = $1))`).join(', ')}) x(t, n)`, [mainId]);
    const empty = kinds.rows.filter((r) => Number(r.n) === 0).map((r) => r.t);
    expect(empty).toEqual(['flagged_events']); // nothing flagged on a normal day
  });

  it('every admin page, as the Tor manager, shows nothing of the main branch, even when asked for it by name', async () => {
    const leaks: string[] = [];
    let ownerSaw = 0;
    for (const path of adminGets()) {
      for (const q of ['', `?branch_id=${mainId}`]) {
        const r = await api().get(path + q).set(bearer(torBoss.token));
        expect(r.status, `${path}${q}`).toBeLessThan(500);
        if (path.endsWith('/audit-logs')) { expect(r.status).toBe(403); continue; } // covers every branch: closed to a branch manager
        const text = JSON.stringify(r.body);
        const found = [...ids].filter((id) => text.includes(id));
        if (found.length) leaks.push(`${path}${q}: ${found.length} ids of the main branch`);
      }
      const asOwner = JSON.stringify((await api().get(path).set(bearer(ownerToken))).body);
      if ([...ids].some((id) => asOwner.includes(id))) ownerSaw++;
    }
    expect(leaks).toEqual([]);
    expect(ownerSaw).toBeGreaterThan(5); // the same pages do show the main branch to the owner: the check is not empty
  });

  it('the main branch own settings and amounts are not for the Tor manager', async () => {
    for (const p of [`/v1/admin/branches/${mainId}/settings`, `/v1/admin/branches/${mainId}/rewards`]) {
      expect([403, 404], p).toContain((await api().get(p).set(bearer(torBoss.token))).status);
    }
    expect([403, 404]).toContain((await api().get(`/v1/admin/withdrawals/${req.withdrawal}`).set(bearer(torBoss.token))).status);
  });

  it('every decision on a main branch request is refused to the Tor manager, and changes nothing', async () => {
    const snapshot = async () => (await owner.query(
      `SELECT (SELECT json_agg(status ORDER BY id) FROM grant_requests) g, (SELECT json_agg(status ORDER BY id) FROM food_extra_requests) f,
              (SELECT json_agg(status ORDER BY id) FROM staff_reports) s, (SELECT json_agg(status ORDER BY id) FROM manual_identifications) m,
              (SELECT json_agg(status ORDER BY id) FROM withdrawals) w, (SELECT count(*) FROM ledger_transactions) l,
              (SELECT json_agg(status ORDER BY id) FROM users WHERE role = 'scanner') u, (SELECT json_agg(status ORDER BY id) FROM scanner_devices) d`)).rows[0];
    const before = await snapshot();
    const tries: [string, object][] = [
      [`/v1/admin/grant-requests/${req.grant}/approve`, {}], [`/v1/admin/grant-requests/${req.grant}/reject`, { reason: 'لا' }],
      [`/v1/admin/grant-requests/${req.deduct}/approve`, {}],
      [`/v1/admin/food-requests/${req.extra}/approve`, {}], [`/v1/admin/food-requests/${req.extra}/reject`, { reason: 'لا' }],
      [`/v1/admin/staff-reports/${req.cash}/approve`, {}], [`/v1/admin/staff-reports/${req.cash}/reject`, { note: 'لا يوجد' }],
      [`/v1/admin/identify-requests/${req.manual}/approve`, {}], [`/v1/admin/identify-requests/${req.manual}/reject`, { reason: 'لا' }],
      [`/v1/admin/withdrawals/${req.withdrawal}/reject`, { reason: 'لا' }],
      [`/v1/admin/scanner-devices/${mainGate.deviceId}/revoke`, {}],
    ];
    const opened: string[] = [];
    for (const [p, body] of tries) {
      const r = await api().post(p).set(bearer(torBoss.token)).send(body);
      if (![403, 404].includes(r.status)) opened.push(`${p} → ${r.status} ${JSON.stringify(r.body)}`);
    }
    const patch = await api().patch(`/v1/admin/staff/${mainGate.id}`).set(bearer(torBoss.token)).send({ status: 'suspended' });
    if (![403, 404].includes(patch.status)) opened.push(`PATCH staff → ${patch.status}`);
    expect(opened).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });

  it('a request from the driver app belongs to no branch: open to every branch; a payout at a main counter stays in the main branch', async () => {
    const d = await f.driver({ cashMinor: 500_00 });
    const app = await f.withdraw(d, 100_00);
    expect(app.status, JSON.stringify(app.body)).toBe(201);
    expect((await owner.query(`SELECT branch_id FROM withdrawals WHERE id = $1`, [app.body.id])).rows[0].branch_id).toBeNull();
    const torGate = await f.cashier('gate', torId);
    for (const t of [torBoss.token, torGate.token]) {
      const base = t === torBoss.token ? '/v1/admin/withdrawals' : '/v1/scanner/withdrawals';
      const list = (await api().get(base).set(bearer(t))).body as { id: string }[];
      expect(list.map((w) => w.id)).toContain(app.body.id);
      expect(list.map((w) => w.id)).not.toContain(req.withdrawal);
      expect((await api().get(`${base}/${app.body.id}`).set(bearer(t))).status).toBe(200);
      const other = await api().get(`${base}/${req.withdrawal}`).set(bearer(t));
      expect(other.status).toBe(403);
      expect(other.body.code).toBe('OTHER_BRANCH');
    }
    // the Tor manager may decide the app request (a new destination waits its cooldown, so: rejected, the money goes back)
    const r = await api().post(`/v1/admin/withdrawals/${app.body.id}/reject`).set(bearer(torBoss.token)).send({ reason: 'بيانات غير صحيحة' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  });
});
