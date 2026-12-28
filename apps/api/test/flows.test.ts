import { beforeEach, describe, expect, it } from 'vitest';
import { api, bearer, makeAdmin, makeDriver, makeItem, makeScanner, makeVehicleClass, otp, owner, resetDb, setSettings, trip, uuid } from './helpers.js';

async function world(settings: Record<string, unknown> = {}) {
  await resetDb(settings);
  const admin = await makeAdmin();
  const vc = await makeVehicleClass(admin.token, 30, 8000);
  const scanner = await makeScanner(admin.token);
  const driver = await makeDriver(admin.token, vc);
  return { admin, vc, scanner, driver };
}

const reward = async (scannerToken: string, qr: string, outcome = 'POINTS_AND_CASH', id = uuid()) =>
  api().post('/v1/scanner/rewards').set(bearer(scannerToken)).send({ client_event_id: id, qr, outcome, ...trip() });

describe('driver onboarding and verification', () => {
  beforeEach(() => resetDb());

  it('pending driver QR is rejected; approval enables it; rejection carries a reason', async () => {
    const admin = await makeAdmin();
    const vc = await makeVehicleClass(admin.token);
    const scanner = await makeScanner(admin.token);
    const d = await makeDriver(admin.token, vc, false);
    const s1 = await api().post('/v1/scanner/scan').set(bearer(scanner.token)).send({ qr: await d.qr() });
    expect(s1.body.code).toBe('DRIVER_NOT_ACTIVE');
    const rej = await api().post(`/v1/admin/drivers/${d.id}/reject`).set(bearer(admin.token)).send({});
    expect(rej.status).toBe(400); // reason required
    await api().post(`/v1/admin/drivers/${d.id}/reject`).set(bearer(admin.token)).send({ reason: 'صورة الرخصة غير واضحة' });
    const me = await api().get('/v1/driver/me').set(bearer(d.token));
    expect(me.body.verification_status).toBe('rejected');
    expect(me.body.reject_reason).toBe('صورة الرخصة غير واضحة');
    // resubmit, approve
    const re = await api().post('/v1/driver/register').set(bearer(d.token)).send({
      name: 'سائق', license_no: `LIC-${d.phone}`, plate: `ب ج ${Date.now() % 100000}`,
    });
    expect(re.status).toBe(201);
    await api().post(`/v1/admin/drivers/${d.id}/approve`).set(bearer(admin.token)).send({});
    const s2 = await api().post('/v1/scanner/scan').set(bearer(scanner.token)).send({ qr: await d.qr() });
    expect(s2.status).toBe(200);
    expect(s2.body.options.vehicles).toEqual([{ id: vc, name_ar: 'ميكروباص', reward_points: 30, extra_points_max: 0 }]);
  });

  it('T4: duplicate license or plate is refused', async () => {
    const admin = await makeAdmin();
    const vc = await makeVehicleClass(admin.token);
    const d1 = await makeDriver(admin.token, vc);
    const phone = '+201055555555';
    const o = await api().post('/v1/auth/otp/request').send({ phone });
    const v = await api().post('/v1/auth/otp/verify').send({ phone, code: o.body.dev_code });
    const r = await api().post('/v1/driver/register').set(bearer(v.body.access_token)).send({
      name: 'مكرر', license_no: ` lic-${d1.phone} `, plate: 'أ ب 1',
    });
    expect(r.status).toBe(409);
    expect(r.body.field).toBe('license_no');
  });

  it('a new phone after approval needs OTP and admin approval, and revokes the old key', async () => {
    const { admin, scanner, driver } = await world();
    const { generateDeviceKeyPair, createQr } = await import('@tf/qr-protocol');
    const k2 = await generateDeviceKeyPair();
    const noOtp = await api().post('/v1/driver/devices').set(bearer(driver.token)).send({ kid: 'newphone01', public_jwk: k2.publicJwk });
    expect(noOtp.status).toBe(400);
    const add = await api().post('/v1/driver/devices').set(bearer(driver.token))
      .send({ kid: 'newphone01', public_jwk: k2.publicJwk, otp: await otp(driver.phone, 'device') });
    expect(add.status).toBe(201);
    expect(add.body.status).toBe('pending');
    const qrNew = await createQr(k2.privateKey, { memberId: driver.id, kid: 'newphone01', nowSec: Date.now() / 1000 });
    expect((await api().post('/v1/scanner/scan').set(bearer(scanner.token)).send({ qr: qrNew })).body.code).toBe('QR_SIGNATURE_INVALID');
    await api().post(`/v1/admin/driver-devices/${add.body.id}/approve`).set(bearer(admin.token));
    expect((await api().post('/v1/scanner/scan').set(bearer(scanner.token)).send({ qr: qrNew })).status).toBe(200);
    expect((await api().post('/v1/scanner/scan').set(bearer(scanner.token)).send({ qr: await driver.qr() })).body.code).toBe('DEVICE_REVOKED');
  });
});

describe('rewards', () => {
  it('grants points + cash (BR-2), is idempotent, and enforces cooldown (BR-5)', async () => {
    const { scanner, driver } = await world();
    const id = uuid();
    const qr = await driver.qr();
    const r1 = await reward(scanner.token, qr, 'POINTS_AND_CASH', id);
    expect(r1.status).toBe(201);
    expect(r1.body.granted).toEqual({ points: 30, cash_minor: 8000 });
    expect(r1.body.driver_balance).toEqual({ points: 30, cash_minor: 8000 });
    const replay = await reward(scanner.token, qr, 'POINTS_AND_CASH', id);
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.visit_id).toBe(r1.body.visit_id);
    // same QR, new event id: replay of the QR nonce
    const sameQr = await reward(scanner.token, qr, 'POINTS', uuid());
    expect(sameQr.body.code).toBe('QR_REPLAYED');
    const cd = await reward(scanner.token, await driver.qr(), 'POINTS');
    expect(cd.status).toBe(409);
    expect(cd.body.code).toBe('COOLDOWN_ACTIVE');
    expect(cd.body.next_eligible_at).toBeTruthy();
    const w = await api().get('/v1/driver/wallet').set(bearer(driver.token));
    expect(w.body).toMatchObject({ points: 30, cash_minor: 8000 });
    const h = await api().get('/v1/driver/transactions').set(bearer(driver.token));
    expect(h.body.items).toHaveLength(2);
  });

  it('BR-1 points only, and NONE records a visit without starting a cooldown', async () => {
    const { scanner, driver } = await world();
    const none = await reward(scanner.token, await driver.qr(), 'NONE');
    expect(none.body.txn_id).toBeNull();
    const pts = await reward(scanner.token, await driver.qr(), 'POINTS');
    expect(pts.status).toBe(201);
    expect(pts.body.granted).toEqual({ points: 30, cash_minor: 0 });
  });

  it('rejects an expired QR and a forged one', async () => {
    const { scanner, driver } = await world();
    const old = await reward(scanner.token, await driver.qr(Date.now() / 1000 - 3700));
    expect(old.body.code).toBe('QR_EXPIRED');
    const qr = await driver.qr();
    const [p, s] = qr.split('.');
    const tampered = Buffer.from(Buffer.from(p!, 'base64url').toString().replace(/"ts":\d+/, `"ts":${Math.floor(Date.now() / 1000) + 5}`)).toString('base64url');
    const forged = await reward(scanner.token, `${tampered}.${s}`);
    expect(forged.body.code).toBe('QR_SIGNATURE_INVALID');
  });

  it('FR-8 per-scanner daily caps', async () => {
    const { admin, scanner } = await world({ scannerDailyGrantCap: 1, cooldownMinutes: 0 });
    const vc2 = await makeVehicleClass(admin.token, 10, 0, 'CAR');
    const d2 = await makeDriver(admin.token, vc2);
    const d3 = await makeDriver(admin.token, vc2);
    expect((await reward(scanner.token, await d2.qr(), 'POINTS')).status).toBe(201);
    const capped = await reward(scanner.token, await d3.qr(), 'POINTS');
    expect(capped.status).toBe(429);
    expect(capped.body.code).toBe('LIMIT_EXCEEDED');
  });

  it('suspended driver cannot be rewarded', async () => {
    const { admin, scanner, driver } = await world();
    await api().post(`/v1/admin/drivers/${driver.id}/suspend`).set(bearer(admin.token)).send({ reason: 'احتيال' });
    expect((await reward(scanner.token, await driver.qr())).body.code).toBe('DRIVER_NOT_ACTIVE');
  });
});

describe('purchases with driver confirmation', () => {
  it('scanner creates, driver confirms with device signature, balances move', async () => {
    const { admin, scanner, driver } = await world();
    const tea = await makeItem(admin.token, 10, 1500, 'شاي');
    const cig = await makeItem(admin.token, null, 9000, 'سجائر');
    await reward(scanner.token, await driver.qr(), 'POINTS_AND_CASH');

    const notPts = await api().post('/v1/scanner/orders').set(bearer(scanner.token))
      .send({ client_event_id: uuid(), qr: await driver.qr(), pay_asset: 'POINTS', items: [{ item_id: cig, qty: 1 }] });
    expect(notPts.body.code).toBe('ITEM_NOT_PRICED_IN_ASSET');

    const tooMuch = await api().post('/v1/scanner/orders').set(bearer(scanner.token))
      .send({ client_event_id: uuid(), qr: await driver.qr(), pay_asset: 'POINTS', items: [{ item_id: tea, qty: 4 }] });
    expect(tooMuch.body.code).toBe('INSUFFICIENT_FUNDS');

    const o = await api().post('/v1/scanner/orders').set(bearer(scanner.token))
      .send({ client_event_id: uuid(), qr: await driver.qr(), pay_asset: 'POINTS', items: [{ item_id: tea, qty: 2 }] });
    expect(o.status).toBe(201);
    expect(o.body.total).toBe(20);
    expect(o.body.status).toBe('pending_confirmation');

    const pending = await api().get('/v1/driver/orders/pending').set(bearer(driver.token));
    expect(pending.body).toHaveLength(1);

    // signature over a different total is refused (T7)
    const badSig = await driver.sign(o.body.confirm_message.replace(':20', ':2'));
    const bad = await api().post(`/v1/driver/orders/${o.body.order_id}/confirm`).set(bearer(driver.token)).send({ kid: driver.kid, signature: badSig });
    expect(bad.body.code).toBe('QR_SIGNATURE_INVALID');

    const c = await api().post(`/v1/driver/orders/${o.body.order_id}/confirm`).set(bearer(driver.token))
      .send({ kid: driver.kid, signature: await driver.sign(o.body.confirm_message) });
    expect(c.status).toBe(200);
    expect(c.body.status).toBe('paid');
    expect((await api().get('/v1/driver/wallet').set(bearer(driver.token))).body).toMatchObject({ points: 10, cash_minor: 8000 });

    // cigarettes (90 EGP) exceed the 80 EGP cash balance
    const cigOrder = await api().post('/v1/scanner/orders').set(bearer(scanner.token))
      .send({ client_event_id: uuid(), qr: await driver.qr(), pay_asset: 'EGP', items: [{ item_id: cig, qty: 1 }] });
    expect(cigOrder.body.code).toBe('INSUFFICIENT_FUNDS');
    const cash = await api().post('/v1/scanner/orders').set(bearer(scanner.token))
      .send({ client_event_id: uuid(), qr: await driver.qr(), pay_asset: 'EGP', items: [{ item_id: tea, qty: 1 }] });
    await api().post(`/v1/driver/orders/${cash.body.order_id}/confirm`).set(bearer(driver.token))
      .send({ kid: driver.kid, signature: await driver.sign(cash.body.confirm_message) });
    expect((await api().get('/v1/driver/wallet').set(bearer(driver.token))).body).toMatchObject({ points: 10, cash_minor: 6500 });
  });

  it('expired orders cannot be confirmed; declined orders are cancelled', async () => {
    const { admin, scanner, driver } = await world();
    const tea = await makeItem(admin.token, 10, null);
    await reward(scanner.token, await driver.qr(), 'POINTS');
    const o = await api().post('/v1/scanner/orders').set(bearer(scanner.token))
      .send({ client_event_id: uuid(), qr: await driver.qr(), pay_asset: 'POINTS', items: [{ item_id: tea, qty: 1 }] });
    await owner.query(`UPDATE orders SET expires_at = now() - interval '1 second' WHERE id = $1`, [o.body.order_id]);
    const late = await api().post(`/v1/driver/orders/${o.body.order_id}/confirm`).set(bearer(driver.token))
      .send({ kid: driver.kid, signature: await driver.sign(o.body.confirm_message) });
    expect(late.status).toBe(410);
    const o2 = await api().post('/v1/scanner/orders').set(bearer(scanner.token))
      .send({ client_event_id: uuid(), qr: await driver.qr(), pay_asset: 'POINTS', items: [{ item_id: tea, qty: 1 }] });
    const d = await api().post(`/v1/driver/orders/${o2.body.order_id}/decline`).set(bearer(driver.token));
    expect(d.body.status).toBe('cancelled');
    expect((await api().get('/v1/driver/wallet').set(bearer(driver.token))).body.points).toBe(30);
  });
});

describe('withdrawals', () => {
  it('hold on request, OTP required, new-destination cooldown, pay and reject paths', async () => {
    const { admin, scanner, driver } = await world({ minWithdrawalMinor: 1000, newDestinationCooldownHours: 24 });
    await reward(scanner.token, await driver.qr(), 'POINTS_AND_CASH'); // 8000 cash
    const noOtp = await api().post('/v1/driver/withdrawals').set(bearer(driver.token)).set('Idempotency-Key', uuid())
      .send({ amount_minor: 5000, method: 'instapay', destination: 'driver@instapay', otp: '000000' });
    expect(noOtp.status).toBe(401);
    const below = await api().post('/v1/driver/withdrawals').set(bearer(driver.token)).set('Idempotency-Key', uuid())
      .send({ amount_minor: 500, method: 'instapay', destination: 'driver@instapay', otp: await otp(driver.phone, 'withdrawal') });
    expect(below.body.code).toBe('AMOUNT_BELOW_MINIMUM');
    const key = uuid();
    const w = await api().post('/v1/driver/withdrawals').set(bearer(driver.token)).set('Idempotency-Key', key)
      .send({ amount_minor: 5000, method: 'instapay', destination: 'driver@instapay', otp: await otp(driver.phone, 'withdrawal') });
    expect(w.status).toBe(201);
    expect(w.body.destination).toBe('••••apay');
    expect(w.body.new_destination).toBe(true);
    expect((await api().get('/v1/driver/wallet').set(bearer(driver.token))).body.cash_minor).toBe(3000);

    const early = await api().post(`/v1/admin/withdrawals/${w.body.id}/approve`).set(bearer(admin.token)).send({});
    expect(early.status).toBe(409);
    expect(early.body.approvable_at).toBeTruthy();
    await owner.query(`UPDATE withdrawals SET created_at = now() - interval '25 hours' WHERE id = $1`, [w.body.id]);
    expect((await api().post(`/v1/admin/withdrawals/${w.body.id}/approve`).set(bearer(admin.token)).send({})).body.status).toBe('approved');
    const paid = await api().post(`/v1/admin/withdrawals/${w.body.id}/paid`).set(bearer(admin.token)).send({ bank_reference: ' TRX-123 ' });
    expect(paid.body.status).toBe('paid');
    expect(w.body.reference).toMatch(/^WD-\d{6,}$/);
    expect(paid.body).toMatchObject({ reference: w.body.reference, paid_reference: w.body.reference, bank_reference: 'TRX-123' });
    expect((await api().get('/v1/driver/withdrawals').set(bearer(driver.token))).body[0].bank_reference).toBe('TRX-123');
    const log = (await api().get('/v1/admin/audit-logs?entity_type=withdrawal').set(bearer(admin.token))).body.items;
    expect(log[0]).toMatchObject({ action: 'withdrawal.pay', target: { id: driver.id }, about: { asset: 'EGP', amount: 5000, method: 'instapay', reference: w.body.reference, bank_reference: 'TRX-123' } });
    const full = await api().get(`/v1/admin/withdrawals/${w.body.id}`).set(bearer(admin.token));
    expect(full.body.destination).toBe('driver@instapay');

    // second request to the same (now proven) destination is not "new"; reject releases funds
    const w2 = await api().post('/v1/driver/withdrawals').set(bearer(driver.token)).set('Idempotency-Key', uuid())
      .send({ amount_minor: 2000, method: 'instapay', destination: 'driver@instapay', otp: await otp(driver.phone, 'withdrawal') });
    expect(w2.body.new_destination).toBe(false);
    expect(w2.body.reference).not.toBe(w.body.reference);
    expect((await api().get('/v1/driver/wallet').set(bearer(driver.token))).body.cash_minor).toBe(1000);
    await api().post(`/v1/admin/withdrawals/${w2.body.id}/reject`).set(bearer(admin.token)).send({ reason: 'بيانات خاطئة' });
    expect((await api().get('/v1/driver/wallet').set(bearer(driver.token))).body.cash_minor).toBe(3000);

    const over = await api().post('/v1/driver/withdrawals').set(bearer(driver.token)).set('Idempotency-Key', uuid())
      .send({ amount_minor: 999999, method: 'wallet', destination: '01000000000', otp: await otp(driver.phone, 'withdrawal') });
    expect(over.body.code).toBe('INSUFFICIENT_FUNDS');
  });

  it('driver can cancel a pending withdrawal and gets funds back', async () => {
    const { scanner, driver } = await world({ minWithdrawalMinor: 1000 });
    await reward(scanner.token, await driver.qr(), 'POINTS_AND_CASH');
    const w = await api().post('/v1/driver/withdrawals').set(bearer(driver.token)).set('Idempotency-Key', uuid())
      .send({ amount_minor: 8000, method: 'cash', destination: 'استلام من الكاشير', otp: await otp(driver.phone, 'withdrawal') });
    const c = await api().post(`/v1/driver/withdrawals/${w.body.id}/cancel`).set(bearer(driver.token));
    expect(c.body.status).toBe('cancelled');
    expect((await api().get('/v1/driver/wallet').set(bearer(driver.token))).body.cash_minor).toBe(8000);
  });
});

describe('admin', () => {
  it('owner adjustment is audited and raises an alert; reports and reconciliation agree', async () => {
    const { admin, scanner, driver } = await world();
    await reward(scanner.token, await driver.qr(), 'POINTS_AND_CASH');
    const adj = await api().post('/v1/admin/adjustments').set(bearer(admin.token)).set('Idempotency-Key', uuid())
      .send({ driver_id: driver.id, asset: 'POINTS', amount: -5, reason: 'تصحيح خطأ إدخال' });
    expect(adj.status).toBe(201);
    expect(adj.body.balance.points).toBe(25);
    const alerts = await api().get('/v1/admin/alerts').set(bearer(admin.token));
    expect(alerts.body.some((a: { rule: string }) => a.rule === 'MANUAL_ADJUSTMENT')).toBe(true);
    const rep = await api().get('/v1/admin/reports/summary').set(bearer(admin.token));
    expect(rep.body.totals.issued_points).toBe(30);
    expect(rep.body.totals.issued_cash_minor).toBe(8000);
    expect(rep.body.per_scanner[0].grants).toBe(1);
    expect(rep.body.liabilities.points_outstanding).toBe(25);
    const rec = await api().post('/v1/admin/reconcile').set(bearer(admin.token));
    expect(rec.body).toEqual({ ok: true, violations: [] });
    const audit = await api().get('/v1/admin/audit-logs').set(bearer(admin.token));
    expect(audit.body.items.some((a: { action: string }) => a.action === 'ledger.adjustment')).toBe(true);
  });

  it('settings are validated and merged', async () => {
    const { admin } = await world();
    const bad = await api().patch('/v1/admin/settings').set(bearer(admin.token)).send({ settings: { cooldownMinutes: -1 } });
    expect(bad.status).toBe(400);
    const ok = await api().patch('/v1/admin/settings').set(bearer(admin.token)).send({ name: 'استراحة الصحراء', settings: { cooldownMinutes: 120, offline: { maxOfflineHours: 12 } } });
    expect(ok.body.name).toBe('استراحة الصحراء');
    expect(ok.body.settings.cooldownMinutes).toBe(120);
    expect(ok.body.settings.offline.maxOfflineHours).toBe(12);
    expect(ok.body.settings.offline.maxGrantsPerDevice).toBe(200);
    await setSettings({});
  });
});
