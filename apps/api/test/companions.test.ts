import { readFileSync } from 'node:fs';
import pg from 'pg';
import { beforeEach, describe, expect, it } from 'vitest';
import { generateDeviceKeyPair, createQr, signBytes } from '@tf/qr-protocol';
import { api, bearer, makeAdmin, makeDriver, makeItem, makeNationality, makeScanner, makeVehicleClass, otp, owner, resetDb, uuid } from './helpers.js';

const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
let seq = 0;

async function signIn() {
  const phone = `+20122${String(Date.now()).slice(-5)}${String(++seq).padStart(3, '0')}`;
  const v = await api().post('/v1/auth/otp/verify').send({ phone, code: await otp(phone, 'login') });
  return { phone, token: v.body.access_token as string, id: v.body.user.id as string };
}
async function uploadId(token: string, path = '/v1/driver/uploads/id-card') {
  const u = await api().post(path).set(bearer(token)).send({ content_type: 'image/jpeg' });
  expect(u.status).toBe(200);
  const p = await api().put(u.body.upload_url).set('Content-Type', 'image/jpeg').send(JPG);
  expect(p.status).toBe(201);
  return u.body.key as string;
}
async function makeCompanion(adminToken: string, member_type: string) {
  const u = await signIn();
  const r = await api().post('/v1/driver/register').set(bearer(u.token)).send({ member_type, name: 'مرافق', id_image_key: await uploadId(u.token) });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const keys = await generateDeviceKeyPair();
  const kid = `kcomp${++seq}xyz`;
  await api().post('/v1/driver/devices').set(bearer(u.token)).send({ kid, public_jwk: keys.publicJwk }).expect(201);
  await api().post(`/v1/admin/drivers/${u.id}/approve`).set(bearer(adminToken)).send({}).expect(200);
  return {
    ...u, kid,
    qr: (atSec = Date.now() / 1000) => createQr(keys.privateKey, { memberId: u.id, kid, nowSec: atSec }),
    sign: (m: string) => signBytes(keys.privateKey, new Uint8Array(new TextEncoder().encode(m))),
  };
}
async function setPoints(adminToken: string, type: string, points: number) {
  const rows = (await api().get('/v1/admin/vehicle-classes').set(bearer(adminToken))).body;
  const id = rows.find((r: any) => r.member_type === type).id;
  return api().patch(`/v1/admin/vehicle-classes/${id}`).set(bearer(adminToken)).send({ reward_points: points });
}
const grant = (token: string, qr: string, outcome: string) =>
  api().post('/v1/scanner/rewards').set(bearer(token)).send({ client_event_id: uuid(), qr, outcome });

describe('driver companions', () => {
  beforeEach(() => resetDb());

  it.each(['photographer', 'security', 'trip_leader'])('%s: ID card only, points on each visit, never cash', async (type) => {
    const admin = await makeAdmin();
    const s = await makeScanner(admin.token);
    expect((await setPoints(admin.token, type, 15)).status).toBe(200);
    const m = await makeCompanion(admin.token, type);

    const card = await api().post('/v1/scanner/scan').set(bearer(s.token)).send({ qr: await m.qr() });
    expect(card.body).toMatchObject({ member_type: type, plate: null, companion_points: 15, options: null });

    expect((await grant(s.token, await m.qr(), 'POINTS_AND_CASH')).status).toBe(400);
    const ok = await grant(s.token, await m.qr(), 'POINTS');
    expect(ok.body.granted).toEqual({ points: 15, cash_minor: 0 });
    expect((await grant(s.token, await m.qr(), 'POINTS')).body.code).toBe('COOLDOWN_ACTIVE');

    const me = await api().get('/v1/driver/me').set(bearer(m.token));
    expect(me.body.member_type).toBe(type);
    const detail = await api().get(`/v1/admin/drivers/${m.id}`).set(bearer(admin.token));
    expect(detail.body).toMatchObject({ member_type: type, license_no: null, plate: null });
    expect((await api().get(detail.body.id_image_url)).status).toBe(200);
  });

  it('requires an uploaded ID card photo', async () => {
    const u = await signIn();
    const reg = (b: object) => api().post('/v1/driver/register').set(bearer(u.token)).send({ member_type: 'security', name: 'أمن', ...b });
    expect((await reg({})).status).toBe(400);
    expect((await reg({ id_image_key: 'id-card/2026-01-01/neveruploaded.jpg' })).status).toBe(400);
  });

  it('starts at zero points until the admin sets them', async () => {
    const admin = await makeAdmin();
    const s = await makeScanner(admin.token);
    const m = await makeCompanion(admin.token, 'security');
    const r = await grant(s.token, await m.qr(), 'POINTS');
    expect(r.body).toMatchObject({ txn_id: null, granted: { points: 0, cash_minor: 0 } });
  });

  it('spends points but cannot withdraw or be given cash', async () => {
    const admin = await makeAdmin();
    const s = await makeScanner(admin.token);
    await setPoints(admin.token, 'photographer', 50);
    const item = await makeItem(admin.token, 20, 1000);
    const m = await makeCompanion(admin.token, 'photographer');
    await grant(s.token, await m.qr(), 'POINTS');

    const o = await api().post('/v1/scanner/orders').set(bearer(s.token))
      .send({ client_event_id: uuid(), qr: await m.qr(), pay_asset: 'POINTS', items: [{ item_id: item, qty: 1 }] });
    expect(o.status, JSON.stringify(o.body)).toBe(201);
    const c = await api().post(`/v1/driver/orders/${o.body.order_id}/confirm`).set(bearer(m.token))
      .send({ kid: m.kid, signature: await m.sign(o.body.confirm_message) });
    expect(c.body.status).toBe('paid');
    expect((await api().get('/v1/driver/wallet').set(bearer(m.token))).body).toMatchObject({ points: 30, cash_minor: 0 });

    const w = await api().post('/v1/driver/withdrawals').set(bearer(m.token)).set('Idempotency-Key', uuid())
      .send({ amount_minor: 5000, method: 'cash', destination: 'cash', otp: await otp(m.phone, 'withdrawal') });
    expect(w.status).toBe(403);
    const adj = (asset: string) => api().post('/v1/admin/adjustments').set(bearer(admin.token)).set('Idempotency-Key', uuid())
      .send({ driver_id: m.id, asset, amount: 100, reason: 'تعديل اختباري' });
    expect((await adj('EGP')).status).toBe(400);
    expect((await adj('POINTS')).status).toBe(201);
    const give = (asset: string) => api().post(`/v1/admin/drivers/${m.id}/grants`).set(bearer(admin.token)).set('Idempotency-Key', uuid()).send({ asset, amount: 5 });
    expect((await give('EGP')).status).toBe(400);
    expect((await give('POINTS')).body.balance).toEqual({ points: 135, cash_minor: 0 });
  });

  it('offline: points sync, cash is flagged and cannot be approved', async () => {
    const admin = await makeAdmin();
    const s = await makeScanner(admin.token);
    await setPoints(admin.token, 'trip_leader', 10);
    const m = await makeCompanion(admin.token, 'trip_leader');
    const boot = await api().get('/v1/sync/bootstrap').set(bearer(s.token));
    expect(boot.body.drivers[0].member_type).toBe('trip_leader');
    const ev = async (outcome: string) => ({
      client_event_id: uuid(), type: 'REWARD', device_id: s.deviceId, scanner_member_id: s.id, occurred_at: new Date().toISOString(),
      rules_version: boot.body.rules_version, driver_proof: { qr: await m.qr() }, payload: { outcome },
    });
    const send = async (o: string) => (await api().post('/v1/sync/events').set(bearer(s.token)).send({ events: [await ev(o)] })).body.results[0];
    const bad = await send('POINTS_AND_CASH');
    expect(bad.status).toBe('flagged');
    expect((await api().post(`/v1/admin/flagged-events/${bad.flagged_event_id}/resolve`).set(bearer(admin.token)).send({ action: 'approve', note: 'اختبار' })).status).toBe(400);
    expect(await send('POINTS')).toMatchObject({ status: 'accepted', granted: { points: 10, cash_minor: 0 } });
  });

  it('a rejected member can resubmit as another type; old fields are cleared', async () => {
    const admin = await makeAdmin();
    const vc = await makeVehicleClass(admin.token);
    const d = await makeDriver(admin.token, vc, false);
    const reject = () => api().post(`/v1/admin/drivers/${d.id}/reject`).set(bearer(admin.token)).send({ reason: 'نوع خاطئ' }).expect(200);
    const reg = (b: object) => api().post('/v1/driver/register').set(bearer(d.token)).send(b);
    const row = async () => (await owner.query(`SELECT * FROM driver_profiles WHERE user_id = $1`, [d.id])).rows[0];
    await reject();
    expect((await reg({ member_type: 'photographer', name: 'مصور', id_image_key: await uploadId(d.token) })).status).toBe(201);
    expect(await row()).toMatchObject({ member_type: 'photographer', plate: null, license_no_enc: null, license_image_key: null });
    await reject();
    // old installed app: no member_type at all
    expect((await reg({ name: 'سائق', license_no: 'LIC-555', plate: 'س ق 5', vehicle_class_id: vc })).status).toBe(201);
    expect(await row()).toMatchObject({ member_type: 'driver', plate: 'س ق 5', id_image_key: null });
  });

  it('staff can register a companion and filter by type', async () => {
    const admin = await makeAdmin();
    const key = await uploadId(admin.token, '/v1/admin/uploads/id-card');
    const r = await api().post('/v1/admin/drivers').set(bearer(admin.token))
      .send({ member_type: 'security', phone: '01055555555', name: 'أمن الرحلة', id_image_key: key });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const list = (t: string) => api().get(`/v1/admin/drivers?member_type=${t}`).set(bearer(admin.token));
    expect((await list('security')).body).toHaveLength(1);
    expect((await list('driver')).body).toHaveLength(0);
  });

  it('companion reward rows are fixed and never treated as vehicles', async () => {
    const admin = await makeAdmin();
    const rows = (await api().get('/v1/admin/vehicle-classes').set(bearer(admin.token))).body;
    const id = rows.find((r: any) => r.member_type === 'security').id;
    for (const b of [{ name_ar: 'س' }, { code: 'X' }, { active: false }]) {
      expect((await api().patch(`/v1/admin/vehicle-classes/${id}`).set(bearer(admin.token)).send(b)).status).toBe(400);
    }
    // nor can it be priced or offered to the cashier as a vehicle
    const nat = await makeNationality(admin.token, 'روسي');
    expect((await api().post('/v1/admin/vehicle-rates').set(bearer(admin.token)).send({ vehicle_class_id: id, nationality_id: nat, cash_minor: 100 })).status).toBe(400);
    const s = await makeScanner(admin.token);
    const d = await makeDriver(admin.token);
    const bad = await api().post('/v1/scanner/rewards').set(bearer(s.token)).send({ client_event_id: uuid(), qr: await d.qr(), outcome: 'POINTS', vehicle_class_id: id });
    expect(bad.status).toBe(400);
  });
});

describe('migration 002 on a database with existing drivers', () => {
  it('keeps drivers intact and survives a clashing class code', async () => {
    const c = new pg.Client({ connectionString: process.env.DATABASE_OWNER_URL });
    await c.connect();
    const sql = (f: string) => readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8');
    try {
      await c.query('CREATE SCHEMA mig_check; SET search_path = mig_check, public');
      // only the two tables 002 touches, in their 001 shape
      const t = (name: string) => sql('001_init.sql').match(new RegExp(`CREATE TABLE ${name} \\([\\s\\S]*?\\n\\);`))![0].replace(/ REFERENCES \w+\(\w+\)/g, '');
      await c.query(t('vehicle_classes')); await c.query(t('driver_profiles'));
      const vc = (await c.query(`INSERT INTO vehicle_classes (code, name_ar, reward_points, reward_cash_minor) VALUES ('SECURITY','فئة المدير',5,700) RETURNING id`)).rows[0].id;
      await c.query(`INSERT INTO driver_profiles (user_id, license_no_enc, license_no_hash, plate, vehicle_class_id, verification_status) VALUES (gen_random_uuid(),'e','h','p',$1,'approved')`, [vc]);
      await c.query(sql('002_companions.sql'));
      expect((await c.query(`SELECT member_type, plate, verification_status, vehicle_class_id FROM driver_profiles`)).rows)
        .toEqual([{ member_type: 'driver', plate: 'p', verification_status: 'approved', vehicle_class_id: vc }]);
      expect((await c.query(`SELECT reward_cash_minor::int AS cash, member_type FROM vehicle_classes WHERE id = $1`, [vc])).rows[0]).toEqual({ cash: 700, member_type: 'driver' });
      expect((await c.query(`SELECT count(*)::int AS n FROM vehicle_classes WHERE member_type <> 'driver'`)).rows[0].n).toBe(3);
    } finally { await c.query('DROP SCHEMA IF EXISTS mig_check CASCADE'); await c.end(); }
  });
});
