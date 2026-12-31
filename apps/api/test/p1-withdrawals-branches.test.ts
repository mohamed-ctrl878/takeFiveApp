import { beforeEach, describe, expect, it } from 'vitest';
import { factory, type Factory } from './factories.js';
import { api, bearer, resetDb, uuid } from './helpers.js';

/**
 * Phase 1 (T1-06, T1-41, T1-42, T1-44): money earned in a branch is paid out only there; a held withdrawal that is
 * rejected or cancelled goes back to exactly the branch pockets it came from.
 */
describe('phase 1: withdrawals and branch pockets', () => {
  let f: Factory;
  let tor: { id: string };
  let v: { id: string; nationalityId?: string };
  let gates: { main: { token: string }; tor: { token: string } };
  beforeEach(async () => {
    await resetDb({ cooldownMinutes: 0, minWithdrawalMinor: 10_00, newDestinationCooldownHours: 0 });
    f = await factory();
    tor = await f.branch('فرع الطور');
    v = await f.vehicle(10, 100_00);
    gates = { main: await f.cashier('gate', undefined, 'صرف الرئيسي'), tor: await f.cashier('gate', tor.id, 'صرف الطور') };
  });
  const earn = async (d: { qr: () => Promise<string> }, at: 'main' | 'tor') =>
    f.must(await f.reward(gates[at], d, { outcome: 'POINTS_AND_CASH', vehicle_class_id: v.id, nationality_id: v.nationalityId }));
  const cardCash = async (at: 'main' | 'tor', d: { qr: () => Promise<string> }) => (await f.scan(gates[at], d)).body.balance.cash_minor as number;
  const payOut = async (at: 'main' | 'tor', d: { qr: () => Promise<string> }, amount_minor: number) =>
    api().post('/v1/scanner/cash-outs').set(bearer(gates[at].token)).send({ client_event_id: uuid(), qr: await d.qr(), amount_minor, method: 'cash' });

  it('earned 100 in Tor and 100 in the main branch: each counter sees and pays only its own 100', async () => {
    const d = await f.driver();
    await earn(d, 'tor');
    await earn(d, 'main');
    expect(await cardCash('main', d)).toBe(100_00);
    expect(await cardCash('tor', d)).toBe(100_00);
    expect((await payOut('main', d, 150_00)).body.code).toBe('INSUFFICIENT_FUNDS');
    expect((await payOut('main', d, 100_00)).status).toBe(201);
    expect(await cardCash('main', d)).toBe(0);
    expect(await cardCash('tor', d)).toBe(100_00); // untouched
    expect((await payOut('tor', d, 100_00)).status).toBe(201);
    expect((await f.wallet(d)).cash_minor).toBe(0);
  });

  it('money for every branch (from the administration) is spent after the branch own, in either branch', async () => {
    const d = await f.driver({ cashMinor: 50_00 }); // every branch
    await earn(d, 'tor');
    expect(await cardCash('main', d)).toBe(50_00);
    expect(await cardCash('tor', d)).toBe(150_00);
    expect((await payOut('tor', d, 120_00)).status).toBe(201); // Tor's 100 first, then 20 of the shared 50
    expect(await cardCash('main', d)).toBe(30_00);
    expect(await cardCash('tor', d)).toBe(30_00);
  });

  it('a withdrawal from the app, rejected: every pocket gets back exactly what was taken', async () => {
    const d = await f.driver({ cashMinor: 30_00 });
    await earn(d, 'tor');
    await earn(d, 'main');
    const before = { main: await cardCash('main', d), tor: await cardCash('tor', d) };
    const w = await f.withdraw(d, 180_00);
    expect(w.status, JSON.stringify(w.body)).toBe(201);
    expect((await f.wallet(d)).cash_minor).toBe(230_00 - 180_00);
    await f.must(await api().post(`/v1/admin/withdrawals/${w.body.id}/reject`).set(f.B).send({ reason: 'بيانات خاطئة' }), 200);
    expect({ main: await cardCash('main', d), tor: await cardCash('tor', d) }).toEqual(before);
    // Cancelled by the driver: the same.
    const w2 = await f.withdraw(d, 60_00);
    await f.must(await api().post(`/v1/driver/withdrawals/${w2.body.id}/cancel`).set(bearer(d.token)).send({}), 200);
    expect({ main: await cardCash('main', d), tor: await cardCash('tor', d) }).toEqual(before);
    expect(await f.reconcile()).toEqual({ ok: true, violations: [] });
  });

  it('paid, it cannot be rejected or cancelled after; rejected, it cannot be paid', async () => {
    const d = await f.driver({ cashMinor: 200_00 });
    const w = await f.withdraw(d, 50_00);
    await f.must(await api().post(`/v1/admin/withdrawals/${w.body.id}/approve`).set(f.B).send({}), 200);
    await f.must(await api().post(`/v1/admin/withdrawals/${w.body.id}/paid`).set(f.B).send({ bank_reference: 'TRX-9' }), 200);
    expect((await api().post(`/v1/admin/withdrawals/${w.body.id}/reject`).set(f.B).send({ reason: 'متأخر' })).status).toBe(409);
    expect((await api().post(`/v1/driver/withdrawals/${w.body.id}/cancel`).set(bearer(d.token)).send({})).status).toBe(409);
    const w2 = await f.withdraw(d, 50_00);
    await f.must(await api().post(`/v1/admin/withdrawals/${w2.body.id}/reject`).set(f.B).send({ reason: 'لا' }), 200);
    expect((await api().post(`/v1/admin/withdrawals/${w2.body.id}/paid`).set(f.B).send({})).status).toBe(409);
    expect((await f.wallet(d)).cash_minor).toBe(150_00);
  });

  it('amounts: below the minimum, above the balance, zero, fractions and huge numbers are refused and move nothing', async () => {
    const d = await f.driver({ cashMinor: 100_00 });
    for (const amount of [5_00, 100_01, 0, -10_00, 10.5, Number.MAX_SAFE_INTEGER]) {
      const r = await f.withdraw(d, amount);
      expect(r.status, `${amount}: ${JSON.stringify(r.body)}`).toBeGreaterThanOrEqual(400);
      expect(r.status).toBeLessThan(500);
    }
    expect((await f.wallet(d)).cash_minor).toBe(100_00);
    for (const amount of [0, -1, 10.5, 1e12]) expect((await payOut('main', d, amount)).status).toBeLessThan(500);
    expect((await f.wallet(d)).cash_minor).toBe(100_00);
  });
});
