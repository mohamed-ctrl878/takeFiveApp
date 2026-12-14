import { beforeEach, describe, expect, it } from 'vitest';
import { bus } from '../src/services/notify.js';
import { api, bearer, makeAdmin, makeDriver, makeItem, makeScanner, makeVehicleClass, owner, resetDb, trip, uuid } from './helpers.js';

const MIN = 60;
async function world() {
  const boss = await makeAdmin();
  await makeVehicleClass(boss.token);
  return { boss, d: await makeDriver(boss.token), a: await makeScanner(boss.token, 'كاشير أ'), b: await makeScanner(boss.token, 'كاشير ب') };
}
type S = { token: string };
const scan = (s: S, qr: string) => api().post('/v1/scanner/scan').set(bearer(s.token)).send({ qr });
const reward = (s: S, qr: string) => api().post('/v1/scanner/rewards').set(bearer(s.token)).send({ client_event_id: uuid(), qr, outcome: 'POINTS', ...trip() });
const ago = (min: number) => Date.now() / 1000 - min * MIN;

describe('QR lives until it is scanned or one hour passes', () => {
  beforeEach(() => resetDb());

  it('works after 59 minutes and not after 61', async () => {
    const w = await world();
    expect((await scan(w.a, await w.d.qr(ago(59)))).status).toBe(200);
    expect((await scan(w.a, await w.d.qr(ago(61)))).body.code).toBe('QR_EXPIRED');
    expect((await scan(w.a, await w.d.qr(ago(-10)))).body.code).toBe('QR_EXPIRED'); // post-dated
  });

  it('the first scan ends it for everyone, the cashier who scanned can finish, and the phone is told', async () => {
    const w = await world();
    const events: any[] = [];
    const on = (e: any) => events.push(e);
    bus.on('realtime', on);
    const qr = await w.d.qr();
    const n = JSON.parse(Buffer.from(qr.split('.')[0]!, 'base64url').toString()).n;
    const used = async () => (await api().get(`/v1/driver/qr/${n}`).set(bearer(w.d.token))).body.used;
    expect(await used()).toBe(false);
    expect((await scan(w.a, qr)).status).toBe(200);
    bus.off('realtime', on);
    expect(events).toContainEqual({ userId: w.d.id, event: 'qr.used', data: { n } });
    expect(await used()).toBe(true);
    expect((await scan(w.a, qr)).body.code).toBe('QR_REPLAYED');
    expect((await scan(w.b, qr)).body.code).toBe('QR_REPLAYED');
    expect((await reward(w.b, qr)).body.code).toBe('QR_REPLAYED');
    expect((await reward(w.a, qr)).status).toBe(201);
  });

  it('a scan in the last minute leaves time to finish, but not forever', async () => {
    const w = await world();
    const add = (qr: string) => owner.query(`INSERT INTO qr_scans (driver_id, nonce, scanner_id) VALUES ($1,$2,$3)`,
      [w.d.id, JSON.parse(Buffer.from(qr.split('.')[0]!, 'base64url').toString()).n, w.a.id]);
    const late = await w.d.qr(ago(75)); await add(late);
    expect((await reward(w.a, late)).body.code).toBe('QR_EXPIRED');
    const ok = await w.d.qr(ago(65)); await add(ok);
    expect((await reward(w.a, ok)).status).toBe(201);
  });

  it('a code scanned at the gate cannot be spent in the kitchen; a refused sale does not burn the code', async () => {
    const w = await world();
    await api().patch(`/v1/admin/staff/${w.b.id}`).set(bearer(w.boss.token)).send({ station: 'kitchen' }).expect(200);
    await api().post(`/v1/admin/drivers/${w.d.id}/grants`).set(bearer(w.boss.token)).set('Idempotency-Key', uuid()).send({ asset: 'POINTS', amount: 15 }).expect(201);
    const tea = await makeItem(w.boss.token, 10, null);
    const sell = (qr: string, qty: number) => api().post('/v1/scanner/kitchen/sales').set(bearer(w.b.token))
      .send({ client_event_id: uuid(), qr, items: [{ item_id: tea, qty }], expected_total: 10 * qty });
    const gate = await w.d.qr();
    await scan(w.a, gate);
    expect((await sell(gate, 1)).body.code).toBe('QR_REPLAYED');
    const qr = await w.d.qr();
    expect((await sell(qr, 2)).body.code).toBe('INSUFFICIENT_FUNDS');
    expect((await sell(qr, 1)).status).toBe(201);
    expect((await sell(qr, 1)).body.code).toBe('QR_REPLAYED');
  });
});
