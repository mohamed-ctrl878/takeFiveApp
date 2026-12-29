import { DomainError, MEMBER_TYPE_AR, type MemberType } from '@tf/domain';
import { many, one, type Db } from '../db.js';
import { hashPassword, randomToken, sha256, verifyPassword } from '../lib/crypto.js';
import { signedUrl } from '../lib/storage.js';
import { audit, type AuditActor } from './audit.js';
import { notifyUser } from './notify.js';
import { normalizePhone } from './otp.js';
import { assertReason } from './reasons.js';
import { getRest, restFor } from './settings.js';

/**
 * A driver or companion without phone and without the printed card (migration 015).
 * The cashier finds them by full phone number, the driver types their own PIN, and the cashier gets a short token that
 * works like a scanned code for that cashier only: rewards at the gate, food at the kitchen. Nothing that takes money
 * out (withdrawals, purchases) is allowed with it.
 */
export const MANUAL_PREFIX = 'TFMAN-';
export const isManualToken = (s: string) => s.startsWith(MANUAL_PREFIX);
const TOKEN_RE = /^TFMAN-[A-Za-z0-9_-]{32,64}$/;
/** How long the cashier may work with one identification (from the PIN, or from the administration's approval). */
export const MANUAL_ID_SEC = 15 * 60;
export const PIN_MAX_TRIES = 5;
export const PIN_LOCK_MIN = 30;
const PIN_RE = /^\d{4}$/;
/** A request nobody decided within this time is ended: the driver has left. */
export const REQUEST_TTL_MIN = 120;

// ───────── The driver's PIN ─────────

/**
 * The driver sets the PIN in the app; changing it needs the old one (a forgotten PIN is cleared by the administration).
 * A wrong old PIN is returned, not thrown, so the caller commits the counted try and then throws `error`.
 */
export async function setPin(c: Db, a: { userId: string; pin: string; oldPin?: string; actor: AuditActor; /** Owner/admin, with the driver present typing it (no smartphone). */ byStaff?: boolean }) {
  if (!PIN_RE.test(a.pin)) throw new DomainError('VALIDATION_FAILED', 'PIN must be 4 digits', { field: 'pin' });
  if (/^(\d)\1{3}$/.test(a.pin) || '0123456789'.includes(a.pin) || '9876543210'.includes(a.pin)) {
    throw new DomainError('VALIDATION_FAILED', 'PIN is too easy', { field: 'pin', reason: 'weak' });
  }
  const p = await one(c, `SELECT pin_hash, pin_locked_until FROM driver_profiles WHERE user_id = $1 FOR UPDATE`, [a.userId]);
  if (!p) throw new DomainError('NOT_FOUND', 'Account not found');
  if (p.pin_hash && !a.byStaff) {
    if (p.pin_locked_until && new Date(p.pin_locked_until) > new Date()) throw new DomainError('PIN_LOCKED', 'PIN is locked', { until: p.pin_locked_until });
    if (!a.oldPin || !(await verifyPassword(a.oldPin, p.pin_hash))) {
      const w = await wrongPin(c, a.userId);
      return { error: w.lockedUntil ? new DomainError('PIN_LOCKED', 'PIN is locked', { until: w.lockedUntil }) : new DomainError('PIN_WRONG', 'Old PIN is wrong', { field: 'old_pin', attempts_left: w.left }) };
    }
  }
  await c.query(`UPDATE driver_profiles SET pin_hash = $2, pin_failed = 0, pin_locked_until = NULL, pin_set_at = now() WHERE user_id = $1`,
    [a.userId, await hashPassword(a.pin)]);
  await audit(c, a.actor, a.byStaff ? 'driver.pin_set_by_staff' : p.pin_hash ? 'driver.pin_change' : 'driver.pin_set', 'user', a.userId);
  if (a.byStaff) await notifyUser(c, a.userId, 'pin.set', 'تم وضع رقم سري لحسابك', 'وضعته الإدارة بحضورك. إذا لم تكن أنت فأبلغ الإدارة فوراً.');
  return { error: null };
}

/** Owner/admin: removes the PIN (forgotten) and the lock. The driver sets a new one from the app. */
export async function clearPin(c: Db, a: { driverId: string; actor: AuditActor }) {
  const r = await one(c, `UPDATE driver_profiles SET pin_hash = NULL, pin_failed = 0, pin_locked_until = NULL, pin_set_at = NULL WHERE user_id = $1 RETURNING user_id`, [a.driverId]);
  if (!r) throw new DomainError('NOT_FOUND', 'Account not found');
  await audit(c, a.actor, 'driver.pin_clear', 'user', a.driverId);
  await notifyUser(c, a.driverId, 'pin.cleared', 'تم مسح الرقم السري', 'مسحت الإدارة الرقم السري لحسابك. ضع رقماً جديداً من صفحة «حسابي».');
}

export async function pinState(c: Db, userId: string) {
  const p = await one(c, `SELECT pin_hash IS NOT NULL AS has_pin, pin_set_at, pin_locked_until FROM driver_profiles WHERE user_id = $1`, [userId]);
  if (!p) return { has_pin: false, pin_set_at: null, locked_until: null };
  const locked = p.pin_locked_until && new Date(p.pin_locked_until) > new Date() ? p.pin_locked_until : null;
  return { has_pin: p.has_pin as boolean, pin_set_at: p.pin_set_at, locked_until: locked };
}

async function wrongPin(c: Db, userId: string): Promise<{ left: number; lockedUntil: Date | null }> {
  const r = await one(c,
    `UPDATE driver_profiles SET pin_failed = pin_failed + 1,
       pin_locked_until = CASE WHEN pin_failed + 1 >= $2 THEN now() + make_interval(mins => $3) END
     WHERE user_id = $1 RETURNING pin_failed, pin_locked_until`, [userId, PIN_MAX_TRIES, PIN_LOCK_MIN]);
  if (r.pin_locked_until) {
    await c.query(`UPDATE driver_profiles SET pin_failed = 0 WHERE user_id = $1`, [userId]);
    await notifyUser(c, userId, 'pin.locked', 'تم قفل الرقم السري مؤقتاً',
      `تمت ${PIN_MAX_TRIES} محاولات خاطئة لرقمك السري عند الكاشير. إذا لم تكن أنت فأبلغ الإدارة.`);
  }
  return { left: r.pin_locked_until ? 0 : PIN_MAX_TRIES - r.pin_failed, lockedUntil: r.pin_locked_until };
}

// ───────── At the cashier ─────────

async function assertEnabled(c: Db, scannerId?: string) {
  const { settings } = await restFor(c, scannerId);
  if (!settings.manualIdentify.enabled) throw new DomainError('MANUAL_ID_OFF', 'Manual identification is turned off');
  return settings.manualIdentify;
}

/** One person by the full phone number. Showing the license photo is audited. */
export async function lookupByPhone(c: Db, a: { phone: string; actor: AuditActor }) {
  await assertEnabled(c, a.actor.userId);
  const phone = normalizePhone(a.phone);
  const p = await one(c,
    `SELECT u.id AS driver_id, u.name, u.status, p.verification_status, p.member_type, p.plate, p.license_image_key, p.id_image_key,
       p.pin_hash IS NOT NULL AS has_pin, p.pin_locked_until, vc.name_ar AS vehicle
     FROM users u JOIN driver_profiles p ON p.user_id = u.id LEFT JOIN vehicle_classes vc ON vc.id = p.vehicle_class_id
     WHERE u.phone = $1 AND u.role = 'driver'`, [phone]);
  if (!p) throw new DomainError('NOT_FOUND', 'No account with this phone');
  if (p.verification_status !== 'approved' || p.status !== 'active') throw new DomainError('DRIVER_NOT_ACTIVE', 'Account is not active');
  const photo = p.license_image_key ?? p.id_image_key;
  await audit(c, a.actor, 'driver.manual_lookup', 'user', p.driver_id, { photo_shown: !!photo });
  const locked = p.pin_locked_until && new Date(p.pin_locked_until) > new Date() ? p.pin_locked_until : null;
  return {
    driver_id: p.driver_id as string, name: p.name as string, member_type: p.member_type as MemberType,
    member_type_ar: MEMBER_TYPE_AR[p.member_type as MemberType] ?? p.member_type, plate: p.plate as string | null, vehicle: p.vehicle as string | null,
    photo_url: photo ? signedUrl('get', photo, 300) : null, has_pin: p.has_pin as boolean, pin_locked_until: locked,
  };
}

async function activeDriver(c: Db, driverId: string) {
  const d = await one(c,
    `SELECT u.name, u.status, p.verification_status, p.pin_hash, p.pin_locked_until FROM users u JOIN driver_profiles p ON p.user_id = u.id
     WHERE u.id = $1 AND u.role = 'driver' FOR UPDATE OF p`, [driverId]);
  if (!d) throw new DomainError('NOT_FOUND', 'Account not found');
  if (d.verification_status !== 'approved' || d.status !== 'active') throw new DomainError('DRIVER_NOT_ACTIVE', 'Account is not active');
  return d;
}

/** Identifications this cashier made today without the administration (PIN or direct): the daily count. */
export async function manualUsedToday(c: Db, scannerId: string): Promise<number> {
  const { timezone } = await getRest(c);
  const r = await one(c,
    `SELECT count(*)::int AS n FROM manual_identifications WHERE scanner_id = $1 AND method IN ('pin','direct')
       AND (created_at AT TIME ZONE $2)::date = (now() AT TIME ZONE $2)::date`, [scannerId, timezone]);
  return r.n as number;
}

async function newIdentification(c: Db, a: {
  token: string; clientKey?: string; driverId: string; scannerId: string; deviceId: string | null; method: 'pin' | 'approval' | 'direct'; reason?: string;
}) {
  return one(c,
    `INSERT INTO manual_identifications (token_hash, client_key, driver_id, scanner_id, device_id, method, status, reason, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8, CASE WHEN $6 IN ('pin','direct') THEN now() + make_interval(secs => $9) END) RETURNING id, status, expires_at`,
    [sha256(a.token), a.clientKey ?? null, a.driverId, a.scannerId, a.deviceId, a.method, a.method === 'approval' ? 'pending' : 'active', a.reason ?? null, MANUAL_ID_SEC]);
}

/**
 * The cashier found the person by phone number and compared the license photo with them: served at once, like a scan,
 * within the cashier's daily count (MANUAL_ID_LIMIT above it: then the administration approves).
 */
export async function identifyDirect(c: Db, a: { driverId: string; scannerId: string; deviceId: string | null; actor: AuditActor }) {
  const cfg = await assertEnabled(c, a.scannerId);
  await activeDriver(c, a.driverId);
  if ((await manualUsedToday(c, a.scannerId)) >= cfg.dailyCap) throw new DomainError('MANUAL_ID_LIMIT', 'Daily manual identifications reached', { cap: cfg.dailyCap });
  const token = MANUAL_PREFIX + randomToken(32);
  const m = await newIdentification(c, { token, driverId: a.driverId, scannerId: a.scannerId, deviceId: a.deviceId, method: 'direct' });
  await audit(c, a.actor, 'driver.manual_identify', 'manual_identification', m.id, { driver_id: a.driverId, method: 'direct' });
  return { token, id: m.id as string, status: 'active' as const, expires_at: m.expires_at };
}

/** The driver typed their PIN on the cashier's device. Returns the token the cashier uses in place of a scanned code. */
export async function identifyByPin(c: Db, a: { driverId: string; pin: string; scannerId: string; deviceId: string | null; actor: AuditActor }) {
  const cfg = await assertEnabled(c, a.scannerId);
  const d = await activeDriver(c, a.driverId);
  if (!d.pin_hash) throw new DomainError('PIN_NOT_SET', 'This account has no PIN');
  if (d.pin_locked_until && new Date(d.pin_locked_until) > new Date()) throw new DomainError('PIN_LOCKED', 'PIN is locked', { until: d.pin_locked_until });
  if (!PIN_RE.test(a.pin) || !(await verifyPassword(a.pin, d.pin_hash))) {
    const w = await wrongPin(c, a.driverId);
    await audit(c, a.actor, 'driver.pin_wrong', 'user', a.driverId, { left: w.left });
    // Returned, not thrown: the counted try must be committed, then the caller throws `error`.
    return { error: new DomainError(w.lockedUntil ? 'PIN_LOCKED' : 'PIN_WRONG', 'Wrong PIN', w.lockedUntil ? { until: w.lockedUntil } : { attempts_left: w.left }) };
  }
  await c.query(`UPDATE driver_profiles SET pin_failed = 0 WHERE user_id = $1`, [a.driverId]);
  if ((await manualUsedToday(c, a.scannerId)) >= cfg.dailyCap) throw new DomainError('MANUAL_ID_LIMIT', 'Daily manual identifications reached', { cap: cfg.dailyCap });
  const token = MANUAL_PREFIX + randomToken(32);
  const m = await newIdentification(c, { token, driverId: a.driverId, scannerId: a.scannerId, deviceId: a.deviceId, method: 'pin' });
  await audit(c, a.actor, 'driver.manual_identify', 'manual_identification', m.id, { driver_id: a.driverId, method: 'pin' });
  const cashier = await one(c, `SELECT name FROM users WHERE id = $1`, [a.scannerId]);
  await notifyUser(c, a.driverId, 'manual_id.used', 'تم استخدام رقمك السري',
    `عند الكاشير ${cashier?.name ?? ''}. إذا لم تكن أنت فأبلغ الإدارة فوراً.`, { manual_identification_id: m.id });
  return { error: null, token, id: m.id as string, status: 'active' as const, expires_at: m.expires_at };
}

/**
 * Forgotten PIN, no PIN yet, locked, or the cashier is over the daily count: a request to the administration. The cashier
 * makes the token (only its hash is stored), so a request sent twice after a lost answer is the same request.
 */
export async function requestIdentify(c: Db, a: {
  clientKey: string; token: string; driverId: string; reason: string; scannerId: string; deviceId: string | null; actor: AuditActor;
}) {
  await assertEnabled(c, a.scannerId);
  if (!TOKEN_RE.test(a.token)) throw new DomainError('VALIDATION_FAILED', 'Invalid token', { field: 'token' });
  const ex = await one(c, `SELECT id, status, expires_at, scanner_id, token_hash FROM manual_identifications WHERE client_key = $1`, [a.clientKey]);
  if (ex) {
    if (ex.scanner_id !== a.scannerId || ex.token_hash !== sha256(a.token)) throw new DomainError('VALIDATION_FAILED', 'client_key reused', { field: 'client_key' });
    return { id: ex.id as string, status: ex.status as string, expires_at: ex.expires_at, replayed: true };
  }
  const reason = await assertReason(c, 'identify', a.reason);
  const d = await activeDriver(c, a.driverId);
  const m = await newIdentification(c, { token: a.token, clientKey: a.clientKey, driverId: a.driverId, scannerId: a.scannerId, deviceId: a.deviceId, method: 'approval', reason });
  await audit(c, a.actor, 'driver.manual_identify_request', 'manual_identification', m.id, { driver_id: a.driverId, reason });
  const cashier = await one(c, `SELECT name FROM users WHERE id = $1`, [a.scannerId]);
  for (const ad of await many(c, `SELECT id FROM users WHERE role IN ('owner','admin') AND status = 'active'`)) {
    await notifyUser(c, ad.id, 'manual_id.pending', 'سائق بدون هاتف بانتظار موافقتك',
      `${cashier?.name ?? ''} يطلب خدمة ${d.name} بدون رمز. السبب: ${reason}`, { manual_identification_id: m.id });
  }
  return { id: m.id as string, status: 'pending', expires_at: null, replayed: false };
}

/** The cashier's own identification (to follow a request). */
export async function identificationStatus(c: Db, id: string, scannerId: string) {
  const m = await one(c, `SELECT m.id, ${IDENTIFY_STATUS} AS status, m.method, m.expires_at, m.reject_reason FROM manual_identifications m WHERE m.id = $1 AND m.scanner_id = $2`, [id, scannerId]);
  if (!m) throw new DomainError('NOT_FOUND');
  return m;
}

/** Pending past REQUEST_TTL_MIN reads as 'expired'. */
export const IDENTIFY_STATUS = `CASE WHEN m.status = 'pending' AND m.created_at <= now() - make_interval(mins => ${REQUEST_TTL_MIN}) THEN 'expired'
  WHEN m.status = 'active' AND m.expires_at <= now() THEN 'ended' ELSE m.status END`;
export const IDENTIFY_SELECT = `SELECT m.id, m.method, ${IDENTIFY_STATUS} AS status, m.reason, m.reject_reason, m.created_at, m.decided_at, m.expires_at,
    d.id AS driver_id, d.name AS driver_name, d.phone AS driver_phone, p.member_type, p.plate, s.name AS cashier_name, s.station, dec.name AS decided_by_name, m.branch_id, (SELECT name_ar FROM branches WHERE id = m.branch_id) AS branch_name
  FROM manual_identifications m JOIN users d ON d.id = m.driver_id JOIN driver_profiles p ON p.user_id = d.id
  JOIN users s ON s.id = m.scanner_id LEFT JOIN users dec ON dec.id = m.decided_by`;

/** Owner/admin decides a request. Approval opens the identification for MANUAL_ID_SEC from now. */
export async function decideIdentify(c: Db, a: { id: string; approve: boolean; reason?: string; actor: AuditActor }) {
  const m = await one(c, `SELECT * FROM manual_identifications WHERE id = $1 FOR UPDATE`, [a.id]);
  if (!m) throw new DomainError('NOT_FOUND');
  if (m.status !== 'pending') throw new DomainError('INVALID_STATE', `Request is ${m.status}`);
  if (Date.now() - new Date(m.created_at).getTime() > REQUEST_TTL_MIN * 60_000) throw new DomainError('INVALID_STATE', 'Request expired', { reason: 'expired' });
  if (!a.approve && !a.reason?.trim()) throw new DomainError('VALIDATION_FAILED', 'Reason required', { field: 'reason' });
  await c.query(
    `UPDATE manual_identifications SET status = $2, decided_by = $3, decided_at = now(), reject_reason = $4,
       expires_at = CASE WHEN $2 = 'active' THEN now() + make_interval(secs => $5) END WHERE id = $1`,
    [a.id, a.approve ? 'active' : 'rejected', a.actor.userId, a.approve ? null : a.reason!.trim(), MANUAL_ID_SEC]);
  await audit(c, a.actor, a.approve ? 'driver.manual_identify_approve' : 'driver.manual_identify_reject', 'manual_identification', a.id,
    { driver_id: m.driver_id, reason: a.reason });
  const driver = await one(c, `SELECT name FROM users WHERE id = $1`, [m.driver_id]);
  await notifyUser(c, m.scanner_id, `manual_id.${a.approve ? 'approved' : 'rejected'}`,
    a.approve ? 'وافقت الإدارة: كمّل خدمة السائق' : 'رفضت الإدارة خدمة السائق بدون رمز',
    a.approve ? `${driver?.name ?? ''}: متاح لمدة ${MANUAL_ID_SEC / 60} دقيقة.` : `${driver?.name ?? ''}. السبب: ${a.reason}`,
    { manual_identification_id: a.id });
  if (a.approve) {
    await notifyUser(c, m.driver_id, 'manual_id.used', 'تمت خدمتك بدون رمز', 'وافقت الإدارة على خدمتك عند الكاشير بدون هاتف. إذا لم تكن أنت فأبلغ الإدارة فوراً.',
      { manual_identification_id: a.id });
  }
  return one(c, `${IDENTIFY_SELECT} WHERE m.id = $1`, [a.id]);
}

/** A token presented in place of a scanned code. Only the cashier it was made for, only while it is open. */
export async function resolveManual(c: Db, token: string, scannerId: string): Promise<{ id: string; driverId: string }> {
  const m = await one(c, `SELECT id, driver_id, scanner_id, status, expires_at, created_at FROM manual_identifications WHERE token_hash = $1 FOR SHARE`, [sha256(token)]);
  if (!m || m.scanner_id !== scannerId || m.status === 'rejected') throw new DomainError('MANUAL_ID_EXPIRED', 'No open manual identification');
  if (m.status === 'pending') {
    if (Date.now() - new Date(m.created_at).getTime() > REQUEST_TTL_MIN * 60_000) throw new DomainError('MANUAL_ID_EXPIRED', 'Request expired');
    throw new DomainError('MANUAL_ID_PENDING', 'Waiting for the administration');
  }
  if (new Date(m.expires_at) <= new Date()) throw new DomainError('MANUAL_ID_EXPIRED', 'Manual identification expired');
  await activeDriver(c, m.driver_id);
  return { id: m.id, driverId: m.driver_id };
}
