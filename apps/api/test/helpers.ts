import pg from 'pg';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { createQr, generateDeviceKeyPair, signBytes } from '@tf/qr-protocol';
import { buildApp } from '../src/app.js';
import { pool } from '../src/db.js';
import { hashPassword, randomToken, sha256, encryptField } from '../src/lib/crypto.js';
import { newTotpSecret, totpCode } from '../src/lib/totp.js';
import { clearLedgerCaches } from '../src/ledger/ledger.js';
import { loginLimiter, otpIpLimiter } from '../src/routes/auth.js';

export const app = buildApp();
export const api = () => request(app);
export const owner = new pg.Pool({ connectionString: process.env.DATABASE_OWNER_URL, max: 3 });

const TABLES = [
  'staff_report_lines', 'staff_reports', 'stock_materials', 'food_entries', 'food_extra_requests', 'food_lots', 'vehicle_food_allowances', 'food_kinds', 'qr_nonce_uses', 'flagged_events', 'order_items', 'orders', 'withdrawals', 'grant_requests', 'visits', 'ledger_entries', 'ledger_transactions',
  'bonus_payouts', 'bonus_runs', 'bonuses', 'license_reads', 'wallets', 'driver_profiles', 'driver_devices', 'staff_device_bindings', 'scanner_devices', 'refresh_tokens', 'otp_codes',
  'notifications', 'push_subscriptions', 'anomaly_alerts', 'audit_logs', 'outbox_events', 'user_status_events', 'rules_versions',
  'manual_identifications', 'reason_options', 'catalog_items', 'vehicle_nationality_rates', 'nationalities', 'vehicle_classes', 'users', 'daily_summary', 'reconciliation_runs',
];

export async function resetDb(settings: Record<string, unknown> = {}) {
  // A request left over from a failed test can still hold a row lock: retry a deadlocked TRUNCATE.
  for (let tries = 1; ; tries++) {
    try { await owner.query(`TRUNCATE ${TABLES.join(', ')} RESTART IDENTITY CASCADE`); break; }
    catch (e) { if ((e as { code?: string }).code !== '40P01' || tries >= 5) throw e; await new Promise((r) => setTimeout(r, 200 * tries)); }
  }
  await owner.query(`DELETE FROM branches WHERE id <> main_branch()`);
  await owner.query(`UPDATE branches SET name_ar = 'الفرع الرئيسي', active = true, address = NULL, phone = NULL, settings = '{}'`);
  await owner.query(`INSERT INTO wallets (kind, code, asset) VALUES
    ('system','ISSUANCE_POINTS','POINTS'),('system','ISSUANCE_EGP','EGP'),('system','SALES_POINTS','POINTS'),('system','SALES_EGP','EGP'),
    ('system','WITHDRAWAL_HOLD_EGP','EGP'),('system','PAYOUTS_EGP','EGP'),('system','ADJUSTMENTS_POINTS','POINTS'),('system','ADJUSTMENTS_EGP','EGP'),
    ('system','WRITE_OFFS_POINTS','POINTS'),('system','WRITE_OFFS_EGP','EGP')`);
  await owner.query(`INSERT INTO vehicle_classes (code, name_ar, reward_points, reward_cash_minor, member_type) VALUES
    ('PHOTOGRAPHER','مصور',0,0,'photographer'),('SECURITY','أمن',0,0,'security'),('TRIP_LEADER','قائد رحلة',0,0,'trip_leader'),
    ('WORKER','عامل في المكان',0,0,'worker')`);
  // Tests written before the food wallet buy with points: keep that on unless a test says otherwise.
  await owner.query(`UPDATE rest_settings SET settings = $1, name = 'استراحة الاختبار'`, [JSON.stringify({ pointsSpendingEnabled: true, ...settings })]);
  clearLedgerCaches();
  otpIpLimiter.reset();
  loginLimiter.reset();
}

export async function setSettings(settings: Record<string, unknown>) {
  await owner.query(`UPDATE rest_settings SET settings = $1`, [JSON.stringify({ pointsSpendingEnabled: true, ...settings })]);
}

export const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

/** Owner with TOTP already enrolled; returns a full-scope token. */
export async function makeAdmin(role: 'owner' | 'admin' = 'owner') {
  const secret = newTotpSecret();
  const email = `${role}-${randomToken(4)}@test.local`.toLowerCase();
  const r = await owner.query(
    `INSERT INTO users (role, name, email, password_hash, totp_secret_enc, totp_enabled) VALUES ($1,$2,$3,$4,$5,true) RETURNING id`,
    [role, `مدير ${role}`, email, await hashPassword('password123'), encryptField(secret)]);
  const res = await api().post('/v1/auth/staff/login').send({ login: email, password: 'password123', totp: totpCode(secret, Date.now()) });
  if (res.status !== 200) throw new Error(`admin login failed: ${JSON.stringify(res.body)}`);
  return { id: r.rows[0].id as string, token: res.body.access_token as string, email, secret };
}

let lastTrip: { vehicle_class_id: string; nationality_id?: string };
/** What the cashier picks: the last vehicle made by makeVehicleClass, and the nationality it is priced for. */
export const trip = () => lastTrip;

export async function makeNationality(adminToken: string, name: string) {
  const r = await api().post('/v1/admin/nationalities').set(bearer(adminToken)).send({ name_ar: name });
  if (r.status !== 201) throw new Error(JSON.stringify(r.body));
  return r.body.id as string;
}
export async function makeRate(adminToken: string, vehicle: string, nationality: string, cash: number) {
  const r = await api().post('/v1/admin/vehicle-rates').set(bearer(adminToken)).send({ vehicle_class_id: vehicle, nationality_id: nationality, cash_minor: cash });
  if (r.status !== 201) throw new Error(JSON.stringify(r.body));
  return r.body.id as string;
}

/** A vehicle, plus (when cash > 0) a trip price for it with one nationality. */
export async function makeVehicleClass(adminToken: string, points = 30, cash = 8000, code = 'MINIBUS') {
  const r = await api().post('/v1/admin/vehicle-classes').set(bearer(adminToken))
    .send({ code, name_ar: 'ميكروباص', reward_points: points });
  if (r.status !== 201) throw new Error(JSON.stringify(r.body));
  lastTrip = { vehicle_class_id: r.body.id };
  if (cash) {
    const nationality = await makeNationality(adminToken, `جنسية ${code}`);
    await makeRate(adminToken, r.body.id, nationality, cash);
    lastTrip.nationality_id = nationality;
  }
  return r.body.id as string;
}

export async function makeItem(adminToken: string, pricePoints: number | null, priceCash: number | null, name = 'شاي') {
  const r = await api().post('/v1/admin/catalog-items').set(bearer(adminToken))
    .send({ name_ar: name, price_points: pricePoints, price_cash_minor: priceCash });
  if (r.status !== 201) throw new Error(JSON.stringify(r.body));
  return r.body.id as string;
}

/** A cashier with a tablet, in `branchId` (default: the admin's branch, or the main one). */
export async function makeScanner(adminToken: string, name = 'ماسح 1', branchId?: string) {
  const phone = `+2010${Math.floor(10000000 + Math.random() * 89999999)}`;
  const s = await api().post('/v1/admin/staff').set(bearer(adminToken)).send({ name, role: 'scanner', phone, password: 'scannerpass1', ...(branchId ? { branch_id: branchId } : {}) });
  if (s.status !== 201) throw new Error(JSON.stringify(s.body));
  const d = await api().post('/v1/admin/scanner-devices').set(bearer(adminToken)).send({ name: `جهاز ${name}`, staff_ids: [s.body.id] });
  const l = await api().post('/v1/auth/staff/login').send({ login: phone, password: 'scannerpass1', device_id: d.body.id, device_secret: d.body.device_secret });
  if (l.status !== 200) throw new Error(JSON.stringify(l.body));
  return { id: s.body.id as string, deviceId: d.body.id as string, token: l.body.access_token as string, phone, secret: d.body.device_secret as string };
}

let phoneSeq = 0;
/** Driver who signed up by OTP, registered, registered a device key, and (optionally) was approved. */
export async function makeDriver(adminToken: string, _vehicleClassId?: string, approve = true) {
  phoneSeq++;
  const phone = `+20111${String(Date.now()).slice(-5)}${String(phoneSeq).padStart(3, '0')}`;
  const o = await api().post('/v1/auth/otp/request').send({ phone });
  const v = await api().post('/v1/auth/otp/verify').send({ phone, code: o.body.dev_code });
  if (v.status !== 200) throw new Error(JSON.stringify(v.body));
  const token = v.body.access_token as string;
  const driverId = v.body.user.id as string;
  const reg = await api().post('/v1/driver/register').set(bearer(token)).send({
    name: `سائق ${phoneSeq}`, license_no: `LIC-${phone}`, plate: `ق ر ${randomToken(6)}`,
  });
  if (reg.status !== 201) throw new Error(JSON.stringify(reg.body));
  const keys = await generateDeviceKeyPair();
  const kid = `k${randomToken(8)}`;
  const dv = await api().post('/v1/driver/devices').set(bearer(token)).send({ kid, public_jwk: keys.publicJwk });
  if (dv.status !== 201) throw new Error(JSON.stringify(dv.body));
  if (approve) {
    const a = await api().post(`/v1/admin/drivers/${driverId}/approve`).set(bearer(adminToken)).send({});
    if (a.status !== 200) throw new Error(JSON.stringify(a.body));
  }
  const qr = (atSec = Date.now() / 1000) => createQr(keys.privateKey, { memberId: driverId, kid, nowSec: atSec });
  const sign = (msg: string) => signBytes(keys.privateKey, new Uint8Array(new TextEncoder().encode(msg)));
  return { id: driverId, token, phone, kid, keys, qr, sign };
}

export async function otp(phone: string, purpose: 'withdrawal' | 'device' | 'login') {
  const r = await api().post('/v1/auth/otp/request').send({ phone, purpose });
  return r.body.dev_code as string;
}

export const uuid = () => randomUUID();
export { pool, sha256 };

let companionSeq = 0;
/** An approved companion (security, photographer, trip leader) with a phone key, like makeDriver. */
export async function makeCompanion(adminToken: string, memberType: 'security' | 'photographer' | 'trip_leader') {
  const phone = `+20127${String(Date.now()).slice(-5)}${String(++companionSeq).padStart(3, '0')}`;
  const o = await api().post('/v1/auth/otp/request').send({ phone });
  const v = await api().post('/v1/auth/otp/verify').send({ phone, code: o.body.dev_code });
  const token = v.body.access_token as string, id = v.body.user.id as string;
  const u = await api().post('/v1/driver/uploads/id-card').set(bearer(token)).send({ content_type: 'image/jpeg' });
  await api().put(u.body.upload_url).set('Content-Type', 'image/jpeg').send(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));
  const reg = await api().post('/v1/driver/register').set(bearer(token)).send({ member_type: memberType, name: 'مرافق', id_image_key: u.body.key });
  if (reg.status !== 201) throw new Error(JSON.stringify(reg.body));
  const keys = await generateDeviceKeyPair();
  const kid = `kc${randomToken(8)}`;
  await api().post('/v1/driver/devices').set(bearer(token)).send({ kid, public_jwk: keys.publicJwk });
  const a = await api().post(`/v1/admin/drivers/${id}/approve`).set(bearer(adminToken)).send({});
  if (a.status !== 200) throw new Error(JSON.stringify(a.body));
  return { id, token, phone, kid, qr: (atSec = Date.now() / 1000) => createQr(keys.privateKey, { memberId: id, kid, nowSec: atSec }) };
}
