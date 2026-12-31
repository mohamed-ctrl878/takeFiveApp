import { DomainError, enabledWithdrawalMethods, MEMBER_TYPE_AR, QR_FINISH_SEC, type MemberType, type NonDriverType } from '@tf/domain';
import { isCardCode, parseQr, verifyQr, type DriverDirectoryEntry, type QrPayload } from '@tf/qr-protocol';
import { many, one, type Db } from '../db.js';
import { encryptField, lookupHash } from '../lib/crypto.js';
import { resolveCard } from './cards.js';
import { isManualToken, resolveManual } from './manual-id.js';
import { objectExists } from '../lib/storage.js';
import { balances, ensureDriverWallets } from '../ledger/ledger.js';
import { audit, type AuditActor } from './audit.js';
import { emitRealtime, notifyUser, type RealtimeEvent } from './notify.js';
import { logger } from '../lib/logger.js';
import { rewardOptions } from './reward-table.js';
import { getRest } from './settings.js';

export interface DriverInput {
  memberType: 'driver';
  name: string;
  licenseNo: string;
  nationalId?: string;
  plate: string;
  licenseImageKey?: string;
}
/** Companions and place workers need only a name and an ID-card photo (the phone is verified by OTP). */
export interface CompanionInput { memberType: NonDriverType; name: string; idImageKey: string }
export type RegisterInput = DriverInput | CompanionInput;

export async function memberTypeOf(c: Db, userId: string): Promise<MemberType> {
  return (await one(c, `SELECT member_type FROM driver_profiles WHERE user_id = $1`, [userId]))?.member_type ?? 'driver';
}

const normPlate = (p: string) => p.normalize('NFKC').replace(/\s+/g, ' ').trim().toUpperCase();

/** FR-1/FR-2 (+ resubmission after rejection). T4: unique license/national id/plate. */
export async function registerDriver(c: Db, userId: string, input: RegisterInput, actor: AuditActor, opts: { byStaff?: boolean } = {}) {
  const u = await one(c, `SELECT id, role, status FROM users WHERE id = $1 FOR UPDATE`, [userId]);
  if (!u || u.role !== 'driver') throw new DomainError('FORBIDDEN');
  const existing = await one(c, `SELECT verification_status, member_type FROM driver_profiles WHERE user_id = $1 FOR UPDATE`, [userId]);
  if (existing && existing.verification_status !== 'rejected' && existing.verification_status !== 'pending') {
    throw new DomainError('INVALID_STATE', `Profile is ${existing.verification_status}`);
  }
  let vals: unknown[];
  if (input.memberType === 'driver') {
    // Only a license photo uploaded through its own link (never another file or someone else's ID card).
    if (input.licenseImageKey != null
      && (!/^license\/[0-9-]+\/[A-Za-z0-9_-]+\.(jpg|png|webp)$/.test(input.licenseImageKey) || !(await objectExists(input.licenseImageKey)))) {
      throw new DomainError('VALIDATION_FAILED', 'License photo not found', { field: 'license_image_key' });
    }
    vals = [
      userId, encryptField(input.licenseNo), lookupHash(input.licenseNo),
      input.nationalId ? encryptField(input.nationalId) : null, input.nationalId ? lookupHash(input.nationalId) : null,
      input.licenseImageKey ?? null, normPlate(input.plate), null, 'driver', null, // the cashier picks the vehicle on each visit
    ];
  } else {
    if (!/^id-card\/[0-9-]+\/[A-Za-z0-9_-]+\.(jpg|png|webp)$/.test(input.idImageKey) || !(await objectExists(input.idImageKey))) {
      throw new DomainError('VALIDATION_FAILED', 'ID card photo is required', { field: 'id_image_key' });
    }
    // Companions can never hold cash: an account that somehow has some keeps its driver type.
    const egp = await one(c, `SELECT sum(balance) AS balance FROM wallets WHERE user_id = $1 AND code = 'EGP'`, [userId]);
    if (Number(egp?.balance ?? 0) > 0) throw new DomainError('INVALID_STATE', 'Account holds a cash balance');
    // A place worker holds no points either.
    if (input.memberType === 'worker') {
      const pts = await one(c, `SELECT sum(balance) AS balance FROM wallets WHERE user_id = $1 AND code = 'POINTS'`, [userId]);
      if (Number(pts?.balance ?? 0) > 0) throw new DomainError('INVALID_STATE', 'Account holds points');
    }
    const reward = await one(c, `SELECT id FROM vehicle_classes WHERE member_type = $1`, [input.memberType]);
    if (!reward) throw new DomainError('VALIDATION_FAILED', 'Unknown member type');
    vals = [userId, null, null, null, null, null, null, reward.id, input.memberType, input.idImageKey];
  }
  try {
    await c.query('SAVEPOINT reg');
    if (existing) {
      await c.query(
        `UPDATE driver_profiles SET license_no_enc=$2, license_no_hash=$3, national_id_enc=$4, national_id_hash=$5,
           license_image_key=CASE WHEN $9 = 'driver' THEN COALESCE($6, license_image_key) END, plate=$7, vehicle_class_id=$8,
           member_type=$9, id_image_key=$10,
           verification_status='pending', reject_reason=NULL, verified_by=NULL, verified_at=NULL
         WHERE user_id=$1`, vals);
    } else {
      await c.query(
        `INSERT INTO driver_profiles (user_id, license_no_enc, license_no_hash, national_id_enc, national_id_hash,
           license_image_key, plate, vehicle_class_id, member_type, id_image_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, vals);
    }
    await c.query('RELEASE SAVEPOINT reg');
  } catch (e) {
    await c.query('ROLLBACK TO SAVEPOINT reg');
    if ((e as { code?: string }).code === '23505') {
      const k = String((e as { constraint?: string }).constraint ?? '');
      const field = k.includes('plate') ? 'plate' : k.includes('national') ? 'national_id' : 'license_no';
      throw new DomainError('DUPLICATE', 'Already registered', { field });
    }
    throw e;
  }
  await c.query(`UPDATE users SET name = $2, status = 'pending' WHERE id = $1`, [userId, input.name.trim()]);
  await ensureDriverWallets(c, userId);
  await audit(c, actor, opts.byStaff ? 'driver.register_by_staff' : existing ? 'driver.resubmit' : 'driver.register', 'driver', userId,
    { member_type: input.memberType, ...(input.memberType === 'driver' ? { plate: normPlate(input.plate) } : {}) });
  if (opts.byStaff) return;
  const admins = await many(c, `SELECT id FROM users WHERE role IN ('owner','admin') AND status = 'active'`);
  for (const a of admins) await notifyUser(c, a.id, 'driver.pending', `${MEMBER_TYPE_AR[input.memberType]} جديد بانتظار المراجعة`, input.name, { driver_id: userId });
}

async function statusEvent(c: Db, userId: string, status: string, by: string | undefined, reason?: string) {
  await c.query(`INSERT INTO user_status_events (user_id, status, by_user_id, reason) VALUES ($1,$2,$3,$4)`,
    [userId, status, by ?? null, reason ?? null]);
}

export type VerificationAction = 'approve' | 'reject' | 'suspend' | 'reinstate';

/** FR-3 and doc 04 §3 state machine. */
export async function changeDriverStatus(c: Db, driverId: string, action: VerificationAction, actor: AuditActor, reason?: string) {
  const p = await one(c, `SELECT verification_status FROM driver_profiles WHERE user_id = $1 FOR UPDATE`, [driverId]);
  if (!p) throw new DomainError('NOT_FOUND', 'Driver not found');
  const from = p.verification_status as string;
  const allowed: Record<VerificationAction, string[]> = {
    approve: ['pending'], reject: ['pending'], suspend: ['approved'], reinstate: ['suspended'],
  };
  if (!allowed[action].includes(from)) throw new DomainError('INVALID_STATE', `Cannot ${action} a ${from} driver`);
  if ((action === 'reject' || action === 'suspend') && !reason) throw new DomainError('VALIDATION_FAILED', 'Reason required');

  const to = { approve: 'approved', reject: 'rejected', suspend: 'suspended', reinstate: 'approved' }[action];
  const userStatus = { approve: 'active', reject: 'pending', suspend: 'suspended', reinstate: 'active' }[action];
  await c.query(
    `UPDATE driver_profiles SET verification_status = $2, reject_reason = $3,
       verified_by = CASE WHEN $2 = 'approved' THEN $4::uuid ELSE verified_by END,
       verified_at = CASE WHEN $2 = 'approved' THEN now() ELSE verified_at END
     WHERE user_id = $1`, [driverId, to, action === 'reject' ? reason : null, actor.userId]);
  await c.query(`UPDATE users SET status = $2 WHERE id = $1`, [driverId, userStatus]);
  await statusEvent(c, driverId, to, actor.userId, reason);
  if (action === 'approve') {
    // First device keys registered during onboarding become active with the approval.
    await c.query(
      `UPDATE driver_devices SET status = 'active', approved_at = now(), approved_by = $2
       WHERE user_id = $1 AND status = 'pending'`, [driverId, actor.userId]);
    await ensureDriverWallets(c, driverId);
  }
  await audit(c, actor, `driver.${action}`, 'driver', driverId, { from, to, reason });
  const msg: Record<VerificationAction, [string, string]> = {
    approve: ['تم تفعيل حسابك', 'يمكنك الآن استخدام رمز QR في الاستراحة'],
    reject: ['تم رفض طلب التسجيل', reason ?? ''],
    suspend: ['تم إيقاف حسابك مؤقتاً', reason ?? ''],
    reinstate: ['تمت إعادة تفعيل حسابك', ''],
  };
  await notifyUser(c, driverId, `driver.${action}`, msg[action][0], msg[action][1]);
}

/**
 * Registers a device public key. During onboarding (driver not yet approved) the key waits for approval
 * together with the profile. A new phone after approval needs admin confirmation (doc 05 §4.4).
 */
export async function registerDevice(c: Db, driverId: string, kid: string, publicJwk: JsonWebKey, actor: AuditActor) {
  if (publicJwk.kty !== 'EC' || publicJwk.crv !== 'P-256' || !publicJwk.x || !publicJwk.y || (publicJwk as any).d) {
    throw new DomainError('VALIDATION_FAILED', 'Expected a public EC P-256 JWK');
  }
  const p = await one(c, `SELECT verification_status FROM driver_profiles WHERE user_id = $1`, [driverId]);
  const pending = await one(c, `SELECT count(*)::int AS n FROM driver_devices WHERE user_id = $1 AND status = 'pending'`, [driverId]);
  if (pending.n >= 3) throw new DomainError('LIMIT_EXCEEDED', 'Too many pending devices');
  // A driver registered and approved by staff has no phone yet: the first one (after OTP login) is active at once.
  const first = p?.verification_status === 'approved' && !(await hasAnyDevice(c, driverId));
  const row = await one(c,
    `INSERT INTO driver_devices (user_id, kid, public_jwk, status, approved_at) VALUES ($1,$2,$3,$4,$5) RETURNING id, kid, status`,
    [driverId, kid, JSON.stringify({ kty: 'EC', crv: 'P-256', x: publicJwk.x, y: publicJwk.y }), first ? 'active' : 'pending', first ? new Date() : null]);
  await audit(c, actor, first ? 'driver_device.first_activate' : 'driver_device.register', 'driver_device', row.id, { kid });
  if (p?.verification_status === 'approved' && !first) {
    const admins = await many(c, `SELECT id FROM users WHERE role IN ('owner','admin') AND status = 'active'`);
    for (const a of admins) await notifyUser(c, a.id, 'device.pending', 'هاتف جديد بانتظار الموافقة', kid, { driver_id: driverId });
  }
  return row;
}

export async function hasAnyDevice(c: Db, driverId: string): Promise<boolean> {
  return ((await c.query(`SELECT 1 FROM driver_devices WHERE user_id = $1 LIMIT 1`, [driverId])).rowCount ?? 0) > 0;
}

/** Admin approves a pending driver phone: activates it and revokes the previous ones. */
export async function approveDevice(c: Db, deviceId: string, actor: AuditActor) {
  const d = await one(c, `SELECT id, user_id, status FROM driver_devices WHERE id = $1 FOR UPDATE`, [deviceId]);
  if (!d) throw new DomainError('NOT_FOUND', 'Device not found');
  if (d.status !== 'pending') throw new DomainError('INVALID_STATE', `Device is ${d.status}`);
  await c.query(`UPDATE driver_devices SET status='revoked', revoked_at=now() WHERE user_id=$1 AND status='active'`, [d.user_id]);
  await c.query(`UPDATE driver_devices SET status='active', approved_at=now(), approved_by=$2 WHERE id=$1`, [deviceId, actor.userId]);
  await audit(c, actor, 'driver_device.approve', 'driver_device', deviceId, { driver_id: d.user_id });
  await notifyUser(c, d.user_id, 'device.approved', 'تمت الموافقة على جهازك الجديد', '');
}

export async function revokeDevice(c: Db, deviceId: string, actor: AuditActor) {
  const r = await one(c,
    `UPDATE driver_devices SET status='revoked', revoked_at=now() WHERE id=$1 AND status <> 'revoked' RETURNING user_id`, [deviceId]);
  if (!r) throw new DomainError('NOT_FOUND', 'Device not found or already revoked');
  await audit(c, actor, 'driver_device.revoke', 'driver_device', deviceId, { driver_id: r.user_id });
}

/** Directory entry with *current* status (online checks). */
export async function directoryEntry(c: Db, driverId: string): Promise<DriverDirectoryEntry | undefined> {
  if (!/^[0-9a-f-]{36}$/i.test(driverId)) return undefined;
  const p = await one(c,
    `SELECT u.id, u.status AS user_status, p.verification_status FROM users u
     JOIN driver_profiles p ON p.user_id = u.id WHERE u.id = $1 AND u.role = 'driver'`, [driverId]);
  if (!p) return undefined;
  const keys = await many(c, `SELECT kid, public_jwk, status FROM driver_devices WHERE user_id = $1 AND status <> 'pending'`, [driverId]);
  const status = p.verification_status === 'approved' && p.user_status === 'active' ? 'approved' : p.verification_status;
  return { memberId: p.id, status, keys: keys.map((k) => ({ kid: k.kid, publicJwk: k.public_jwk, revoked: k.status === 'revoked' })) };
}

/** Directory entry *as of* a past instant (offline sync re-validation, doc 06 §7). */
export async function directoryEntryAsOf(c: Db, driverId: string, at: Date): Promise<DriverDirectoryEntry | undefined> {
  if (!/^[0-9a-f-]{36}$/i.test(driverId)) return undefined;
  const ev = await one(c,
    `SELECT status FROM user_status_events WHERE user_id = $1 AND at <= $2 ORDER BY at DESC, id DESC LIMIT 1`, [driverId, at]);
  if (!ev) return { memberId: driverId, status: 'pending', keys: [] };
  const keys = await many(c,
    `SELECT kid, public_jwk, approved_at, revoked_at FROM driver_devices
     WHERE user_id = $1 AND approved_at IS NOT NULL AND approved_at <= $2`, [driverId, at]);
  return {
    memberId: driverId,
    status: ev.status,
    keys: keys.map((k) => ({ kid: k.kid, publicJwk: k.public_jwk, revoked: k.revoked_at !== null && new Date(k.revoked_at) <= at })),
  };
}

const verifyNow = async (c: Db, qr: string, extraSec = 0): Promise<QrPayload> => {
  const { settings } = await getRest(c);
  const nowSec = Date.now() / 1000;
  try {
    return await verifyQr(qr, { nowSec, windowSec: settings.qrWindowSec + extraSec, lookupDriver: (id) => directoryEntry(c, id) });
  } catch (e) {
    if (e instanceof DomainError && e.code === 'QR_EXPIRED') await refusedForTime(c, qr, nowSec);
    throw e;
  }
};

/**
 * A real code refused only for its time: usually the phone's clock, or a code shown for too long. The phone is told at once
 * (it corrects its clock and shows a new code, so the cashier can scan again), and the difference is logged for support.
 */
async function refusedForTime(c: Db, qr: string, nowSec: number): Promise<void> {
  try {
    const { payload } = parseQr(qr);
    // only for a code the driver's own phone signed: nobody can make another phone change its code
    await verifyQr(qr, { nowSec: payload.ts, windowSec: 60, lookupDriver: (id) => directoryEntry(c, id) });
    const behindSec = Math.round(nowSec - payload.ts);
    logger.warn({ driver_id: payload.mid, kid: payload.kid, age_sec: behindSec }, behindSec < 0 ? 'qr refused: phone clock ahead' : 'qr refused: code too old');
    emitRealtime({ userId: payload.mid, event: 'qr.refused', data: { n: payload.n, reason: 'time', server_time: new Date(nowSec * 1000).toISOString(), age_sec: behindSec } });
  } catch { /* not a real code: nothing to tell */ }
}

/** Marks the QR as scanned. Returns false when it already was. */
export async function markScanned(c: Db, p: QrPayload, scannerId: string): Promise<boolean> {
  const r = await c.query(`INSERT INTO qr_scans (driver_id, nonce, scanner_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [p.mid, p.n, scannerId]);
  return r.rowCount === 1;
}

/** Tells the driver's phone to show a new code. Emit after commit. */
export const qrUsed = (p: QrPayload): RealtimeEvent => ({ userId: p.mid, event: 'qr.used', data: { n: p.n } });

/** Who was scanned, by phone QR or by printed card. `realtime` goes out after commit. */
export interface Scanned { mid: string; kid: string; cardSerial?: number; /** Driver without phone or card, identified by PIN or approval. */ manualId?: string; realtime: RealtimeEvent[] }
const fromQr = (p: QrPayload): Scanned => ({ mid: p.mid, kid: p.kid, realtime: [qrUsed(p)] });

/** Printed cards are permanent, so there is nothing to consume: repeats are stopped by client_event_id and the reward cooldown. */
async function fromCard(c: Db, code: string): Promise<Scanned> {
  const k = await resolveCard(c, code);
  return { mid: k.userId, kid: `card:${k.serial}`, cardSerial: k.serial, realtime: [] };
}

/** A manual identification token stands for a scan by the cashier it was made for (migration 015). */
async function fromManual(c: Db, token: string, scannerId: string): Promise<Scanned> {
  const m = await resolveManual(c, token, scannerId);
  return { mid: m.driverId, kid: `manual:${m.id}`, manualId: m.id, realtime: [] };
}

/** A cashier scans a driver: this is what ends the QR's life. */
export async function scanDriverQr(c: Db, qr: string, scannerId: string): Promise<Scanned> {
  if (isManualToken(qr)) return fromManual(c, qr, scannerId);
  if (isCardCode(qr)) return fromCard(c, qr);
  const p = await verifyNow(c, qr);
  if (!(await markScanned(c, p, scannerId))) throw new DomainError('QR_REPLAYED', 'This QR was already scanned');
  return fromQr(p);
}

/**
 * Uses a QR for one operation. Either this cashier scanned it before (and gets a little longer to finish), or this is its first
 * scan. A code that another cashier scanned is refused.
 */
export async function useDriverQr(c: Db, qr: string, a: { scannerId: string; purpose: 'REWARD' | 'PURCHASE' | 'WITHDRAW'; clientEventId: string }): Promise<Scanned> {
  if (isManualToken(qr)) {
    // Without the phone or the card, only giving is allowed: nothing that takes balance out.
    if (a.purpose !== 'REWARD') throw new DomainError('MANUAL_ID_NOT_ALLOWED', 'Needs the QR or the card');
    return fromManual(c, qr, a.scannerId);
  }
  if (isCardCode(qr)) return fromCard(c, qr);
  const { payload } = parseQr(qr);
  const mine = await one(c, `SELECT 1 FROM qr_scans WHERE driver_id::text = $1 AND nonce = $2 AND scanner_id = $3`, [payload.mid, payload.n, a.scannerId]);
  const p = await verifyNow(c, qr, mine ? QR_FINISH_SEC : 0);
  if (!mine && !(await markScanned(c, p, a.scannerId))) throw new DomainError('QR_REPLAYED', 'This QR was already scanned');
  await consumeNonce(c, p, a.purpose, a.clientEventId);
  return fromQr(p);
}

/**
 * Kitchen food counter: the cashier who scanned may hand out several times with the same code for QR_FINISH_SEC
 * (a meal, then an extra, then a request). Nothing is double-spent: the food lots are locked and every hand-out
 * is idempotent on its own client_event_id. Any other cashier gets QR_REPLAYED.
 */
export async function useKitchenQr(c: Db, qr: string, scannerId: string): Promise<Scanned> {
  if (isManualToken(qr)) return fromManual(c, qr, scannerId);
  if (isCardCode(qr)) return fromCard(c, qr);
  const { payload } = parseQr(qr);
  const mine = await one(c, `SELECT 1 FROM qr_scans WHERE driver_id::text = $1 AND nonce = $2 AND scanner_id = $3`, [payload.mid, payload.n, scannerId]);
  const p = await verifyNow(c, qr, mine ? QR_FINISH_SEC : 0);
  if (!mine && !(await markScanned(c, p, scannerId))) throw new DomainError('QR_REPLAYED', 'This QR was already scanned');
  return fromQr(p);
}

/** Records (driver, nonce, purpose); throws QR_REPLAYED if already used. */
export async function consumeNonce(c: Db, p: QrPayload, purpose: 'REWARD' | 'PURCHASE' | 'WITHDRAW', clientEventId: string) {
  const r = await c.query(
    `INSERT INTO qr_nonce_uses (driver_id, nonce, purpose, client_event_id) VALUES ($1,$2,$3,$4)
     ON CONFLICT DO NOTHING`, [p.mid, p.n, purpose, clientEventId]);
  if (r.rowCount === 0) {
    const ex = await one(c, `SELECT client_event_id FROM qr_nonce_uses WHERE driver_id=$1 AND nonce=$2 AND purpose=$3`, [p.mid, p.n, purpose]);
    if (ex?.client_event_id !== clientEventId) throw new DomainError('QR_REPLAYED', 'This QR was already used');
  }
}

/** Driver card shown to the scanner after a scan (FR-5). */
/** What the cashier sees after a scan. `at`: the cashier's branch (the balance and the wait are that branch's). */
export async function driverCard(c: Db, driverId: string, at: string | null) {
  const { settings } = await getRest(c, at);
  const d = await one(c,
    `SELECT u.id, u.name, u.phone, p.member_type, p.plate,
       COALESCE((SELECT o.reward_points FROM branch_vehicle_rewards o WHERE o.branch_id = $2::uuid AND o.vehicle_class_id = vc.id), vc.reward_points) AS reward_points
     FROM users u JOIN driver_profiles p ON p.user_id = u.id
     LEFT JOIN vehicle_classes vc ON vc.id = p.vehicle_class_id AND p.member_type <> 'driver'
     WHERE u.id = $1`, [driverId, at]);
  if (!d) throw new DomainError('NOT_FOUND', 'Driver not found');
  const last = await one(c,
    `SELECT occurred_at FROM visits WHERE driver_id = $1 AND (txn_id IS NOT NULL OR food_units > 0) AND ($2::uuid IS NULL OR branch_id = $2)
     ORDER BY occurred_at DESC LIMIT 1`, [driverId, at]);
  const bal = await balances(c, driverId, at);
  const nextEligible = last ? new Date(new Date(last.occurred_at).getTime() + settings.cooldownMinutes * 60_000) : null;
  return {
    driver_id: d.id,
    name: d.name,
    phone: d.phone as string,
    member_type: d.member_type as MemberType,
    plate: d.plate,
    min_withdrawal_minor: settings.minWithdrawalMinor,
    withdrawal_methods: enabledWithdrawalMethods(settings),
    /** Companions: their fixed points. Drivers: the vehicles, nationalities and prices the cashier picks from. */
    companion_points: (d.reward_points ?? null) as number | null,
    options: d.member_type === 'driver' ? await rewardOptions(c, at) : null,
    /** How this branch rewards drivers at the gate: the tables, or the cashier types it («يدوي»). */
    gate: { mode: settings.gateMode, manual_max: { points: settings.manualRewardMax.points, cash_minor: settings.manualRewardMax.cashMinor } },
    cooldown: { active: nextEligible !== null && nextEligible > new Date(), next_eligible_at: nextEligible && nextEligible > new Date() ? nextEligible.toISOString() : null },
    balance: bal,
  };
}
