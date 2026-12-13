import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { io as connect, type Socket } from 'socket.io-client';
import { attachRealtime } from '../src/realtime.js';
import { api, app, bearer, makeAdmin, makeDriver, makeItem, makeScanner, makeVehicleClass, resetDb, uuid } from './helpers.js';

let server: Server;
let url: string;
const sockets: Socket[] = [];

beforeAll(async () => {
  server = createServer(app);
  attachRealtime(server);
  await new Promise<void>((r) => server.listen(0, r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  sockets.forEach((s) => s.close());
  await new Promise((r) => server.close(r));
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

  it('refuses connections without a valid token', async () => {
    await expect(open('garbage')).rejects.toThrow(/UNAUTHENTICATED/);
  });
});
