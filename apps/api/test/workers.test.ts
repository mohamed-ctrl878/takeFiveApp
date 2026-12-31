import { beforeEach, describe, expect, it } from 'vitest';
import { createQr, generateDeviceKeyPair } from '@tf/qr-protocol';
import { randomToken } from '../src/lib/crypto.js';
import { api, bearer, makeAdmin, makeScanner, makeVehicleClass, otp, owner as db, resetDb, uuid } from './helpers.js';

type Admin = Awaited<ReturnType<typeof makeAdmin>>;
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
let seq = 0;

/** A place worker added by the administration, signed in on their own phone (the first phone is active at once). */
async function makeWorker(boss: Admin, approve = true) {
  const phone = `+20128${String(Date.now()).slice(-5)}${String(++seq).padStart(3, '0')}`;
  const u = await api().post('/v1/admin/uploads/id-card').set(bearer(boss.token)).send({ content_type: 'image/jpeg' });
  await api().put(u.body.upload_url).set('Content-Type', 'image/jpeg').send(JPG).expect(201);
  const r = await api().post('/v1/admin/drivers').set(bearer(boss.token))
    .send({ member_type: 'worker', phone, name: 'عامل المطبخ', id_image_key: u.body.key, approve });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const v = await api().post('/v1/auth/otp/verify').send({ phone, code: await otp(phone, 'login') });
  const token = v.body.access_token as string;
  const keys = await generateDeviceKeyPair();
  // Random, like the other tests: a name built from the clock was 7 characters (refused, min 8) for 10 s in every 100.
  const kid = `kw${randomToken(8)}`;
  { const dv = await api().post("/v1/driver/devices").set(bearer(token)).send({ kid, public_jwk: keys.publicJwk }); expect(dv.status, JSON.stringify(dv.body)).toBe(201); }
  return { id: r.body.id as string, token, phone, qr: () => createQr(keys.privateKey, { memberId: r.body.id, kid, nowSec: Date.now() / 1000 }) };
}
async function counter(boss: Admin, station: 'food' | 'drinks' | 'gate', name: string) {
  const s = await makeScanner(boss.token, name);
  if (station !== 'gate') await api().patch(`/v1/admin/staff/${s.id}`).set(bearer(boss.token)).send({ station }).expect(200);
  return s;
}
const kinds = (wallet: any) => Object.fromEntries(wallet.kinds.map((k: any) => [k.name_ar, k.available]));

describe('place workers: food every work day, nothing at the gate', () => {
  let boss: Admin; let sandwich: string; let hot: string; let cheese: string; let tea: string; let workerRow: string;
  beforeEach(async () => {
    await resetDb();
    boss = await makeAdmin();
    await makeVehicleClass(boss.token);
    sandwich = (await api().post('/v1/admin/food/kinds').set(bearer(boss.token)).send({ code: 'SANDWICH', name_ar: 'ساندويتش', station: 'food' }).expect(201)).body.id;
    hot = (await api().post('/v1/admin/food/kinds').set(bearer(boss.token)).send({ code: 'HOT', name_ar: 'مشروب ساخن', station: 'drinks' }).expect(201)).body.id;
    cheese = (await api().post('/v1/admin/catalog-items').set(bearer(boss.token)).send({ name_ar: 'ساندويتش جبن', food_kind_id: sandwich }).expect(201)).body.id;
    tea = (await api().post('/v1/admin/catalog-items').set(bearer(boss.token)).send({ name_ar: 'شاي', food_kind_id: hot }).expect(201)).body.id;
    const rows = (await api().get('/v1/admin/vehicle-classes').set(bearer(boss.token))).body;
    workerRow = rows.find((r: any) => r.member_type === 'worker').id;
    await api().put(`/v1/admin/vehicle-classes/${workerRow}/food`).set(bearer(boss.token))
      .send({ items: [{ food_kind_id: sandwich, qty: 2 }, { food_kind_id: hot, qty: 3 }] }).expect(200);
  });

  it('only the administration registers a worker, and their row never carries points', async () => {
    // The driver app cannot choose it.
    const phone = '+201280000001';
    const v = await api().post('/v1/auth/otp/verify').send({ phone, code: await otp(phone, 'login') });
    const self = await api().post('/v1/driver/register').set(bearer(v.body.access_token)).send({ member_type: 'worker', name: 'عامل', id_image_key: 'id-card/2026-01-01/x.jpg' });
    expect(self.status).toBe(400);

    expect((await api().patch(`/v1/admin/vehicle-classes/${workerRow}`).set(bearer(boss.token)).send({ reward_points: 10 })).status).toBe(400);
    await expect(db.query(`UPDATE vehicle_classes SET reward_points = 5 WHERE id = $1`, [workerRow])).rejects.toThrow(/worker_no_points/);

    const w = await makeWorker(boss);
    const me = (await api().get('/v1/driver/me').set(bearer(w.token))).body;
    expect(me).toMatchObject({ member_type: 'worker', plate: null, verification_status: 'approved' });
    const list = (await api().get('/v1/admin/drivers?member_type=worker').set(bearer(boss.token))).body;
    expect(list.map((d: any) => d.id)).toEqual([w.id]);
  });

  it('the gate gives no reward, no visit and no grant; the administration cannot add points', async () => {
    const w = await makeWorker(boss);
    const gate = await counter(boss, 'gate', 'البوابة');
    const card = await api().post('/v1/scanner/scan').set(bearer(gate.token)).send({ qr: await w.qr() });
    expect(card.status, JSON.stringify(card.body)).toBe(200);
    expect(card.body.member_type).toBe('worker');
    for (const outcome of ['POINTS', 'NONE']) {
      const r = await api().post('/v1/scanner/rewards').set(bearer(gate.token)).send({ client_event_id: uuid(), qr: await w.qr(), outcome });
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('WORKER_NO_REWARD');
    }
    expect((await db.query(`SELECT count(*)::int AS n FROM visits WHERE driver_id = $1`, [w.id])).rows[0].n).toBe(0);
    const ask = await api().post('/v1/scanner/grant-requests').set(bearer(gate.token))
      .send({ client_key: uuid(), driver_id: w.id, asset: 'POINTS', amount: 10, reason: 'مكافأة' });
    expect(ask.status).toBe(409);
    const grant = await api().post(`/v1/admin/drivers/${w.id}/grants`).set(bearer(boss.token)).set('Idempotency-Key', uuid()).send({ asset: 'POINTS', amount: 50 });
    expect(grant.body.code).toBe('WORKER_NO_REWARD');
    const adj = await api().post('/v1/admin/adjustments').set(bearer(boss.token)).set('Idempotency-Key', uuid())
      .send({ driver_id: w.id, asset: 'POINTS', amount: 50, reason: 'تصحيح للتجربة' });
    expect(adj.body.code).toBe('WORKER_NO_REWARD');
  });

  it('each counter hands out the day\'s allowance once; above it goes to the administration', async () => {
    const w = await makeWorker(boss);
    const food = await counter(boss, 'food', 'كاشير الطعام');
    const drinks = await counter(boss, 'drinks', 'كاشير المشروبات');

    // The app shows today's allowance before any counter.
    const app = (await api().get('/v1/driver/food').set(bearer(w.token))).body;
    expect(kinds(app.wallet)).toEqual({ 'ساندويتش': 2, 'مشروب ساخن': 3 });
    expect(app.wallet.valid_until).not.toBeNull();

    const scan = await api().post('/v1/scanner/kitchen/scan').set(bearer(food.token)).send({ qr: await w.qr() });
    expect(scan.status, JSON.stringify(scan.body)).toBe(200);
    expect(kinds(scan.body.wallet)).toEqual({ 'ساندويتش': 2 }); // the food counter sees its own kinds
    const give = async (who: typeof food, item: string, qty: number, extra = false) => api().post('/v1/scanner/kitchen/redeem').set(bearer(who.token))
      .send({ client_event_id: uuid(), qr: await w.qr(), lines: [{ item_id: item, qty }], allow_extra: extra, reason: extra ? 'جوعان' : undefined });
    const r1 = await give(food, cheese, 2);
    expect(r1.status, JSON.stringify(r1.body)).toBe(201);
    expect(r1.body.pay_asset).toBe('FOOD');

    // Nothing more today, even with a reason: the counter asks the administration.
    const more = await give(food, cheese, 1, true);
    expect(more.status).toBe(409);
    expect(more.body.code).toBe('WORKER_DAILY_DONE');
    const req = await api().post('/v1/scanner/kitchen/extra-requests').set(bearer(food.token))
      .send({ client_key: uuid(), qr: await w.qr(), lines: [{ item_id: cheese, qty: 1 }], reason: 'وردية مضاعفة' });
    expect(req.status, JSON.stringify(req.body)).toBe(201);
    const ok = await api().post(`/v1/admin/food-requests/${req.body.id}/approve`).set(bearer(boss.token)).send({});
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);

    // The drinks counter has its own three; scanning again the same day adds nothing.
    expect((await give(drinks, tea, 1)).status).toBe(201);
    const again = await api().post('/v1/scanner/kitchen/scan').set(bearer(drinks.token)).send({ qr: await w.qr() });
    expect(kinds(again.body.wallet)).toEqual({ 'مشروب ساخن': 2 });
    const lots = await db.query(`SELECT kind_id, qty, work_day FROM food_lots WHERE user_id = $1`, [w.id]);
    expect(lots.rows).toHaveLength(2);
    const daily = await db.query(`SELECT count(*)::int AS n FROM food_entries WHERE user_id = $1 AND reason = 'grant' AND note = 'daily'`, [w.id]);
    expect(daily.rows[0].n).toBe(2);

    // The worker's orders count for the recipes like any other paid order.
    const paid = await db.query(`SELECT count(*)::int AS n FROM orders WHERE driver_id = $1 AND status = 'paid' AND pay_asset = 'FOOD'`, [w.id]);
    expect(paid.rows[0].n).toBe(3);
  });

  it('the allowance renews when the next work day starts, at the hour the owner sets', async () => {
    const w = await makeWorker(boss);
    await api().patch('/v1/admin/settings').set(bearer(boss.token)).send({ settings: { workerDayStartHour: 4 } }).expect(200);
    expect((await api().patch('/v1/admin/settings').set(bearer(boss.token)).send({ settings: { workerDayStartHour: 24 } })).status).toBe(400);
    const food = await counter(boss, 'food', 'كاشير الطعام');
    await api().post('/v1/scanner/kitchen/scan').set(bearer(food.token)).send({ qr: await w.qr() }).expect(200);
    const { rows: [lot] } = await db.query(
      `SELECT l.work_day::text AS day, extract(hour FROM l.expires_at AT TIME ZONE r.timezone)::int AS hour,
              extract(minute FROM l.expires_at AT TIME ZONE r.timezone)::int AS minute,
              ((now() AT TIME ZONE r.timezone) - interval '4 hours')::date::text AS today
       FROM food_lots l, rest_settings r WHERE l.user_id = $1 AND l.kind_id = $2`, [w.id, sandwich]);
    expect(lot).toMatchObject({ hour: 4, minute: 0 });
    expect(lot.day).toBe(lot.today);

    // Yesterday's lots (moved back a day and ended) do not block today's.
    await api().post('/v1/scanner/kitchen/redeem').set(bearer(food.token))
      .send({ client_event_id: uuid(), qr: await w.qr(), lines: [{ item_id: cheese, qty: 2 }] }).expect(201);
    await db.query(`UPDATE food_lots SET work_day = work_day - 1, expires_at = now() - interval '1 minute' WHERE user_id = $1`, [w.id]);
    const next = await api().post('/v1/scanner/kitchen/scan').set(bearer(food.token)).send({ qr: await w.qr() });
    expect(kinds(next.body.wallet)).toEqual({ 'ساندويتش': 2 });
  });

  it('gives nothing to a worker who is not approved yet, or to anyone else', async () => {
    const pending = await makeWorker(boss, false);
    const app = await api().get('/v1/driver/food').set(bearer(pending.token));
    expect(app.status).toBe(403); // the app opens only after the approval
    const food = await counter(boss, 'food', 'كاشير الطعام');
    expect((await api().post('/v1/scanner/kitchen/scan').set(bearer(food.token)).send({ qr: await pending.qr() })).body.code).toBe('DRIVER_NOT_ACTIVE');
    expect((await db.query(`SELECT count(*)::int AS n FROM food_lots WHERE user_id = $1`, [pending.id])).rows[0].n).toBe(0);
  });
});
