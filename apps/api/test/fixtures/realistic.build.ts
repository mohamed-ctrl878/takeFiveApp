import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { cardLinkMessage } from '@tf/qr-protocol';
import {
  api, bearer, makeAdmin, makeCompanion, makeDriver, makeItem, makeScanner, makeVehicleClass, otp, owner as db, resetDb, trip, uuid,
} from '../helpers.js';

/**
 * Builds `realistic.json`: a database with every kind of data a working rest has (two branches, every station, rewards in
 * both gate modes, extras above the limit, reductions, cash-outs, deductions, withdrawals, sales, meals, gifts of every
 * kind, shift reports, recipes, cards...), dumped table by table. test/migrations.test.ts loads it at the schema it was
 * made with and applies the newer migrations on top, so a migration that breaks old rows fails in CI, not on deploy.
 *
 * Rebuild after adding migrations (keeps the fixture close to the real data):
 *   npx vitest run --config vitest.fixture.config.ts
 */
/**
 * Hashes, encrypted values and random keys made by the test run are replaced by plain, numbered fake values: the file holds
 * nothing that looks like a secret (the CI secret scan), and the rows still load (unique, same type).
 */
const SECRET = /(_hash|_enc|secret|client_key|idempotency_key)$/;
let fake = 0;
function scrub(table: string, row: Record<string, unknown>) {
  const out = { ...row };
  for (const [k, v] of Object.entries(out)) {
    if (typeof v !== 'string' || !SECRET.test(k)) continue;
    fake += 1;
    out[k] = /^[0-9a-f-]{36}$/.test(v) ? `00000000-0000-4000-8000-${String(fake).padStart(12, '0')}` : `fixture-${table}-${k}-${fake}`;
  }
  return out;
}
const ok = async (r: any, status = 201) => { expect(r.status, JSON.stringify(r.body)).toBe(status); return r.body; };

it('builds the realistic fixture', async () => {
  await resetDb({ cooldownMinutes: 0, grantNoApproval: { points: 20, cashMinor: 50_00 } });
  const boss = await makeAdmin();
  const manager = await makeAdmin('admin');
  const B = bearer(boss.token);

  // Branches: the main one keeps the tables; Tor types the reward and has its own limits.
  const main = (await api().get('/v1/admin/branches').set(B)).body[0];
  const tor = await ok(await api().post('/v1/admin/branches').set(B).send({ name_ar: 'فرع الطور', address: 'طريق الطور' }));
  await ok(await api().put(`/v1/admin/branches/${tor.id}/settings`).set(B)
    .send({ settings: { gateMode: 'manual', manualRewardMax: { points: 60, cashMinor: 400_00 }, cooldownMinutes: 0, scannerDailyCashCapMinor: 3_000_00 } }), 200);

  // Reward tables: two vehicles, a nationality each, a branch's own amount, and a reason list.
  const bus = await makeVehicleClass(boss.token, 30, 100_00, 'BUS');
  const busNat = trip().nationality_id!;
  const micro = await makeVehicleClass(boss.token, 15, 50_00, 'MICRO');
  await api().put(`/v1/admin/branches/${tor.id}/vehicles/${bus}`).set(B).send({ reward_points: 40 });
  await api().post('/v1/admin/reasons').set(B).send({ context: 'reward_extra', label_ar: 'وفد كبير' });

  // Food and drinks: kinds per counter, items, meals per vehicle, materials and recipes.
  const kind = async (code: string, name_ar: string, station: 'food' | 'drinks') =>
    (await ok(await api().post('/v1/admin/food/kinds').set(B).send({ code, name_ar, station, extra_max: 1, sort: 1 }))).id as string;
  const sandK = await kind('SAND', 'ساندويتش', 'food');
  const hotK = await kind('HOT', 'مشروب ساخن', 'drinks');
  const strongK = await kind('STRONG', 'كوب قوة', 'drinks');
  const item = async (name: string, k: string, points: number | null = 10) => {
    const id = await makeItem(boss.token, points, null, name);
    await ok(await api().patch(`/v1/admin/catalog-items/${id}`).set(B).send({ food_kind_id: k }), 200);
    return id;
  };
  const sandwich = await item('ساندويتش فول', sandK);
  const tea = await item('شاي', hotK);
  const strong = await item('قوة', strongK);
  const water = await makeItem(boss.token, 5, 300, 'مياه');
  await ok(await api().put(`/v1/admin/vehicle-classes/${bus}/food`).set(B).send({ items: [{ food_kind_id: sandK, qty: 1 }, { food_kind_id: hotK, qty: 1 }] }), 200);
  await ok(await api().put(`/v1/admin/vehicle-classes/${micro}/food`).set(B).send({ items: [{ food_kind_id: hotK, qty: 1 }] }), 200);
  const mat = async (name_ar: string, station: 'food' | 'drinks', measure: 'weight' | 'count') =>
    (await ok(await api().post('/v1/admin/stock-materials').set(B).send({ name_ar, station, measure, ...(measure === 'count' ? { unit_ar: 'قطعة' } : {}) }))).id as string;
  const sugar = await mat('سكر', 'drinks', 'weight');
  const coffee = await mat('بن', 'drinks', 'weight');
  const bread = await mat('عيش', 'food', 'count');
  await ok(await api().put(`/v1/admin/catalog-items/${strong}/recipe`).set(B).send({ lines: [{ material_id: sugar, qty: 50 }, { material_id: coffee, qty: 50 }] }), 200);
  await ok(await api().put(`/v1/admin/catalog-items/${tea}/recipe`).set(B).send({ lines: [{ material_id: sugar, qty: 10 }] }), 200);
  await ok(await api().put(`/v1/admin/catalog-items/${sandwich}/recipe`).set(B).send({ lines: [{ material_id: bread, qty: 1 }] }), 200);

  // Staff: every station in the main branch, a gate in Tor.
  const station = async (name: string, s: 'gate' | 'food' | 'drinks', branch?: string) => {
    const c = await makeScanner(boss.token, name, branch);
    if (s !== 'gate') await ok(await api().patch(`/v1/admin/staff/${c.id}`).set(B).send({ station: s }), 200);
    return c;
  };
  const gate = await station('بوابة الرئيسي', 'gate');
  const gateTor = await station('بوابة الطور', 'gate', tor.id);
  const cook = await station('مطبخ', 'food');
  const bar = await station('مشروبات', 'drinks');
  const bar2 = await station('مشروبات مساء', 'drinks');

  // People: drivers, a pending one, companions, a place worker.
  const [d1, d2, d3] = [await makeDriver(boss.token), await makeDriver(boss.token), await makeDriver(boss.token)];
  await makeDriver(boss.token, undefined, false);
  const guard = await makeCompanion(boss.token, 'security');
  await makeCompanion(boss.token, 'photographer');

  // Gate, tables: alone, with passengers, an extra above the limit (to the administration), a reduction, a cash-out.
  const reward = (g: { token: string }, d: typeof d1, body: object) =>
    d.qr().then((qr) => api().post('/v1/scanner/rewards').set(bearer(g.token)).send({ client_event_id: uuid(), qr, vehicle_class_id: bus, ...body }));
  await ok(await reward(gate, d1, { outcome: 'POINTS' }));
  await ok(await reward(gate, d1, { outcome: 'POINTS_AND_CASH', nationality_id: busNat, extra: { points: 500, cash_minor: 0, reason: 'وفد كبير' } }));
  await ok(await reward(gate, d2, { outcome: 'POINTS_AND_CASH', nationality_id: busNat, reduce: { points: 10, cash_minor: 20_00 } }));
  await ok(await reward(gate, d3, { outcome: 'POINTS_AND_CASH', nationality_id: busNat, cash_out: true }));
  await ok(await api().post('/v1/scanner/rewards').set(bearer(gate.token)).send({ client_event_id: uuid(), qr: await guard.qr(), outcome: 'POINTS' }));
  // Gate, manual (Tor): alone = the meal; with passengers = typed.
  await ok(await reward(gateTor, d2, { outcome: 'POINTS' }));
  await ok(await reward(gateTor, d1, { outcome: 'POINTS_AND_CASH', manual: { points: 25, cash_minor: 150_00 } }));

  // Manual additions (one at once, one to the administration, then decided) and a deduction.
  await ok(await api().post(`/v1/admin/drivers/${d2.id}/grants`).set(B).set('Idempotency-Key', uuid()).send({ asset: 'POINTS', amount: 200 }));
  await ok(await api().post('/v1/scanner/grant-requests').set(bearer(gate.token)).send({ client_key: uuid(), driver_id: d2.id, asset: 'POINTS', amount: 10, reason: 'تعويض' }));
  const big = await ok(await api().post('/v1/scanner/grant-requests').set(bearer(gate.token)).send({ client_key: uuid(), driver_id: d2.id, asset: 'EGP', amount: 90_00, reason: 'تعويض' }));
  const bigId = big.request?.id ?? big.id;
  if (bigId) await api().post(`/v1/admin/grant-requests/${bigId}/approve`).set(B).send({});
  await ok(await api().post('/v1/scanner/grant-requests').set(bearer(gate.token)).send({ client_key: uuid(), direction: 'deduct', driver_id: d2.id, asset: 'POINTS', amount: 5, reason: 'مكافأة أُضيفت بالخطأ' }));

  // Withdrawals: one paid from the app, one pending.
  const wd = async (amount: number) => api().post('/v1/driver/withdrawals').set(bearer(d1.token)).set('Idempotency-Key', uuid())
    .send({ amount_minor: amount, method: 'instapay', destination: 'driver@instapay', otp: await otp(d1.phone, 'withdrawal') });
  const w1 = await wd(60_00);
  if (w1.status === 201) {
    await api().post(`/v1/admin/withdrawals/${w1.body.id}/approve`).set(B).send({});
    await api().post(`/v1/admin/withdrawals/${w1.body.id}/paid`).set(B).send({ bank_reference: 'TRX-1' });
  }
  await wd(55_00);

  // Points sale at the gate; meals and an extra at the counters.
  await ok(await api().post('/v1/scanner/orders').set(bearer(gate.token)).send({ client_event_id: uuid(), qr: await d2.qr(), pay_asset: 'POINTS', items: [{ item_id: water, qty: 2 }] }));
  await ok(await api().post('/v1/scanner/kitchen/redeem').set(bearer(cook.token)).send({ client_event_id: uuid(), qr: await d1.qr(), lines: [{ item_id: sandwich, qty: 1 }] }));
  await api().post('/v1/scanner/kitchen/extra-requests').set(bearer(cook.token)).send({ client_key: uuid(), qr: await d1.qr(), lines: [{ item_id: sandwich, qty: 3 }], reason: 'جائع' });

  // Gifts: points, cash, food (no end) once, and a repeating one; to a branch only.
  const gift = (body: object) => api().post('/v1/admin/bonuses').set(B).send({ title: 'هدية', target: 'list', driver_ids: [d1.id, d2.id], ...body });
  await ok(await gift({ asset: 'POINTS', amount: 7 }));
  await ok(await gift({ asset: 'EGP', amount: 10_00, branch_ids: [tor.id] }));
  await ok(await gift({ asset: 'FOOD', amount: 4, food_kind_id: strongK }));
  await ok(await gift({ asset: 'POINTS', amount: 1, target: 'drivers', every_n: 1, every_unit: 'week' }));

  // Shifts at the drinks counter: receive, delivery, hand out the gift, hand over, received with a difference.
  const report = (who: { token: string }, body: object) => api().post('/v1/scanner/reports').set(bearer(who.token)).send({ client_key: uuid(), ...body });
  const lines = (s: number, c: number) => [{ material_id: sugar, qty: s }, { material_id: coffee, qty: c }];
  const r1 = await ok(await report(bar, { kind: 'shift_in', lines: lines(6, 2) }));
  await api().post(`/v1/admin/staff-reports/${r1.id}/approve`).set(B).send({});
  const r2 = await ok(await report(bar, { kind: 'stock_in', lines: lines(244, 248) }));
  await api().post(`/v1/admin/staff-reports/${r2.id}/approve`).set(B).send({});
  await ok(await api().post('/v1/scanner/kitchen/redeem').set(bearer(bar.token)).send({ client_event_id: uuid(), qr: await d1.qr(), lines: [{ item_id: strong, qty: 4 }] }));
  await ok(await report(bar, { kind: 'stock_count', lines: lines(249.8, 249.8) }));
  await ok(await report(bar2, { kind: 'shift_in', lines: lines(249.5, 249.8) }));
  await ok(await report(cook, { kind: 'shift_in', lines: [{ material_id: bread, qty: 40 }] }));
  // Gate cash custody.
  const c1 = await ok(await report(gate, { kind: 'cash_in', amount_minor: 2_000_00 }));
  await api().post(`/v1/admin/staff-reports/${c1.id}/approve`).set(B).send({});
  await ok(await report(gate, { kind: 'cash_out', amount_minor: 500_00 }));

  // A printed card linked to a driver, and one cancelled.
  const cards = (await ok(await api().post('/v1/admin/cards').set(B).send({ count: 2 }))) as { id: string }[];
  const printed = (await ok(await api().post('/v1/admin/cards/print').set(B).send({ ids: cards.map((c) => c.id) }), 200)) as { id: string; code: string }[];
  await api().post('/v1/driver/card').set(bearer(d3.token)).send({ code: printed[0]!.code, kid: d3.kid, signature: await d3.sign(cardLinkMessage(printed[0]!.code)) });
  await api().post(`/v1/admin/cards/${printed[1]!.id}/cancel`).set(B).send({ reason: 'مفقود' });

  // A manager's view and the books balance.
  // A branch's own trip price and meal; a driver served without phone; a device subscribed to notifications.
  await ok(await api().put(`/v1/admin/branches/${tor.id}/trip-rates`).set(B).send({ vehicle_class_id: bus, nationality_id: busNat, cash_minor: 120_00 }), 200);
  await ok(await api().put(`/v1/admin/branches/${tor.id}/vehicles/${micro}/meal`).set(B).send({ items: [{ food_kind_id: strongK, qty: 1 }] }), 200);
  await ok(await api().post('/v1/scanner/manual/direct').set(bearer(gate.token)).send({ driver_id: d2.id }));
  await api().post('/v1/me/push/subscribe').set(bearer(d1.token))
    .send({ endpoint: 'https://push.example.test/fixture', keys: { p256dh: 'p'.repeat(40), auth: 'a'.repeat(16) } }).expect(204);
  // An offline event the server flagged (as the sync would record it).
  await db.query(`INSERT INTO flagged_events (client_event_id, type, reason_code, reason_detail, payload, device_id, scanner_id, driver_id, occurred_at)
    VALUES ($1, 'REWARD', 'COOLDOWN_CONFLICT', 'fixture', '{}', $2, $3, $4, now() - interval '2 hours')`, [uuid(), gate.deviceId, gate.id, d1.id]);

  await api().get('/v1/admin/staff-reports').set(bearer(manager.token));
  expect((await api().post('/v1/admin/reconcile').set(B)).body).toEqual({ ok: true, violations: [] });

  // Dump every table (column values as JSON), with the last migration it was made at.
  const base = (await db.query(`SELECT max(name) AS m FROM schema_migrations`)).rows[0].m as string;
  const names = (await db.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
                                   AND table_name <> 'schema_migrations' ORDER BY table_name`)).rows.map((r) => r.table_name as string);
  const tables: Record<string, unknown[]> = {};
  for (const t of names) {
    // Postgres writes the JSON: exact numbers, and values JavaScript cannot hold (a gift that never ends = 'infinity').
    const rows = (await db.query(`SELECT COALESCE(json_agg(x), '[]'::json)::text AS j FROM ${t} x`)).rows[0].j as string;
    const parsed = JSON.parse(rows) as Record<string, unknown>[];
    if (parsed.length) tables[t] = parsed.map((r) => scrub(t, r));
  }
  writeFileSync(join(import.meta.dirname, 'realistic.json'), JSON.stringify({ base, built_at: new Date().toISOString(), tables }, null, 1));
  const kinds = Object.keys(tables).length;
  expect(kinds).toBeGreaterThan(35);
}, 300_000);
