import { beforeEach, describe, expect, it } from 'vitest';
import { cardLinkMessage, createQr, generateDeviceKeyPair, signBytes } from '@tf/qr-protocol';
import { api, bearer, makeAdmin, makeDriver, makeScanner, makeVehicleClass, otp, owner, resetDb, trip, uuid } from './helpers.js';

/**
 * Scanning a driver at the cashier, case by case: who may scan, what a code must look like, the driver's and the phone's
 * state, time, scanning the same code twice (also at the same moment and in another branch), cards, the kitchen, and
 * codes recorded offline and uploaded later.
 */
type Who = { token: string };
type Driver = Awaited<ReturnType<typeof makeDriver>>;
const MIN = 60;
const now = () => Date.now() / 1000;
const scan = (who: Who, qr: unknown) => api().post('/v1/scanner/scan').set(bearer(who.token)).send({ qr });
const kitchenScan = (who: Who, qr: unknown) => api().post('/v1/scanner/kitchen/scan').set(bearer(who.token)).send({ qr });
const reward = (who: Who, qr: string, id = uuid()) =>
  api().post('/v1/scanner/rewards').set(bearer(who.token)).send({ client_event_id: id, qr, outcome: 'POINTS', ...trip() });
const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const nonceOf = (qr: string) => JSON.parse(Buffer.from(qr.split('.')[0]!, 'base64url').toString()).n as string;
/** The answer a cashier sees: OK or the error code. */
const outcome = (r: { status: number; body: any }) => (r.status < 300 ? 'OK' : r.body.code ?? `HTTP ${r.status}`);

async function world() {
  await resetDb({ cooldownMinutes: 0 });
  const boss = await makeAdmin();
  await makeVehicleClass(boss.token);
  const gate = await makeScanner(boss.token, 'بوابة 1');
  const gate2 = await makeScanner(boss.token, 'بوابة 2');
  const cook = await makeScanner(boss.token, 'مطبخ 1');
  const cook2 = await makeScanner(boss.token, 'مطبخ 2');
  for (const c of [cook, cook2]) await api().patch(`/v1/admin/staff/${c.id}`).set(bearer(boss.token)).send({ station: 'food' }).expect(200);
  const d = await makeDriver(boss.token);
  const admin = (path: string, body: object = {}) => api().post(`/v1/admin/${path}`).set(bearer(boss.token)).send(body);
  return { boss, gate, gate2, cook, cook2, d, admin };
}
type W = Awaited<ReturnType<typeof world>>;

describe('scanning: who may scan', () => {
  let w: W;
  beforeEach(async () => { w = await world(); });

  it('only a signed-in gate cashier, on a working tablet', async () => {
    const qr = await w.d.qr();
    expect((await api().post('/v1/scanner/scan').send({ qr })).status).toBe(401);
    expect((await api().post('/v1/scanner/scan').set(bearer('not-a-token')).send({ qr })).status).toBe(401);
    expect((await scan(w.d, qr)).status).toBe(403); // the driver
    expect((await scan(w.boss, qr)).status).toBe(403); // an admin
    expect(outcome(await scan(w.cook, qr))).toBe('FORBIDDEN'); // a kitchen cashier uses the kitchen scan
    expect(outcome(await kitchenScan(w.gate, qr))).toBe('FORBIDDEN');
    // None of these used the code up: the gate can still scan it.
    expect(outcome(await scan(w.gate, qr))).toBe('OK');
  });

  it('a suspended cashier or a cancelled tablet cannot scan', async () => {
    await api().patch(`/v1/admin/staff/${w.gate.id}`).set(bearer(w.boss.token)).send({ status: 'suspended' }).expect(200);
    expect((await scan(w.gate, await w.d.qr())).status).toBeGreaterThanOrEqual(401);
    await w.admin(`scanner-devices/${w.gate2.deviceId}/revoke`);
    expect(outcome(await scan(w.gate2, await w.d.qr()))).toBe('DEVICE_REVOKED');
  });
});

describe('scanning: what the scanned text must be', () => {
  let w: W;
  beforeEach(async () => { w = await world(); });

  it.each([
    ['nothing', undefined, 400],
    ['a number', 12345, 400],
    ['an object', { qr: 'x' }, 400],
    ['longer than 1024 letters', 'a'.repeat(1025), 400],
  ])('refuses %s as a bad request', async (_n, qr, status) => {
    expect((await scan(w.gate, qr)).status).toBe(status);
  });

  it.each([
    ['empty text', ''],
    ['random text', 'hello world'],
    ['a web link', 'https://example.com/a.b'],
    ['three parts', 'a.b.c'],
    ['payload that is not JSON', `${Buffer.from('x').toString('base64url')}.abc`],
    ['a wrong version', `${enc({ v: 2, mid: uuid(), kid: 'k', ts: Math.floor(now()), n: 'n' })}.abc`],
    ['a barcode from a product', '6221031490019'],
  ])('refuses %s as QR_MALFORMED', async (_n, qr) => {
    expect(outcome(await scan(w.gate, qr))).toBe('QR_MALFORMED');
  });

  it('a code for an id that is not a driver (made up, not an id, a cashier) is an unknown driver, never a server error', async () => {
    const ts = Math.floor(now());
    for (const mid of [uuid(), 'not-an-id', "1' OR '1'='1", w.gate.id, w.boss.id]) {
      expect(outcome(await scan(w.gate, `${enc({ v: 1, mid, kid: w.d.kid, ts, n: 'nonce1' })}.${'A'.repeat(86)}`)), mid).toBe('DRIVER_NOT_ACTIVE');
    }
  });

  it('a scanner that adds a line break or spaces: the code is refused, not misread', async () => {
    const qr = await w.d.qr();
    expect(outcome(await scan(w.gate, `${qr}\n`))).not.toBe('OK');
    expect(outcome(await scan(w.gate, ` ${qr}`))).not.toBe('OK');
    expect(outcome(await scan(w.gate, qr))).toBe('OK'); // and the clean code still works after
  });
});

describe('scanning: the driver and the phone', () => {
  let w: W;
  beforeEach(async () => { w = await world(); });

  it('a driver not yet approved: DRIVER_NOT_ACTIVE', async () => {
    const p = await makeDriver(w.boss.token, undefined, false);
    expect(outcome(await scan(w.gate, await p.qr()))).toBe('DRIVER_NOT_ACTIVE');
  });

  it('a suspended driver: DRIVER_NOT_ACTIVE, and the refused code is not used up', async () => {
    await w.admin(`drivers/${w.d.id}/suspend`, { reason: 'اختبار' }).expect(200);
    const qr = await w.d.qr();
    expect(outcome(await scan(w.gate, qr))).toBe('DRIVER_NOT_ACTIVE');
    expect((await owner.query(`SELECT 1 FROM qr_scans WHERE nonce = $1`, [nonceOf(qr)])).rowCount).toBe(0);
  });

  it('a phone the administration cancelled: DEVICE_REVOKED', async () => {
    const dev = (await api().get('/v1/admin/driver-devices?status=active').set(bearer(w.boss.token))).body.find((x: any) => x.driver_id === w.d.id);
    await w.admin(`driver-devices/${dev.id}/revoke`).expect(200);
    expect(outcome(await scan(w.gate, await w.d.qr()))).toBe('DEVICE_REVOKED');
  });

  it('a new phone waiting for approval cannot be used yet; once approved it works', async () => {
    const two = await generateDeviceKeyPair();
    const add = await api().post('/v1/driver/devices').set(bearer(w.d.token)).send({ kid: 'phone-two', public_jwk: two.publicJwk, otp: await otp(w.d.phone, 'device') });
    expect(add.status).toBe(201);
    const qr2 = () => createQr(two.privateKey, { memberId: w.d.id, kid: 'phone-two', nowSec: now() });
    const st = (await owner.query(`SELECT status FROM driver_devices WHERE kid = 'phone-two'`)).rows[0].status;
    if (st === 'pending') {
      expect(outcome(await scan(w.gate, await qr2()))).toBe('QR_SIGNATURE_INVALID');
      const dev = (await api().get('/v1/admin/driver-devices').set(bearer(w.boss.token))).body.find((x: any) => x.kid === 'phone-two');
      await w.admin(`driver-devices/${dev.id}/approve`).expect(200);
    }
    expect(outcome(await scan(w.gate, await qr2()))).toBe('OK');
  });

  it('someone else\'s phone cannot make a code for this driver', async () => {
    const thief = await makeDriver(w.boss.token);
    const forged = await createQr(thief.keys.privateKey, { memberId: w.d.id, kid: w.d.kid, nowSec: now() });
    expect(outcome(await scan(w.gate, forged))).toBe('QR_SIGNATURE_INVALID');
    const ownKid = await createQr(thief.keys.privateKey, { memberId: w.d.id, kid: thief.kid, nowSec: now() });
    expect(outcome(await scan(w.gate, ownKid))).toBe('QR_SIGNATURE_INVALID');
  });

  it('changing the time or nonce of a real code breaks it', async () => {
    const real = await w.d.qr();
    const p = JSON.parse(Buffer.from(real.split('.')[0]!, 'base64url').toString());
    const sig = real.split('.')[1];
    expect(outcome(await scan(w.gate, `${enc({ ...p, ts: p.ts + 60 })}.${sig}`))).toBe('QR_SIGNATURE_INVALID');
    expect(outcome(await scan(w.gate, `${enc({ ...p, n: 'other' })}.${sig}`))).toBe('QR_SIGNATURE_INVALID');
    expect(outcome(await scan(w.gate, real))).toBe('OK');
  });

  it('shows the cashier who was scanned', async () => {
    const r = await scan(w.gate, await w.d.qr());
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ driver_id: w.d.id, manual: false, card_serial: null });
    expect(r.body).toHaveProperty('extra_left');
    expect(r.body).toHaveProperty('deduct_left');
  });
});

describe('scanning: time', () => {
  let w: W;
  beforeEach(async () => { w = await world(); });

  it.each([
    ['just made', 0, 'OK'],
    ['30 minutes old', 30 * MIN, 'OK'],
    ['59 minutes old', 59 * MIN, 'OK'],
    ['61 minutes old', 61 * MIN, 'QR_EXPIRED'],
    ['a day old', 24 * 60 * MIN, 'QR_EXPIRED'],
    ['phone clock 90 s ahead', -90, 'OK'],
    ['phone clock 3 minutes ahead', -3 * MIN, 'QR_EXPIRED'],
    ['phone clock 2 hours behind', 2 * 60 * MIN, 'QR_EXPIRED'],
  ])('a code %s: %s', async (_n, age, expected) => {
    expect(outcome(await scan(w.gate, await w.d.qr(now() - age)))).toBe(expected);
  });

  it('a shorter life in the settings ends the codes already shown on phones', async () => {
    const qr = await w.d.qr(now() - 10 * MIN);
    await api().patch('/v1/admin/settings').set(bearer(w.boss.token)).send({ settings: { qrWindowSec: 5 * MIN } }).expect(200);
    expect(outcome(await scan(w.gate, qr))).toBe('QR_EXPIRED');
    expect(outcome(await scan(w.gate, await w.d.qr()))).toBe('OK');
    const me = (await api().get('/v1/driver/me').set(bearer(w.d.token))).body;
    expect(me.qr_window_sec).toBe(5 * MIN); // the phone learns the new life when it asks again
  });

  it('an expired code is not used up: the error stays QR_EXPIRED, not QR_REPLAYED', async () => {
    const qr = await w.d.qr(now() - 2 * 60 * MIN);
    expect(outcome(await scan(w.gate, qr))).toBe('QR_EXPIRED');
    expect(outcome(await scan(w.gate, qr))).toBe('QR_EXPIRED');
  });
});

describe('scanning: the same code twice', () => {
  let w: W;
  beforeEach(async () => { w = await world(); });

  it('two cashiers scan the same code at the same moment: exactly one gets it', async () => {
    const qr = await w.d.qr();
    const r = await Promise.all([scan(w.gate, qr), scan(w.gate2, qr), scan(w.gate, qr), scan(w.gate2, qr)]);
    expect(r.map(outcome).sort()).toEqual(['OK', 'QR_REPLAYED', 'QR_REPLAYED', 'QR_REPLAYED']);
    expect((await owner.query(`SELECT count(*)::int AS n FROM qr_scans WHERE nonce = $1`, [nonceOf(qr)])).rows[0].n).toBe(1);
  });

  it('the cashier who scanned rewards once; a second reward with the same code is refused; a retry of the same reward is not double', async () => {
    const qr = await w.d.qr();
    expect(outcome(await scan(w.gate, qr))).toBe('OK');
    const id = uuid();
    expect(outcome(await reward(w.gate, qr, id))).toBe('OK');
    expect((await reward(w.gate, qr, id)).status).toBeLessThan(300); // the tablet retried the same request
    expect(outcome(await reward(w.gate, qr))).toBe('QR_REPLAYED');
    expect(outcome(await reward(w.gate2, qr))).toBe('QR_REPLAYED');
    const visits = await owner.query(`SELECT count(*)::int AS n FROM visits WHERE driver_id = $1`, [w.d.id]);
    expect(visits.rows[0].n).toBe(1);
  });

  it('two rewards with one code at the same moment: one visit only', async () => {
    const qr = await w.d.qr();
    const r = await Promise.all([reward(w.gate, qr), reward(w.gate, qr), reward(w.gate2, qr)]);
    expect(r.filter((x) => x.status < 300)).toHaveLength(1);
    expect((await owner.query(`SELECT count(*)::int AS n FROM visits WHERE driver_id = $1`, [w.d.id])).rows[0].n).toBe(1);
  });

  it('a code scanned in one branch cannot be used in another', async () => {
    const tor = (await w.admin('branches', { name_ar: 'فرع الطور' })).body;
    const gateT = await makeScanner(w.boss.token, 'بوابة الطور', tor.id);
    const qr = await w.d.qr();
    expect(outcome(await scan(w.gate, qr))).toBe('OK');
    expect(outcome(await scan(gateT, qr))).toBe('QR_REPLAYED');
    expect(outcome(await reward(gateT, qr))).toBe('QR_REPLAYED');
  });

  it('every new code from the phone works, one after another', async () => {
    for (let i = 0; i < 5; i++) expect(outcome(await scan(i % 2 ? w.gate : w.gate2, await w.d.qr()))).toBe('OK');
  });
});

describe('scanning: the kitchen', () => {
  let w: W;
  beforeEach(async () => { w = await world(); });

  it('the cashier who scanned can scan again to finish; another kitchen cashier or the gate cannot', async () => {
    const qr = await w.d.qr();
    expect(outcome(await kitchenScan(w.cook, qr))).toBe('OK');
    expect(outcome(await kitchenScan(w.cook, qr))).toBe('OK');
    expect(outcome(await kitchenScan(w.cook2, qr))).toBe('QR_REPLAYED');
    expect(outcome(await scan(w.gate, qr))).toBe('QR_REPLAYED');
  });

  it('a code scanned at the gate is not taken in the kitchen', async () => {
    const qr = await w.d.qr();
    expect(outcome(await scan(w.gate, qr))).toBe('OK');
    expect(outcome(await kitchenScan(w.cook, qr))).toBe('QR_REPLAYED');
  });

  it('the kitchen refuses the same bad codes as the gate', async () => {
    expect(outcome(await kitchenScan(w.cook, 'hello'))).toBe('QR_MALFORMED');
    expect(outcome(await kitchenScan(w.cook, await w.d.qr(now() - 2 * 60 * MIN)))).toBe('QR_EXPIRED');
    const thief = await makeDriver(w.boss.token);
    expect(outcome(await kitchenScan(w.cook, await createQr(thief.keys.privateKey, { memberId: w.d.id, kid: w.d.kid, nowSec: now() })))).toBe('QR_SIGNATURE_INVALID');
  });
});

describe('scanning: printed cards', () => {
  let w: W;
  beforeEach(async () => { w = await world(); });
  const blank = async () => {
    const [k] = (await w.admin('cards', { count: 1 }).expect(201)).body;
    return (await w.admin('cards/print', { ids: [k.id] }).expect(200)).body[0] as { id: string; serial: number; code: string };
  };
  const link = async (d: Driver, code: string) =>
    api().post('/v1/driver/card').set(bearer(d.token)).send({ code, kid: d.kid, signature: await signBytes(d.keys.privateKey, new Uint8Array(new TextEncoder().encode(cardLinkMessage(code)))) });

  it('a card works every time, at the gate and in the kitchen, at the same moment too', async () => {
    const k = await blank();
    expect((await link(w.d, k.code)).status).toBe(201);
    const r = await Promise.all([scan(w.gate, k.code), scan(w.gate2, k.code), kitchenScan(w.cook, k.code), kitchenScan(w.cook2, k.code)]);
    expect(r.map(outcome)).toEqual(['OK', 'OK', 'OK', 'OK']);
    expect(r[0]!.body).toMatchObject({ driver_id: w.d.id, card_serial: k.serial });
  });

  it('a card not linked, made up, cancelled, or of a suspended driver is refused', async () => {
    const k = await blank();
    expect(outcome(await scan(w.gate, k.code))).toBe('CARD_NOT_LINKED');
    expect(outcome(await scan(w.gate, `T5C1.${'Q'.repeat(22)}`))).toBe('CARD_UNKNOWN');
    await link(w.d, k.code);
    await w.admin(`drivers/${w.d.id}/suspend`, { reason: 'اختبار' }).expect(200);
    expect(outcome(await scan(w.gate, k.code))).not.toBe('OK');
    const other = await makeDriver(w.boss.token);
    const k2 = await blank();
    await link(other, k2.code);
    await w.admin(`cards/${k2.id}/cancel`, { reason: 'تالف' }).expect(200);
    expect(outcome(await scan(w.gate, k2.code))).toBe('CARD_CANCELLED');
  });

  it('a card code with a small mistake is a bad code, not someone else\'s card', async () => {
    const k = await blank();
    await link(w.d, k.code);
    expect(outcome(await scan(w.gate, k.code.slice(0, -1)))).toBe('QR_MALFORMED');
    expect(outcome(await scan(w.gate, k.code.toLowerCase()))).toBe('QR_MALFORMED');
  });
});

describe('scanning offline, uploaded later', () => {
  async function offline() {
    const w = await world();
    await owner.query(`UPDATE scanner_devices SET last_sync_at = now() - interval '3 hours'`);
    await owner.query(`UPDATE user_status_events SET at = at - interval '1 day'`);
    await owner.query(`UPDATE driver_devices SET approved_at = approved_at - interval '1 day'`);
    return w;
  }
  const event = async (s: Awaited<ReturnType<typeof makeScanner>>, qr: string, at: Date) => ({
    client_event_id: uuid(), type: 'REWARD', device_id: s.deviceId, scanner_member_id: s.id, occurred_at: at.toISOString(),
    rules_version: 1, driver_proof: { qr }, payload: { outcome: 'POINTS', ...trip() },
  });
  const upload = async (s: Who, events: unknown[]) =>
    (await api().post('/v1/sync/events').set(bearer(s.token)).send({ events })).body.results as { client_event_id: string; status: string; reason_code?: string }[];

  it('a code checked offline 2 hours ago is accepted now, judged by the time it was scanned', async () => {
    const w = await offline();
    const at = new Date(Date.now() - 120 * 60_000);
    const [r] = await upload(w.gate, [await event(w.gate, await w.d.qr(at.getTime() / 1000), at)]);
    expect(r!.status).toBe('accepted');
  });

  it('a code already rewarded online cannot be rewarded again offline', async () => {
    const w = await offline();
    const qr = await w.d.qr(now() - 5 * MIN);
    expect(outcome(await scan(w.gate2, qr))).toBe('OK');
    expect(outcome(await reward(w.gate2, qr))).toBe('OK');
    const [r] = await upload(w.gate, [await event(w.gate, qr, new Date(Date.now() - 2 * 60_000))]);
    expect(r!.reason_code).toBe('QR_REPLAYED');
  });

  it('a code only looked at online can still be rewarded once offline (the offline tablet could not know); never twice', async () => {
    const w = await offline();
    const qr = await w.d.qr(now() - 5 * MIN);
    expect(outcome(await scan(w.gate2, qr))).toBe('OK');
    const at = new Date(Date.now() - 2 * 60_000);
    const [a] = await upload(w.gate, [await event(w.gate, qr, at)]);
    expect(a!.status).toBe('accepted');
    const [b] = await upload(w.gate, [await event(w.gate, qr, at)]);
    expect(b!.reason_code).toBe('QR_REPLAYED');
  });

  it('a forged or someone else\'s code recorded offline is flagged, not paid', async () => {
    const w = await offline();
    const thief = await makeDriver(w.boss.token);
    const at = new Date(Date.now() - 10 * 60_000);
    const forged = await createQr(thief.keys.privateKey, { memberId: w.d.id, kid: w.d.kid, nowSec: at.getTime() / 1000 });
    const [r] = await upload(w.gate, [await event(w.gate, forged, at)]);
    expect(r!.status).not.toBe('accepted');
    const pts = (await api().get('/v1/driver/wallet').set(bearer(w.d.token))).body.points;
    expect(pts).toBe(0);
  });
});
