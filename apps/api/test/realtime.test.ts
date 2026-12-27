import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { io as connect, type Socket } from 'socket.io-client';
import { attachRealtime } from '../src/realtime.js';
import { api, app, bearer, makeAdmin, makeDriver, makeItem, makeScanner, makeVehicleClass, owner, resetDb, uuid } from './helpers.js';
import { routeChange } from '../src/services/live.js';

let server: Server;
let io: ReturnType<typeof attachRealtime>;
let url: string;
const sockets: Socket[] = [];

beforeAll(async () => {
  server = createServer(app);
  io = attachRealtime(server);
  await new Promise<void>((r) => server.listen(0, r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  sockets.forEach((s) => s.close());
  await new Promise((r) => io.close(r));
});

const open = (token: string) => new Promise<Socket>((resolve, reject) => {
  const s = connect(url, { path: '/v1/realtime', auth: { token }, transports: ['websocket'] });
  sockets.push(s);
  s.on('connect', () => resolve(s));
  s.on('connect_error', reject);
});
const next = <T>(s: Socket, event: string) => new Promise<T>((resolve) => s.once(event, resolve));

describe('realtime', () => {
  it('pushes the confirmation request to the driver and the payment to the scanner', async () => {
    await resetDb();
    const admin = await makeAdmin();
    const vc = await makeVehicleClass(admin.token, 50, 0);
    const scanner = await makeScanner(admin.token);
    const driver = await makeDriver(admin.token, vc);
    const item = await makeItem(admin.token, 20, null);
    const ds = await open(driver.token);
    const ss = await open(scanner.token);

    const walletUpdate = next<{ balance: { points: number } }>(ds, 'wallet.updated');
    await api().post('/v1/scanner/rewards').set(bearer(scanner.token)).send({ client_event_id: uuid(), qr: await driver.qr(), outcome: 'POINTS', vehicle_class_id: vc });
    expect((await walletUpdate).balance.points).toBe(50);

    const request = next<{ order_id: string; total: number; confirm_message: string }>(ds, 'order.confirmation_requested');
    await api().post('/v1/scanner/orders').set(bearer(scanner.token))
      .send({ client_event_id: uuid(), qr: await driver.qr(), pay_asset: 'POINTS', items: [{ item_id: item, qty: 1 }] });
    const req = await request;
    expect(req.total).toBe(20);

    const paid = next<{ status: string }>(ss, 'order.paid');
    await api().post(`/v1/driver/orders/${req.order_id}/confirm`).set(bearer(driver.token))
      .send({ kid: driver.kid, signature: await driver.sign(req.confirm_message) });
    expect((await paid).status).toBe('paid');
  });

  it('hides from the instant balance what the administration hides, and tells open driver apps when that changes', async () => {
    await resetDb();
    const admin = await makeAdmin();
    const vc = await makeVehicleClass(admin.token, 50, 0);
    const scanner = await makeScanner(admin.token);
    const driver = await makeDriver(admin.token, vc);
    const ds = await open(driver.token);
    const view = new Promise<{ topic: string }>((resolve) => ds.on('live', (m: { topic: string }) => { if (m.topic === 'view') resolve(m); }));
    await api().patch('/v1/admin/settings').set(bearer(admin.token)).send({ settings: { driverView: { points: false } } }).expect(200);
    expect(await view).toMatchObject({ topic: 'view' });

    const walletUpdate = next<{ balance: { points: number | null; cash_minor: number | null }; reason: string }>(ds, 'wallet.updated');
    await api().post('/v1/scanner/rewards').set(bearer(scanner.token)).send({ client_event_id: uuid(), qr: await driver.qr(), outcome: 'POINTS', vehicle_class_id: vc });
    expect(await walletUpdate).toEqual({ balance: { points: null, cash_minor: 0 }, reason: 'reward' });
  });

  it('refuses connections without a valid token', async () => {
    await expect(open('garbage')).rejects.toThrow(/UNAUTHENTICATED/);
  });
});

type Live = { topic: string; id?: string };
/** Records every `live` message a socket gets. */
const watch = (s: Socket) => {
  const got: Live[] = [];
  s.on('live', (e: Live) => got.push(e));
  const wait = (topic: string, ms = 3000) => new Promise<Live>((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      const hit = got.find((e) => e.topic === topic);
      if (hit) { got.splice(got.indexOf(hit), 1); resolve(hit); } else if (Date.now() - t0 > ms) reject(new Error(`no ${topic}; got ${JSON.stringify(got)}`)); else setTimeout(tick, 20);
    };
    tick();
  });
  const settle = () => new Promise((r) => setTimeout(r, 300));
  return { got, wait, settle, clear: () => got.splice(0) };
};

describe('live updates for open screens', () => {
  it('each person gets the changes they show, and nobody else\'s', async () => {
    await resetDb();
    const admin = await makeAdmin();
    await makeVehicleClass(admin.token, 50, 0);
    const gate = await makeScanner(admin.token, 'بوابة');
    const kitchen = await makeScanner(admin.token, 'مطبخ');
    await api().patch(`/v1/admin/staff/${kitchen.id}`).set(bearer(admin.token)).send({ station: 'food' }).expect(200);
    const other = await makeDriver(admin.token);
    const [a, g, k, o] = await Promise.all([admin, gate, kitchen, other].map(async (x) => watch(await open(x.token))));

    // A new sign-up shows in the admin list; approving it moves the driver's own screen.
    const d = await makeDriver(admin.token, undefined, false);
    await a.wait('drivers');
    const ds = watch(await open(d.token));
    await api().post(`/v1/admin/drivers/${d.id}/approve`).set(bearer(admin.token)).send({}).expect(200);
    await ds.wait('account');

    // An admin grant reaches the driver's balance; a counter cash-out reaches the gate, not the kitchen.
    await api().post(`/v1/admin/drivers/${d.id}/grants`).set(bearer(admin.token)).set('Idempotency-Key', uuid()).send({ asset: 'EGP', amount: 30000 }).expect(201);
    await ds.wait('wallet');
    await api().post('/v1/scanner/cash-outs').set(bearer(gate.token)).send({ client_event_id: uuid(), qr: await d.qr(), amount_minor: 10000, method: 'cash' }).expect(201);
    await Promise.all([g.wait('withdrawals'), a.wait('withdrawals'), ds.wait('withdrawals'), g.wait('activity').catch(() => undefined)]);

    // A price change reaches every cashier and the admins.
    await makeItem(admin.token, 5, null, 'ماء');
    await Promise.all([g.wait('config'), k.wait('config'), a.wait('config')]);

    // An alert written by another connection (the worker) reaches the admins.
    await owner.query(`INSERT INTO anomaly_alerts (rule, subject_type, window_key, details) VALUES ('GRANT_BURST', 'scanner', gen_random_uuid()::text, '{}')`);
    await a.wait('alerts');

    // Nothing is sent for a change that is rolled back.
    await a.settle(); a.clear(); // (the cash grant above raised an alert of its own)
    const c = await owner.connect();
    try { await c.query('BEGIN'); await c.query(`INSERT INTO anomaly_alerts (rule, subject_type, window_key, details) VALUES ('GRANT_BURST', 'scanner', gen_random_uuid()::text, '{}')`); await c.query('ROLLBACK'); } finally { c.release(); }
    await a.settle();
    expect(a.got.filter((e) => e.topic === 'alerts')).toHaveLength(0);

    // A new notification for the cashier says it is new, so the app can chime (and not for edits).
    const n = (await owner.query(`INSERT INTO notifications (user_id, kind, title, body) VALUES ($1,'test','t','') RETURNING id`, [gate.id])).rows[0].id;
    expect(await g.wait('notifications')).toEqual({ topic: 'notifications', id: n, op: 'new' });
    await owner.query(`UPDATE notifications SET read_at = now() WHERE id = $1`, [n]);
    expect(await g.wait('notifications')).toEqual({ topic: 'notifications', id: n });

    // Suspending a cashier tells that cashier's screen to check its session.
    await api().patch(`/v1/admin/staff/${kitchen.id}`).set(bearer(admin.token)).send({ status: 'suspended' }).expect(200);
    await k.wait('session');

    await Promise.all([o.settle(), k.settle()]);
    expect(o.got).toEqual([]); // another driver: nothing from this driver, the cashiers or the admins
    expect(k.got.map((e) => e.topic)).not.toContain('withdrawals');
    expect(ds.got.map((e) => e.topic)).not.toContain('config');
  });

  it('a suspended account cannot open a socket', async () => {
    const admin = await makeAdmin();
    const s = await makeScanner(admin.token, 'موقوف');
    await owner.query(`UPDATE users SET status = 'suspended' WHERE id = $1`, [s.id]);
    await expect(open(s.token)).rejects.toThrow(/UNAUTHENTICATED/);
  });

  it('routes changes by table without personal data', () => {
    expect(routeChange({ t: 'withdrawals', id: 'w', u: 'd1', st: 'pending' })).toEqual([
      { room: 'admins', topic: 'withdrawals', id: 'w' }, { room: 'gate', topic: 'withdrawals', id: 'w' }, { room: 'user:d1', topic: 'withdrawals', id: 'w' }]);
    expect(routeChange({ t: 'users', id: 'x', u: 'x', r: 'driver' }).map((s) => s.room)).toEqual(['admins', 'user:x']);
    expect(routeChange({ t: 'rest_settings', id: '1' }).map((s) => `${s.room}:${s.topic}`)).toEqual(['admins:config', 'scanners:config', 'drivers:view']);
    expect(routeChange({ t: 'unknown_table' })).toEqual([]);
  });
});
