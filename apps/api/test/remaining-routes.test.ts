import { beforeEach, describe, expect, it } from 'vitest';
import { api, bearer, makeAdmin, makeDriver, makeItem, makeScanner, makeVehicleClass, otp, resetDb, trip, uuid } from './helpers.js';

/** Routes that no other test reached: each is called here for what it promises and for who may not call it. */

const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2_000)]);

async function world() {
  await resetDb();
  const admin = await makeAdmin();
  const vc = await makeVehicleClass(admin.token, 30, 8000);
  const scanner = await makeScanner(admin.token);
  const driver = await makeDriver(admin.token, vc);
  return { admin, vc, scanner, driver };
}

describe('sign out', () => {
  beforeEach(() => resetDb());

  it('ends the session: the refresh token no longer works, and signing out twice is harmless', async () => {
    const admin = await makeAdmin();
    const s = await makeScanner(admin.token);
    const l = await api().post('/v1/auth/staff/login').send({ login: s.phone, password: 'scannerpass1', device_id: s.deviceId, device_secret: s.secret });
    expect(l.status).toBe(200);
    const refresh = l.body.refresh_token as string;
    await api().post('/v1/auth/logout').send({ refresh_token: refresh }).expect(204);
    expect((await api().post('/v1/auth/refresh').send({ refresh_token: refresh })).status).toBe(401);
    await api().post('/v1/auth/logout').send({ refresh_token: refresh }).expect(204);
    expect((await api().post('/v1/auth/logout').send({})).status).toBe(400);
  });
});

describe('driver small routes', () => {
  it('server time is the server clock', async () => {
    await resetDb();
    const r = await api().get('/v1/driver/server-time').expect(200);
    expect(Math.abs(Date.parse(r.body.server_time) - Date.now())).toBeLessThan(5_000);
  });

  it('marks every notification read, only for this driver', async () => {
    const { admin, scanner, driver } = await world();
    const other = await makeDriver(admin.token);
    for (const d of [driver, other]) {
      const r = await api().post('/v1/scanner/rewards').set(bearer(scanner.token)).send({ client_event_id: uuid(), qr: await d.qr(), outcome: 'POINTS_AND_CASH', ...trip() });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
    }
    const unread = async (t: string) => ((await api().get('/v1/driver/notifications').set(bearer(t))).body as { read_at: string | null }[]).filter((n) => !n.read_at).length;
    expect(await unread(driver.token)).toBeGreaterThan(0);
    await api().post('/v1/driver/notifications/read').set(bearer(driver.token)).send({}).expect(204);
    expect(await unread(driver.token)).toBe(0);
    expect(await unread(other.token)).toBeGreaterThan(0);
    expect((await api().post('/v1/driver/notifications/read').send({})).status).toBe(401);
  });

  it('push key and unsubscribe on the driver path', async () => {
    const { driver } = await world();
    expect((await api().get('/v1/driver/push/key').set(bearer(driver.token))).body).toEqual({ public_key: null }); // no keys in tests
    const sub = { endpoint: 'https://push.example.com/abc', keys: { p256dh: 'p'.repeat(40), auth: 'a'.repeat(16) } };
    expect((await api().post('/v1/driver/push/subscribe').set(bearer(driver.token)).send(sub)).status).toBeLessThan(300);
    await api().post('/v1/driver/push/unsubscribe').set(bearer(driver.token)).send({ endpoint: sub.endpoint }).expect(204);
    expect((await api().get('/v1/driver/push/key')).status).toBe(401);
  });
});

describe('photos', () => {
  it('the admin opens the license photo by its signed link; a changed or missing signature is refused', async () => {
    await resetDb();
    const admin = await makeAdmin();
    const v = await api().post('/v1/auth/otp/verify').send({ phone: '+201234500001', code: await otp('+201234500001', 'login') });
    const t = v.body.access_token as string;
    const u = await api().post('/v1/driver/uploads/license').set(bearer(t)).send({ content_type: 'image/jpeg' });
    await api().put(u.body.upload_url).set('Content-Type', 'image/jpeg').send(JPG).expect(201);
    const reg = await api().post('/v1/driver/register').set(bearer(t)).send({ member_type: 'driver', name: 'سائق صورة', license_no: 'L-PHOTO-1', plate: 'ق ص 1', license_image_key: u.body.key });
    expect(reg.status, JSON.stringify(reg.body)).toBe(201);
    const d = await api().get(`/v1/admin/drivers/${v.body.user.id}`).set(bearer(admin.token)).expect(200);
    const url = (d.body.license_image_url ?? d.body.driver?.license_image_url) as string;
    expect(url).toContain('/v1/files/download');
    const got = await api().get(url).buffer(true).expect(200);
    expect(got.headers['content-type']).toContain('image/jpeg');
    expect(got.headers['cache-control']).toContain('no-store');
    expect(Buffer.compare(got.body as Buffer, JPG)).toBe(0);
    expect((await api().get(url.replace(/sig=[^&]+/, 'sig=' + 'a'.repeat(64)))).status).toBeGreaterThanOrEqual(400);
    expect((await api().get(url.replace(/&?sig=[^&]+/, ''))).status).toBeGreaterThanOrEqual(400);
    expect((await api().get(url.replace(/sig=[^&]+/, 'sig=' + 'a'.repeat(64)))).status).toBeLessThan(500);
  });

  it('the cashier gets an upload link for evidence and can upload a photo to it', async () => {
    const { scanner, driver } = await world();
    const r = await api().post('/v1/scanner/uploads/evidence').set(bearer(scanner.token)).send({}).expect(200);
    expect(r.body.key).toMatch(/^evidence\//);
    expect(r.body.method).toBe('PUT');
    await api().put(r.body.upload_url).set('Content-Type', 'image/jpeg').send(JPG).expect(201);
    expect((await api().post('/v1/scanner/uploads/evidence').set(bearer(driver.token)).send({})).status).toBe(403);
  });
});

describe('cashier cancels a sale waiting for the driver', () => {
  it('only the cashier who made it, only while pending; the driver can no longer confirm', async () => {
    const { admin, scanner, driver } = await world();
    const other = await makeScanner(admin.token, 'ماسح 2');
    const tea = await makeItem(admin.token, 10, 1500);
    await api().post('/v1/scanner/rewards').set(bearer(scanner.token)).send({ client_event_id: uuid(), qr: await driver.qr(), outcome: 'POINTS_AND_CASH', ...trip() }).expect(201);
    const o = await api().post('/v1/scanner/orders').set(bearer(scanner.token))
      .send({ client_event_id: uuid(), qr: await driver.qr(), pay_asset: 'POINTS', items: [{ item_id: tea, qty: 1 }] });
    expect(o.status, JSON.stringify(o.body)).toBe(201);
    expect((await api().post(`/v1/scanner/orders/${o.body.order_id}/cancel`).set(bearer(other.token)).send({})).status).toBe(404);
    const c = await api().post(`/v1/scanner/orders/${o.body.order_id}/cancel`).set(bearer(scanner.token)).send({}).expect(200);
    expect(c.body.status).toBe('cancelled');
    expect((await api().post(`/v1/scanner/orders/${o.body.order_id}/cancel`).set(bearer(scanner.token)).send({})).body.code).toBe('ORDER_NOT_PENDING');
    const conf = await api().post(`/v1/driver/orders/${o.body.order_id}/confirm`).set(bearer(driver.token)).send({ kid: driver.kid, signature: await driver.sign(o.body.confirm_message) });
    expect(conf.status).toBeGreaterThanOrEqual(400);
    expect((await api().get('/v1/driver/wallet').set(bearer(driver.token))).body.points).toBe(30); // nothing taken
    expect((await api().get('/v1/scanner/activity').set(bearer(scanner.token))).body.orders[0].status).toBe('cancelled');
  });
});

describe('admin: driver phones', () => {
  it('lists pending phones and revokes one: its QR stops working at once', async () => {
    const { admin, scanner, driver } = await world();
    const { generateDeviceKeyPair, createQr } = await import('@tf/qr-protocol');
    const k2 = await generateDeviceKeyPair();
    const add = await api().post('/v1/driver/devices').set(bearer(driver.token))
      .send({ kid: 'secondphone1', public_jwk: k2.publicJwk, otp: await otp(driver.phone, 'device') });
    expect(add.status).toBe(201);
    const pending = await api().get('/v1/admin/driver-devices').set(bearer(admin.token)).expect(200);
    expect(pending.body.map((d: { id: string }) => d.id)).toContain(add.body.id);
    const active = await api().get('/v1/admin/driver-devices?status=active').set(bearer(admin.token)).expect(200);
    const first = active.body.find((d: { driver_id: string }) => d.driver_id === driver.id);
    expect(first).toBeTruthy();
    expect((await api().get('/v1/admin/driver-devices?status=wrong').set(bearer(admin.token))).status).toBe(400);

    await api().post(`/v1/admin/driver-devices/${first.id}/revoke`).set(bearer(admin.token)).send({}).expect(200);
    expect((await api().post('/v1/scanner/scan').set(bearer(scanner.token)).send({ qr: await driver.qr() })).body.code).toBe('DEVICE_REVOKED');
    const revoked = await api().get('/v1/admin/driver-devices?status=revoked').set(bearer(admin.token)).expect(200);
    expect(revoked.body.map((d: { id: string }) => d.id)).toContain(first.id);
    // the pending phone is untouched and can still be approved
    await api().post(`/v1/admin/driver-devices/${add.body.id}/approve`).set(bearer(admin.token)).send({}).expect(200);
    const qr2 = await createQr(k2.privateKey, { memberId: driver.id, kid: 'secondphone1', nowSec: Date.now() / 1000 });
    expect((await api().post('/v1/scanner/scan').set(bearer(scanner.token)).send({ qr: qr2 })).status).toBe(200);
    // not for cashiers or drivers
    expect((await api().get('/v1/admin/driver-devices').set(bearer(scanner.token))).status).toBe(403);
    expect((await api().post(`/v1/admin/driver-devices/${add.body.id}/revoke`).set(bearer(driver.token)).send({})).status).toBe(403);
    expect((await api().post(`/v1/admin/driver-devices/${uuid()}/revoke`).set(bearer(admin.token)).send({})).status).toBe(404);
  });
});

describe('admin: who may sign in on a cashier device', () => {
  it('replaces the list: a removed cashier cannot sign in there, an added one can; changes are audited', async () => {
    await resetDb();
    const admin = await makeAdmin();
    const a = await makeScanner(admin.token, 'كاشير أ');
    const b = await makeScanner(admin.token, 'كاشير ب');
    const login = (s: typeof a) => api().post('/v1/auth/staff/login').send({ login: s.phone, password: 'scannerpass1', device_id: a.deviceId, device_secret: a.secret });
    expect((await login(b)).status).not.toBe(200); // b is bound to its own device only
    await api().put(`/v1/admin/scanner-devices/${a.deviceId}/staff`).set(bearer(admin.token)).send({ staff_ids: [b.id] }).expect(200);
    expect((await login(b)).status).toBe(200);
    expect((await login(a)).status).not.toBe(200);
    const list = await api().get('/v1/admin/scanner-devices').set(bearer(admin.token)).expect(200);
    expect(list.body.find((d: { id: string }) => d.id === a.deviceId).staff.map((s: { id: string }) => s.id)).toEqual([b.id]);
    const audit = await api().get('/v1/admin/audit-logs').set(bearer(admin.token));
    expect(JSON.stringify(audit.body)).toContain('scanner_device.bind');
    expect((await api().put(`/v1/admin/scanner-devices/${uuid()}/staff`).set(bearer(admin.token)).send({ staff_ids: [] })).status).toBe(404);
    expect((await api().put(`/v1/admin/scanner-devices/${a.deviceId}/staff`).set(bearer(admin.token)).send({ staff_ids: ['x'] })).status).toBe(400);
    expect((await api().put(`/v1/admin/scanner-devices/${a.deviceId}/staff`).set(bearer(b.token)).send({ staff_ids: [] })).status).toBe(403);
  });
});
