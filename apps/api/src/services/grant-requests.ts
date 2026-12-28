import { DomainError, isCompanion } from '@tf/domain';
import { many, one, type Db } from '../db.js';
import { balances, post } from '../ledger/ledger.js';
import { audit, type AuditActor } from './audit.js';
import { notifyUser, type RealtimeEvent } from './notify.js';
import { assertReason } from './reasons.js';
import { getRest, restFor } from './settings.js';
import { branchOf } from './branches.js';

type Asset = 'POINTS' | 'EGP';
type Direction = 'add' | 'deduct';
const amountText = (asset: Asset, n: number) => (asset === 'POINTS' ? `${n} نقطة` : `${(n / 100).toFixed(2)} ج.م`);

const SELECT = `SELECT g.id, g.driver_id, d.name AS driver_name, p.member_type, g.asset, g.amount, g.reason, g.status, g.reject_reason, g.created_at, g.decided_at,
    g.source, g.visit_id, g.auto_approved, g.direction, g.branch_id, (SELECT name_ar FROM branches WHERE id = g.branch_id) AS branch_name,
    s.name AS requested_by_name, sd.name AS device_name, a.name AS decided_by_name
  FROM grant_requests g JOIN users d ON d.id = g.driver_id JOIN users s ON s.id = g.requested_by
  LEFT JOIN driver_profiles p ON p.user_id = g.driver_id LEFT JOIN scanner_devices sd ON sd.id = g.device_id LEFT JOIN users a ON a.id = g.decided_by`;

export const listGrantRequests = (c: Db, q: { status?: string; requestedBy?: string; branchId?: string | null; limit: number }) => many(c,
  `${SELECT} WHERE ($1::text IS NULL OR g.status = $1) AND ($2::uuid IS NULL OR g.requested_by = $2) AND ($4::uuid IS NULL OR g.branch_id = $4)
   ORDER BY g.created_at DESC LIMIT $3`, [q.status ?? null, q.requestedBy ?? null, q.limit, q.branchId ?? null]);

async function assertReceivable(c: Db, driverId: string, asset: Asset, direction: Direction = 'add') {
  const d = await one(c, `SELECT member_type, verification_status FROM driver_profiles WHERE user_id = $1 FOR SHARE`, [driverId]);
  if (!d) throw new DomainError('NOT_FOUND', 'Driver not found');
  if (direction === 'deduct') {
    // Taking off is a correction: it works on any account that holds the asset; the ledger refuses more than the balance.
    if (asset === 'EGP' && isCompanion(d.member_type)) throw new DomainError('VALIDATION_FAILED', 'Companions have no cash balance', { field: 'asset' });
    return;
  }
  if (d.member_type === 'worker') throw new DomainError('WORKER_NO_REWARD', 'Place workers hold no points or cash');
  if (asset === 'EGP' && isCompanion(d.member_type)) throw new DomainError('VALIDATION_FAILED', 'Companions have no cash balance', { field: 'asset' });
  if (d.verification_status !== 'approved') throw new DomainError('DRIVER_NOT_ACTIVE', 'Account is not approved');
}

/**
 * What a gate cashier gave today without the administration: the extra on visits and the manual additions approved
 * at once. Both count against settings.gateDailyExtraCap (day in the rest's timezone).
 */
export async function gateExtraUsedToday(c: Db, scannerId: string): Promise<{ points: number; cashMinor: number }> {
  const { timezone } = await getRest(c);
  const r = await one(c,
    `SELECT COALESCE((SELECT sum(extra_points) FROM visits WHERE scanner_id = $1 AND (occurred_at AT TIME ZONE $2)::date = (now() AT TIME ZONE $2)::date), 0)
          + COALESCE((SELECT sum(amount) FROM grant_requests WHERE requested_by = $1 AND auto_approved AND asset = 'POINTS' AND direction = 'add'
                        AND (created_at AT TIME ZONE $2)::date = (now() AT TIME ZONE $2)::date), 0) AS points,
            COALESCE((SELECT sum(extra_cash_minor) FROM visits WHERE scanner_id = $1 AND (occurred_at AT TIME ZONE $2)::date = (now() AT TIME ZONE $2)::date), 0)
          + COALESCE((SELECT sum(amount) FROM grant_requests WHERE requested_by = $1 AND auto_approved AND asset = 'EGP' AND direction = 'add'
                        AND (created_at AT TIME ZONE $2)::date = (now() AT TIME ZONE $2)::date), 0) AS cash`, [scannerId, timezone]);
  return { points: Number(r.points), cashMinor: Number(r.cash) };
}

/** What is left of the gate cashier's daily extra without approval. */
export async function gateExtraLeft(c: Db, scannerId: string): Promise<{ points: number; cash_minor: number }> {
  const { settings } = await restFor(c, scannerId);
  const used = await gateExtraUsedToday(c, scannerId);
  return {
    points: Math.max(0, settings.gateDailyExtraCap.points - used.points),
    cash_minor: Math.max(0, settings.gateDailyExtraCap.cashMinor - used.cashMinor),
  };
}

/** What is left of the gate cashier's daily deductions without approval (settings.gateDeductNoApproval). */
export async function gateDeductLeft(c: Db, scannerId: string): Promise<{ points: number; cash_minor: number }> {
  const { settings, timezone } = await restFor(c, scannerId);
  const r = await one(c,
    `SELECT COALESCE(sum(amount) FILTER (WHERE asset = 'POINTS'), 0) AS points, COALESCE(sum(amount) FILTER (WHERE asset = 'EGP'), 0) AS cash
     FROM grant_requests WHERE requested_by = $1 AND auto_approved AND direction = 'deduct'
       AND (created_at AT TIME ZONE $2)::date = (now() AT TIME ZONE $2)::date`, [scannerId, timezone]);
  return {
    points: Math.max(0, settings.gateDeductNoApproval.points - Number(r.points)),
    cash_minor: Math.max(0, settings.gateDeductNoApproval.cashMinor - Number(r.cash)),
  };
}

/**
 * A cashier asks for an addition. Nothing moves unless it is a manual addition within the administration's limit
 * (settings.grantNoApproval, and what is left of the cashier's daily extra): then it is approved at once.
 * `visitId` marks the part of a gate extra above the visit's limit: that one always waits for the administration.
 */
export async function requestGrant(c: Db, a: {
  clientKey: string; driverId: string; scannerId: string; deviceId: string | null; asset: Asset; amount: number; reason: string; actor: AuditActor;
  visitId?: string;
  /** `deduct`: take the amount off the balance (a correction); within the cashier's daily limit it is done at once. */
  direction?: Direction;
}): Promise<{ request: any; replayed: boolean; realtime: RealtimeEvent[] }> {
  const direction: Direction = a.direction ?? 'add';
  if (direction === 'deduct' && a.visitId) throw new DomainError('VALIDATION_FAILED', 'A deduction is not part of a visit', { field: 'direction' });
  await assertReceivable(c, a.driverId, a.asset, direction);
  const reason = await assertReason(c, direction === 'deduct' ? 'deduct' : a.visitId ? 'reward_extra' : 'grant', a.reason);
  const source = a.visitId ? 'reward_extra' : 'manual';
  const r = await one(c,
    `INSERT INTO grant_requests (client_key, driver_id, requested_by, device_id, asset, amount, reason, source, visit_id, direction) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (client_key) DO NOTHING RETURNING id`, [a.clientKey, a.driverId, a.scannerId, a.deviceId, a.asset, a.amount, reason, source, a.visitId ?? null, direction]);
  if (!r) {
    const ex = await one(c, `${SELECT} WHERE g.client_key = $1 AND g.requested_by = $2`, [a.clientKey, a.scannerId]);
    if (!ex) throw new DomainError('DUPLICATE', 'Request key already used');
    return { request: ex, replayed: true, realtime: [] };
  }
  // (after the replay check: a repeated tap of a done deduction must not fail on the lower balance)
  if (direction === 'deduct') {
    // Asking for more than the balance would only fail later at approval: refuse now.
    const bal = await balances(c, a.driverId, await branchOf(c, a.scannerId)); // what can be used in the cashier's branch
    if (a.amount > (a.asset === 'POINTS' ? bal.points : bal.cash_minor)) throw new DomainError('INSUFFICIENT_FUNDS', 'Balance too low', { asset: a.asset });
  }
  await audit(c, a.actor, 'grant_request.create', 'grant_request', r.id, { asset: a.asset, amount: a.amount, reason, source, visit_id: a.visitId, direction });

  if (direction === 'deduct') {
    const left = await gateDeductLeft(c, a.scannerId);
    if (a.amount <= (a.asset === 'POINTS' ? left.points : left.cash_minor)) {
      const g = await one(c, `SELECT * FROM grant_requests WHERE id = $1 FOR UPDATE`, [r.id]);
      const realtime = await approve(c, g, { ...a.actor }, true);
      return { request: await one(c, `${SELECT} WHERE g.id = $1`, [r.id]), replayed: false, realtime };
    }
  } else if (!a.visitId) {
    const { settings } = await restFor(c, a.scannerId);
    const limit = a.asset === 'POINTS' ? settings.grantNoApproval.points : settings.grantNoApproval.cashMinor;
    const left = await gateExtraLeft(c, a.scannerId);
    if (limit > 0 && a.amount <= limit && a.amount <= (a.asset === 'POINTS' ? left.points : left.cash_minor)) {
      const g = await one(c, `SELECT * FROM grant_requests WHERE id = $1 FOR UPDATE`, [r.id]);
      const realtime = await approve(c, g, { ...a.actor }, true);
      return { request: await one(c, `${SELECT} WHERE g.id = $1`, [r.id]), replayed: false, realtime };
    }
  }
  const request = await one(c, `${SELECT} WHERE g.id = $1`, [r.id]);
  for (const ad of await many(c, `SELECT id FROM users WHERE role IN ('owner','admin') AND status = 'active'`)) {
    await notifyUser(c, ad.id, 'grant_request.pending',
      direction === 'deduct' ? 'طلب خصم من رصيد بانتظار موافقتك' : a.visitId ? 'زيادة فوق الحد بانتظار موافقتك' : 'طلب إضافة رصيد بانتظار موافقتك',
      `${request.requested_by_name}: ${amountText(a.asset, a.amount)} ${direction === 'deduct' ? 'من' : 'إلى'} ${request.driver_name}. السبب: ${reason}`, { grant_request_id: r.id });
  }
  return { request, replayed: false, realtime: [] };
}

/** Posts an approved request to the ledger once. `auto`: within the limit, decided by the system for the cashier who asked. */
async function approve(c: Db, g: any, actor: AuditActor, auto: boolean): Promise<RealtimeEvent[]> {
  const asset = g.asset as Asset, amount = Number(g.amount);
  const deduct = g.direction === 'deduct';
  await assertReceivable(c, g.driver_id, asset, g.direction);
  const signed = deduct ? -amount : amount; // the ledger refuses a deduction above the balance (INSUFFICIENT_FUNDS)
  const txnId = (await post(c, {
    kind: 'ADJUSTMENT', idempotencyKey: `grant-request:${g.id}`, actorId: actor.userId, sourceType: 'grant_request', sourceId: g.id,
    occurredAt: new Date(), meta: { note: g.reason, requested_by: g.requested_by, direction: g.direction, ...(auto ? { auto_approved: true } : {}) },
    // In the branch of the cashier who asked: added to that branch's pocket, or taken from what can be used there.
    legs: [{ system: asset === 'POINTS' ? 'ADJUSTMENTS_POINTS' : 'ADJUSTMENTS_EGP', asset, amount: -signed },
      deduct ? { driver: g.driver_id, asset, amount: signed, at: g.branch_id } : { driver: g.driver_id, asset, amount: signed, branches: [g.branch_id] }],
  })).txnId;
  await c.query(`UPDATE grant_requests SET status = 'approved', decided_by = $2, decided_at = now(), txn_id = $3, auto_approved = $4 WHERE id = $1`,
    [g.id, actor.userId, txnId, auto]);
  await audit(c, actor, auto ? 'grant_request.auto_approve' : 'grant_request.approve', 'grant_request', g.id,
    { asset, amount, direction: g.direction, from: 'pending', to: 'approved', txn_id: txnId });
  if (deduct) await notifyUser(c, g.driver_id, 'deduct', 'خصم من رصيدك', `تم خصم ${amountText(asset, amount)} من رصيدك. السبب: ${g.reason}`, { asset, amount });
  else await notifyUser(c, g.driver_id, 'grant', 'إضافة إلى رصيدك', `تمت إضافة ${amountText(asset, amount)} إلى رصيدك`, { asset, amount });
  return [{ userId: g.driver_id, event: 'wallet.updated', data: { balance: await balances(c, g.driver_id, g.branch_id), reason: deduct ? 'deduct' : 'grant' } }];
}

/** Owner/admin decision. Approval posts to the ledger once, in the same transaction as the status change. */
export async function decideGrant(c: Db, a: { id: string; approve: boolean; reason?: string; actor: AuditActor }): Promise<{ request: any; realtime: RealtimeEvent[] }> {
  const g = await one(c, `SELECT * FROM grant_requests WHERE id = $1 FOR UPDATE`, [a.id]);
  if (!g) throw new DomainError('NOT_FOUND', 'Request not found');
  if (g.status !== 'pending') throw new DomainError('INVALID_STATE', `Request is already ${g.status}`);
  if (!a.approve && !a.reason?.trim()) throw new DomainError('VALIDATION_FAILED', 'Reason required');
  const asset = g.asset as Asset, amount = Number(g.amount);
  let realtime: RealtimeEvent[] = [];
  if (a.approve) realtime = await approve(c, g, a.actor, false);
  else {
    await c.query(`UPDATE grant_requests SET status = 'rejected', decided_by = $2, decided_at = now(), reject_reason = $3 WHERE id = $1`,
      [g.id, a.actor.userId, a.reason!.trim()]);
    await audit(c, a.actor, 'grant_request.reject', 'grant_request', g.id, { asset, amount, from: 'pending', to: 'rejected', reason: a.reason!.trim() });
  }
  const request = await one(c, `${SELECT} WHERE g.id = $1`, [g.id]);
  // Tell the cashier who asked.
  const what = g.direction === 'deduct' ? 'طلب الخصم' : g.source === 'reward_extra' ? 'الزيادة فوق الحد' : 'طلب إضافة الرصيد';
  await notifyUser(c, g.requested_by, `grant_request.${a.approve ? 'approved' : 'rejected'}`,
    a.approve ? `وافقت الإدارة على ${what}` : `رفضت الإدارة ${what}`,
    `${amountText(asset, amount)} ${g.direction === 'deduct' ? 'من' : 'إلى'} ${request.driver_name}${a.approve ? '' : `. السبب: ${a.reason!.trim()}`}`, { grant_request_id: g.id });
  return { request, realtime };
}
