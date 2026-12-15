import http, { createServer, type IncomingHttpHeaders } from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { createECDH, randomBytes } from 'node:crypto';
import webpush from 'web-push';
import { beforeEach, describe, expect, it } from 'vitest';
import { config } from '../src/config.js';
import { pushPayload, webPushSender } from '../src/lib/push.js';
import { api, bearer, makeAdmin, makeDriver, makeScanner, makeVehicleClass, otp, owner, resetDb, uuid } from './helpers.js';

const notes = async (userId: string) =>
  (await owner.query(`SELECT kind, title, body FROM notifications WHERE user_id = $1 ORDER BY created_at`, [userId])).rows;
const sub = { endpoint: 'https://push.example.test/abc', keys: { p256dh: 'p'.repeat(40), auth: 'a'.repeat(16) } };

describe('notifications for every app', () => {
  let w: Awaited<ReturnType<typeof world>>;
  async function world() {
    await resetDb({ newDestinationCooldownHours: 0 });
    const admin = await makeAdmin();
    await makeVehicleClass(admin.token);
    const gate = await makeScanner(admin.token, 'بوابة');
    const kitchen = await makeScanner(admin.token, 'مطبخ');
    await api().patch(`/v1/admin/staff/${kitchen.id}`).set(bearer(admin.token)).send({ station: 'kitchen' }).expect(200);
    const driver = await makeDriver(admin.token);
    await owner.query(`UPDATE users SET name = 'سائق التنبيه' WHERE id = $1`, [driver.id]);
    return { admin, gate, kitchen, driver };
  }
  beforeEach(async () => { w = await world(); });

  it('a driver withdrawal request reaches the admins and the gate cashiers, not the kitchen', async () => {
    await api().post(`/v1/admin/drivers/${w.driver.id}/grants`).set(bearer(w.admin.token)).set('Idempotency-Key', uuid()).send({ asset: 'EGP', amount: 20000 }).expect(201);
    const r = await api().post('/v1/driver/withdrawals').set(bearer(w.driver.token)).set('Idempotency-Key', uuid())
      .send({ amount_minor: 6000, method: 'instapay', destination: 'driver@instapay', otp: await otp(w.driver.phone, 'withdrawal') });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const want = { kind: 'withdrawal.pending', title: 'طلب سحب جديد', body: 'سائق التنبيه: 60.00 ج.م' };
    expect(await notes(w.gate.id)).toEqual([want]);
    expect(await notes(w.admin.id)).toContainEqual(want);
    expect(await notes(w.kitchen.id)).toEqual([]);
    // Each one is queued for the person's devices.
    expect((await owner.query(`SELECT count(*)::int AS n FROM outbox_events WHERE topic = 'notify.push' AND payload->>'kind' = 'withdrawal.pending'`)).rows[0].n).toBe(2);
  });

  it('the cashier hears the administration\'s answer to a balance request', async () => {
    const ask = async () => (await api().post('/v1/scanner/grant-requests').set(bearer(w.gate.token))
      .send({ client_key: uuid(), driver_id: w.driver.id, asset: 'POINTS', amount: 40, reason: 'نسي الرمز' }).expect(201)).body.id as string;
    const a = await ask(); const b = await ask();
    await api().post(`/v1/admin/grant-requests/${a}/approve`).set(bearer(w.admin.token)).send({}).expect(200);
    await api().post(`/v1/admin/grant-requests/${b}/reject`).set(bearer(w.admin.token)).send({ reason: 'غير مستحق' }).expect(200);
    expect(await notes(w.gate.id)).toEqual([
      { kind: 'grant_request.approved', title: 'وافقت الإدارة على طلب إضافة الرصيد', body: '40 نقطة إلى سائق التنبيه' },
      { kind: 'grant_request.rejected', title: 'رفضت الإدارة طلب إضافة الرصيد', body: '40 نقطة إلى سائق التنبيه. السبب: غير مستحق' },
    ]);
  });

  it('every role can turn device notifications on and off, and read only their own notification', async () => {
    for (const t of [w.admin.token, w.gate.token, w.driver.token]) {
      expect((await api().get('/v1/me/push/key').set(bearer(t))).body).toEqual({ public_key: null }); // no keys in tests
      await api().post('/v1/me/push/subscribe').set(bearer(t)).send(sub).expect(204);
      expect((await owner.query(`SELECT count(*)::int AS n FROM push_subscriptions`)).rows[0].n).toBe(1); // one device, latest owner
      await api().post('/v1/me/push/unsubscribe').set(bearer(t)).send({ endpoint: sub.endpoint }).expect(204);
    }
    expect((await api().post('/v1/me/push/subscribe').set(bearer(w.gate.token)).send({ ...sub, endpoint: 'http://insecure.test/x' })).status).toBe(400);
    expect((await api().post('/v1/me/push/test').set(bearer(w.admin.token))).body.code).toBe('PUSH_NOT_CONFIGURED');
    expect((await api().get('/v1/me/push/key')).status).toBe(401);

    const n = (await owner.query(`INSERT INTO notifications (user_id, kind, title, body) VALUES ($1,'test','مرحبا','') RETURNING id`, [w.gate.id])).rows[0].id;
    expect((await api().get(`/v1/me/notifications/${n}`).set(bearer(w.gate.token))).body).toMatchObject({ kind: 'test', title: 'مرحبا' });
    expect((await api().get(`/v1/me/notifications/${n}`).set(bearer(w.admin.token))).status).toBe(404);
  });

  it('a tap opens the right page; requests that need action stay on screen', () => {
    expect(JSON.parse(pushPayload('t', 'b', {}, 'withdrawal.pending'))).toMatchObject({ url: '/withdrawals', urgent: true, kind: 'withdrawal.pending' });
    expect(JSON.parse(pushPayload('t', 'b', {}, 'driver.pending'))).toMatchObject({ url: '/drivers?status=pending', urgent: true });
    expect(JSON.parse(pushPayload('t', 'b', {}, 'reward'))).toMatchObject({ url: '/notifications', urgent: false });
  });

  it('sends an encrypted, urgent push to each device and forgets a device that is gone', async () => {
    const got: { path?: string; headers: IncomingHttpHeaders; size: number }[] = [];
    const server = createServer((req, res) => {
      let size = 0;
      req.on('data', (d) => { size += d.length; });
      req.on('end', () => { got.push({ path: req.url, headers: req.headers, size }); res.statusCode = req.url === '/gone' ? 410 : 201; res.end(); });
    });
    await new Promise<void>((r) => server.listen(0, r));
    const base = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // web-push only speaks HTTPS: hand its requests to the local plain-HTTP fake push service.
    const realRequest = https.request;
    (https as any).request = (o: any, cb: any) => http.request({ ...o, protocol: 'http:', agent: undefined }, cb);
    const keys = webpush.generateVAPIDKeys();
    const saved = { ...config.vapid };
    Object.assign(config.vapid, { publicKey: keys.publicKey, privateKey: keys.privateKey, subject: 'mailto:test@example.com' });
    try {
      const device = () => ({ p256dh: createECDH('prime256v1').generateKeys().toString('base64url'), auth: randomBytes(16).toString('base64url') });
      for (const path of ['/phone', '/gone']) {
        await owner.query(`INSERT INTO push_subscriptions (user_id, endpoint, keys) VALUES ($1,$2,$3)`, [w.gate.id, base + path, JSON.stringify(device())]);
      }
      await webPushSender().send(w.gate.id, 'طلب سحب جديد', 'سائق: 60.00 ج.م', {}, 'withdrawal.pending');
      expect(got.map((g) => g.path).sort()).toEqual(['/gone', '/phone']);
      const h = got.find((g) => g.path === '/phone')!;
      expect(h.headers).toMatchObject({ urgency: 'high', 'content-encoding': 'aes128gcm' });
      expect(String(h.headers.authorization)).toMatch(/^vapid t=/);
      expect(h.size).toBeGreaterThan(100); // encrypted: the text is not readable on the way
      expect((await owner.query(`SELECT endpoint FROM push_subscriptions`)).rows).toEqual([{ endpoint: base + '/phone' }]);
    } finally {
      Object.assign(config.vapid, saved);
      (https as any).request = realRequest;
      await new Promise((r) => server.close(r));
    }
  });
});
