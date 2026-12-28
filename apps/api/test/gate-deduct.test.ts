import { beforeEach, describe, expect, it } from 'vitest';
import { api, bearer, makeAdmin, makeCompanion, makeDriver, makeNationality, makeRate, makeScanner, makeVehicleClass, owner, resetDb, uuid } from './helpers.js';

/** A driver with 90 points and 500 EGP after one visit; daily deduct limit 100 points / 100 EGP (the defaults). */
async function world(settings: Record<string, unknown> = {}) {
  await resetDb({ cooldownMinutes: 0, ...settings });
  const admin = await makeAdmin();
  const bus = await makeVehicleClass(admin.token, 90, 0, 'BUS');
  const ru = await makeNationality(admin.token, 'روسي');
  await makeRate(admin.token, bus, ru, 50_000);
  const s = await makeScanner(admin.token, 'موظف الإكرامية');
  const d = await makeDriver(admin.token);
  await api().post('/v1/scanner/rewards').set(bearer(s.token)).send({ client_event_id: uuid(), qr: await d.qr(), outcome: 'POINTS_AND_CASH', vehicle_class_id: bus, nationality_id: ru }).expect(201);
  const wallet = async () => (await api().get('/v1/driver/wallet').set(bearer(d.token))).body;
  const deduct = (asset: string, amount: number, reason = 'مكافأة أُضيفت بالخطأ', client_key = uuid(), driver_id = d.id) =>
    api().post('/v1/scanner/grant-requests').set(bearer(s.token)).send({ client_key, direction: 'deduct', driver_id, asset, amount, reason });
  const card = async () => (await api().post('/v1/scanner/scan').set(bearer(s.token)).send({ qr: await d.qr() })).body;
  const notes = async (token: string) => (await api().get('/v1/driver/notifications').set(bearer(token))).body;
  return { admin, s, d, wallet, deduct, card, notes };
}
type W = Awaited<ReturnType<typeof world>>;
const reconcile = async (w: W) => expect((await api().post('/v1/admin/reconcile').set(bearer(w.admin.token))).body).toEqual({ ok: true, violations: [] });

describe('gate cashier takes off a balance: at once within the daily limit, above it the administration decides', () => {
  let w: W;
  beforeEach(async () => { w = await world(); });

  it('within the limit: taken off at once, the driver is told why, and the limit left goes down', async () => {
    expect((await w.card()).deduct_left).toEqual({ points: 100, cash_minor: 100_00 });
    const r = await w.deduct('EGP', 30_00);
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ status: 'approved', auto_approved: true, direction: 'deduct', amount: 3000 });
    expect(await w.wallet()).toMatchObject({ points: 90, cash_minor: 470_00 });
    expect((await w.card()).deduct_left).toEqual({ points: 100, cash_minor: 70_00 });

    const [n] = await w.notes(w.d.token);
    expect(n).toMatchObject({ kind: 'deduct', title: 'خصم من رصيدك', body: 'تم خصم 30.00 ج.م من رصيدك. السبب: مكافأة أُضيفت بالخطأ' });
    // The history shows it as money out.
    const tx = (await api().get('/v1/driver/transactions').set(bearer(w.d.token))).body.items;
    expect(tx[0]).toMatchObject({ asset: 'EGP', source_type: 'grant_request' });
    expect(Number(tx[0].amount)).toBe(-30_00);
    // Additions keep their own limit: a deduction does not use it.
    expect((await w.card()).extra_left).toEqual({ points: 500, cash_minor: 500_00 });
    await reconcile(w);
  });

  it('above what is left of the limit: waits for the administration, then is taken off on approval', async () => {
    await w.deduct('EGP', 60_00).expect(201);
    const r = await w.deduct('EGP', 50_00); // 60 + 50 > 100
    expect(r.body).toMatchObject({ status: 'pending', auto_approved: false });
    expect((await w.wallet()).cash_minor).toBe(440_00);
    const pending = (await api().get('/v1/admin/grant-requests?status=pending').set(bearer(w.admin.token))).body;
    expect(pending.map((g: any) => [g.direction, g.amount])).toEqual([['deduct', 5000]]);
    const admins = (await owner.query(`SELECT title FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`, [w.admin.id])).rows;
    expect(admins[0].title).toBe('طلب خصم من رصيد بانتظار موافقتك');

    await api().post(`/v1/admin/grant-requests/${r.body.id}/approve`).set(bearer(w.admin.token)).send({}).expect(200);
    expect((await w.wallet()).cash_minor).toBe(390_00);
    const told = (await owner.query(`SELECT title FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`, [w.s.id])).rows;
    expect(told[0].title).toBe('وافقت الإدارة على طلب الخصم');
    await reconcile(w);
  });

  it('never more than the balance: refused before anything is saved, and again at approval if the balance went down', async () => {
    const over = await w.deduct('POINTS', 91);
    expect(over.status).toBe(409);
    expect(over.body.code).toBe('INSUFFICIENT_FUNDS');
    expect(Number((await owner.query(`SELECT count(*) FROM grant_requests WHERE direction = 'deduct'`)).rows[0].count)).toBe(0);

    const big = await w.deduct('EGP', 400_00);
    expect(big.body.status).toBe('pending');
    // Meanwhile the owner corrects the balance down: 400 no longer fits.
    await api().post('/v1/admin/adjustments').set(bearer(w.admin.token)).set('Idempotency-Key', uuid()).send({ driver_id: w.d.id, asset: 'EGP', amount: -350_00, reason: 'تصحيح من المالك' }).expect(201);
    const late = await api().post(`/v1/admin/grant-requests/${big.body.id}/approve`).set(bearer(w.admin.token)).send({});
    expect(late.status).toBe(409);
    expect(late.body.code).toBe('INSUFFICIENT_FUNDS');
    expect((await owner.query(`SELECT status FROM grant_requests WHERE id = $1`, [big.body.id])).rows[0].status).toBe('pending');
    await reconcile(w);
  });

  it('a repeated tap is the same deduction, taken off once', async () => {
    const key = uuid();
    const a = await w.deduct('POINTS', 40, undefined, key);
    const b = await w.deduct('POINTS', 40, undefined, key);
    expect([a.status, b.status]).toEqual([201, 200]);
    expect(b.body.id).toBe(a.body.id);
    expect((await w.wallet()).points).toBe(50);
  });

  it('needs a reason from the list (or a typed one when allowed), and a positive amount', async () => {
    expect((await w.deduct('POINTS', 5, 'x')).body.code).toBe('REASON_NOT_ALLOWED');
    expect((await w.deduct('POINTS', 0)).status).toBe(400);
    // The administration keeps its own list for deductions; with «أخرى» off only the list is accepted.
    await api().post('/v1/admin/reasons').set(bearer(w.admin.token)).send({ context: 'deduct', label_ar: 'إضافة مكررة' }).expect(201);
    expect((await api().get('/v1/scanner/reasons/deduct').set(bearer(w.s.token))).body.options).toEqual(['إضافة مكررة']);
    await api().patch('/v1/admin/settings').set(bearer(w.admin.token)).send({ settings: { reasonOther: { deduct: false } } }).expect(200);
    expect((await w.deduct('POINTS', 5, 'سبب مكتوب')).body.code).toBe('REASON_NOT_ALLOWED');
    expect((await w.deduct('POINTS', 5, 'إضافة مكررة')).status).toBe(201);
  });

  it('companions have no cash to take off; a limit of 0 sends every deduction to the administration', async () => {
    const guard = await makeCompanion(w.admin.token, 'security');
    expect((await w.deduct('EGP', 1_00, undefined, uuid(), guard.id)).body.code).toBe('VALIDATION_FAILED');
    await api().patch('/v1/admin/settings').set(bearer(w.admin.token)).send({ settings: { gateDeductNoApproval: { points: 0 } } }).expect(200);
    expect((await w.deduct('POINTS', 1)).body.status).toBe('pending');
    expect((await w.deduct('EGP', 1_00)).body.status).toBe('approved'); // the cash limit is separate
  });

  it('when the administration hides the cash, the driver is told of the deduction without the amount', async () => {
    await api().patch('/v1/admin/settings').set(bearer(w.admin.token)).send({ settings: { driverView: { cash: false } } }).expect(200);
    await w.deduct('EGP', 10_00).expect(201);
    const [n] = await w.notes(w.d.token);
    expect(n).toMatchObject({ kind: 'deduct', body: 'تم خصم جزء من رصيدك' });
    expect(n.data.amount).toBeUndefined();
  });
});
