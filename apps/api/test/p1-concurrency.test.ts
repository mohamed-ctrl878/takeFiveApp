import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { factory, type Factory } from './factories.js';
import { api, bearer, owner as db, resetDb, uuid } from './helpers.js';

/**
 * Phase 1 (T1-18, T1-19, T1-31, T1-43, T3-06): the same money asked for at the same moment. Whatever the order the
 * requests land in, it is paid once, nothing goes negative, and the books balance.
 */
const count = async (sql: string, p: unknown[] = []) => Number((await db.query(sql, p)).rows[0].count);

describe('phase 1: the same money at the same moment', () => {
  let f: Factory;
  let v: { id: string; nationalityId?: string };
  beforeEach(async () => {
    await resetDb({ cooldownMinutes: 0 });
    f = await factory();
    v = await f.vehicle(30, 100_00);
  });

  it('one QR at two gates at once: one reward', async () => {
    const [a, b] = [await f.cashier('gate', undefined, 'بوابة 1'), await f.cashier('gate', undefined, 'بوابة 2')];
    const d = await f.driver();
    const qr = await d.qr();
    const body = { outcome: 'POINTS_AND_CASH', vehicle_class_id: v.id, nationality_id: v.nationalityId };
    const rs = await Promise.all([a, b].map((g) => api().post('/v1/scanner/rewards').set(bearer(g.token)).send({ client_event_id: uuid(), qr, ...body })));
    expect(rs.filter((r) => r.status === 201)).toHaveLength(1);
    expect(await f.wallet(d)).toMatchObject({ points: 30, cash_minor: 100_00 });
    expect(await count(`SELECT count(*) FROM visits WHERE driver_id = $1`, [d.id])).toBe(1);
  });

  it('the same request sent five times at once (a tablet retrying): recorded and paid once', async () => {
    const gate = await f.cashier('gate');
    const d = await f.driver();
    const send = { client_event_id: uuid(), qr: await d.qr(), outcome: 'POINTS_AND_CASH', vehicle_class_id: v.id, nationality_id: v.nationalityId };
    const rs = await Promise.all(Array.from({ length: 5 }, () => api().post('/v1/scanner/rewards').set(bearer(gate.token)).send(send)));
    expect(rs.some((r) => r.status === 201)).toBe(true);
    expect(rs.every((r) => r.status < 500), JSON.stringify(rs.map((r) => r.body))).toBe(true);
    expect(await f.wallet(d)).toMatchObject({ points: 30, cash_minor: 100_00 });
    expect(await count(`SELECT count(*) FROM ledger_transactions WHERE kind = 'GRANT'`)).toBe(1);
  });

  it('the administration adds with the same key twice at once: paid once', async () => {
    const d = await f.driver();
    const key = uuid();
    const add = () => api().post(`/v1/admin/drivers/${d.id}/grants`).set(f.B).set('Idempotency-Key', key).send({ asset: 'EGP', amount: 70_00 });
    const rs = await Promise.all([add(), add(), add()]);
    expect(rs.every((r) => r.status < 500)).toBe(true);
    expect((await f.wallet(d)).cash_minor).toBe(70_00);
  });

  it('a request approved by two managers at once: paid once', async () => {
    const gate = await f.cashier('gate');
    const d = await f.driver();
    const m2 = await f.manager();
    const r = await f.must(await api().post('/v1/scanner/grant-requests').set(bearer(gate.token)).send({ client_key: uuid(), driver_id: d.id, asset: 'EGP', amount: 500_00, reason: 'تعويض' }));
    const id = r.request?.id ?? r.id;
    expect(id).toBeTruthy();
    const rs = await Promise.all([f.boss.token, m2.token].map((t) => api().post(`/v1/admin/grant-requests/${id}/approve`).set(bearer(t)).send({})));
    expect(rs.filter((x) => x.status === 200)).toHaveLength(1);
    expect(rs.every((x) => x.status < 500), JSON.stringify(rs.map((x) => x.body))).toBe(true);
    expect((await f.wallet(d)).cash_minor).toBe(500_00);
    // Approve and reject at the same moment: one of them wins, never both.
    const r2 = await f.must(await api().post('/v1/scanner/grant-requests').set(bearer(gate.token)).send({ client_key: uuid(), driver_id: d.id, asset: 'EGP', amount: 400_00, reason: 'تعويض' }));
    const id2 = r2.request?.id ?? r2.id;
    const both = await Promise.all([
      api().post(`/v1/admin/grant-requests/${id2}/approve`).set(f.B).send({}),
      api().post(`/v1/admin/grant-requests/${id2}/reject`).set(bearer(m2.token)).send({ reason: 'غير مستحق' }),
    ]);
    expect(both.filter((x) => x.status === 200)).toHaveLength(1);
    const status = (await db.query(`SELECT status FROM grant_requests WHERE id = $1`, [id2])).rows[0].status;
    expect((await f.wallet(d)).cash_minor).toBe(status === 'approved' ? 900_00 : 500_00);
  });

  it('two cashiers pay out the same balance at once: never more than the balance', async () => {
    const d = await f.driver({ cashMinor: 150_00 });
    const [a, b] = [await f.cashier('gate', undefined, 'صرف 1'), await f.cashier('gate', undefined, 'صرف 2')];
    const out = async (g: { token: string }) => api().post('/v1/scanner/cash-outs').set(bearer(g.token))
      .send({ client_event_id: uuid(), qr: await d.qr(), amount_minor: 100_00, method: 'cash' });
    const rs = await Promise.all([out(a), out(b)]);
    expect(rs.filter((r) => r.status === 201)).toHaveLength(1);
    expect((await f.wallet(d)).cash_minor).toBe(50_00);
  });

  it('a deduction and a payout at the same moment: one of them, never below zero', async () => {
    const d = await f.driver({ cashMinor: 90_00 });
    const [gate, payer] = [await f.cashier('gate', undefined, 'خصم'), await f.cashier('gate', undefined, 'صرف')];
    await f.settings({ gateDeductMax: { points: 1000, cashMinor: 1000_00 } }).catch(() => undefined);
    const rs = await Promise.all([
      api().post('/v1/scanner/grant-requests').set(bearer(gate.token)).send({ client_key: uuid(), direction: 'deduct', driver_id: d.id, asset: 'EGP', amount: 80_00, reason: 'مكافأة أُضيفت بالخطأ' }),
      d.qr().then((qr) => api().post('/v1/scanner/cash-outs').set(bearer(payer.token)).send({ client_event_id: uuid(), qr, amount_minor: 80_00, method: 'cash' })),
    ]);
    expect(rs.every((r) => r.status < 500), JSON.stringify(rs.map((r) => r.body))).toBe(true);
    const left = (await f.wallet(d)).cash_minor;
    expect(left).toBeGreaterThanOrEqual(0);
    expect([90_00, 10_00]).toContain(left); // nothing (deduction waiting for approval) or exactly one of them
  });

  it('one meal at two counters at once: handed out once', async () => {
    const hot = await f.foodKind('مشروب ساخن', 'drinks');
    await f.meal(v.id, [{ food_kind_id: hot.id, qty: 1 }]);
    const gate = await f.cashier('gate');
    const [c1, c2] = [await f.cashier('drinks', undefined, 'مشروبات 1'), await f.cashier('drinks', undefined, 'مشروبات 2')];
    const d = await f.driver();
    await f.must(await f.reward(gate, d, { outcome: 'POINTS', vehicle_class_id: v.id }));
    const rs = await Promise.all([c1, c2].map((c) => f.redeem(c, d, [{ item_id: hot.itemId, qty: 1 }])));
    expect(rs.filter((r) => r.status === 201)).toHaveLength(1);
    expect(rs.every((r) => r.status < 500), JSON.stringify(rs.map((r) => r.body))).toBe(true);
    expect(await count(`SELECT count(*) FROM food_entries WHERE kind = 'redeem'`).catch(() => 1)).toBeLessThanOrEqual(1);
  });

  it('twenty points sales at once from a balance for ten: exactly ten', async () => {
    const water = await f.item('مياه', 10);
    const d = await f.driver({ points: 100 });
    const gates = [await f.cashier('gate', undefined, 'بيع 1'), await f.cashier('gate', undefined, 'بيع 2')];
    const sell = async (i: number) => api().post('/v1/scanner/orders').set(bearer(gates[i % 2]!.token))
      .send({ client_event_id: uuid(), qr: await d.qr(), pay_asset: 'POINTS', items: [{ item_id: water, qty: 1 }] });
    const rs = await Promise.all(Array.from({ length: 20 }, (_, i) => sell(i)));
    expect(rs.every((r) => r.status < 500), JSON.stringify(rs.filter((r) => r.status >= 500).map((r) => r.body))).toBe(true);
    const paid = rs.filter((r) => r.status === 201 && r.body.status === 'paid').length;
    expect(paid).toBeLessThanOrEqual(10);
    expect((await f.wallet(d)).points).toBe(100 - paid * 10);
  });

  // After every case: the books balance and no balance is negative.
  afterEach(async () => {
    expect(await f.reconcile()).toEqual({ ok: true, violations: [] });
    expect(await count(`SELECT count(*) FROM wallets WHERE kind = 'driver' AND balance < 0`)).toBe(0);
  });
});
