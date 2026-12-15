import { DomainError, isCompanion } from '@tf/domain';
import { many, one, type Db } from '../db.js';
import { balances, post } from '../ledger/ledger.js';
import { audit, type AuditActor } from './audit.js';
import { notifyUser, type RealtimeEvent } from './notify.js';

type Asset = 'POINTS' | 'EGP';
const amountText = (asset: Asset, n: number) => (asset === 'POINTS' ? `${n} نقطة` : `${(n / 100).toFixed(2)} ج.م`);

const SELECT = `SELECT g.id, g.driver_id, d.name AS driver_name, p.member_type, g.asset, g.amount, g.reason, g.status, g.reject_reason, g.created_at, g.decided_at,
    s.name AS requested_by_name, sd.name AS device_name, a.name AS decided_by_name
  FROM grant_requests g JOIN users d ON d.id = g.driver_id JOIN users s ON s.id = g.requested_by
  LEFT JOIN driver_profiles p ON p.user_id = g.driver_id LEFT JOIN scanner_devices sd ON sd.id = g.device_id LEFT JOIN users a ON a.id = g.decided_by`;

export const listGrantRequests = (c: Db, q: { status?: string; requestedBy?: string; limit: number }) => many(c,
  `${SELECT} WHERE ($1::text IS NULL OR g.status = $1) AND ($2::uuid IS NULL OR g.requested_by = $2)
   ORDER BY g.created_at DESC LIMIT $3`, [q.status ?? null, q.requestedBy ?? null, q.limit]);

async function assertReceivable(c: Db, driverId: string, asset: Asset) {
  const d = await one(c, `SELECT member_type, verification_status FROM driver_profiles WHERE user_id = $1 FOR SHARE`, [driverId]);
  if (!d) throw new DomainError('NOT_FOUND', 'Driver not found');
  if (asset === 'EGP' && isCompanion(d.member_type)) throw new DomainError('VALIDATION_FAILED', 'Companions have no cash balance', { field: 'asset' });
  if (d.verification_status !== 'approved') throw new DomainError('DRIVER_NOT_ACTIVE', 'Account is not approved');
}

/** The cashier only asks: no money or points move here. */
export async function requestGrant(c: Db, a: {
  clientKey: string; driverId: string; scannerId: string; deviceId: string | null; asset: Asset; amount: number; reason: string; actor: AuditActor;
}) {
  await assertReceivable(c, a.driverId, a.asset);
  const r = await one(c,
    `INSERT INTO grant_requests (client_key, driver_id, requested_by, device_id, asset, amount, reason) VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (client_key) DO NOTHING RETURNING id`, [a.clientKey, a.driverId, a.scannerId, a.deviceId, a.asset, a.amount, a.reason]);
  if (!r) {
    const ex = await one(c, `${SELECT} WHERE g.client_key = $1 AND g.requested_by = $2`, [a.clientKey, a.scannerId]);
    if (!ex) throw new DomainError('DUPLICATE', 'Request key already used');
    return { request: ex, replayed: true };
  }
  await audit(c, a.actor, 'grant_request.create', 'grant_request', r.id, { asset: a.asset, amount: a.amount, reason: a.reason });
  const request = await one(c, `${SELECT} WHERE g.id = $1`, [r.id]);
  for (const ad of await many(c, `SELECT id FROM users WHERE role IN ('owner','admin') AND status = 'active'`)) {
    await notifyUser(c, ad.id, 'grant_request.pending', 'طلب إضافة رصيد بانتظار موافقتك',
      `${request.requested_by_name}: ${amountText(a.asset, a.amount)} إلى ${request.driver_name}`, { grant_request_id: r.id });
  }
  return { request, replayed: false };
}

/** Owner/admin decision. Approval posts to the ledger once, in the same transaction as the status change. */
export async function decideGrant(c: Db, a: { id: string; approve: boolean; reason?: string; actor: AuditActor }): Promise<{ request: any; realtime: RealtimeEvent[] }> {
  const g = await one(c, `SELECT * FROM grant_requests WHERE id = $1 FOR UPDATE`, [a.id]);
  if (!g) throw new DomainError('NOT_FOUND', 'Request not found');
  if (g.status !== 'pending') throw new DomainError('INVALID_STATE', `Request is already ${g.status}`);
  if (!a.approve && !a.reason?.trim()) throw new DomainError('VALIDATION_FAILED', 'Reason required');
  const asset = g.asset as Asset, amount = Number(g.amount), to = a.approve ? 'approved' : 'rejected';
  let txnId: string | null = null;
  if (a.approve) {
    await assertReceivable(c, g.driver_id, asset);
    txnId = (await post(c, {
      kind: 'ADJUSTMENT', idempotencyKey: `grant-request:${g.id}`, actorId: a.actor.userId, sourceType: 'grant_request', sourceId: g.id,
      occurredAt: new Date(), meta: { note: g.reason, requested_by: g.requested_by },
      legs: [{ system: asset === 'POINTS' ? 'ADJUSTMENTS_POINTS' : 'ADJUSTMENTS_EGP', asset, amount: -amount }, { driver: g.driver_id, asset, amount }],
    })).txnId;
  }
  await c.query(`UPDATE grant_requests SET status = $2, decided_by = $3, decided_at = now(), reject_reason = $4, txn_id = $5 WHERE id = $1`,
    [g.id, to, a.actor.userId, a.approve ? null : a.reason!.trim(), txnId]);
  await audit(c, a.actor, `grant_request.${a.approve ? 'approve' : 'reject'}`, 'grant_request', g.id,
    { asset, amount, from: 'pending', to, reason: a.approve ? undefined : a.reason!.trim(), txn_id: txnId ?? undefined });
  const realtime: RealtimeEvent[] = [];
  if (a.approve) {
    await notifyUser(c, g.driver_id, 'grant', 'إضافة إلى رصيدك', `تمت إضافة ${amountText(asset, amount)} إلى رصيدك`, { asset, amount });
    realtime.push({ userId: g.driver_id, event: 'wallet.updated', data: { balance: await balances(c, g.driver_id), reason: 'grant' } });
  }
  const request = await one(c, `${SELECT} WHERE g.id = $1`, [g.id]);
  // Tell the cashier who asked.
  await notifyUser(c, g.requested_by, `grant_request.${to}`,
    a.approve ? 'وافقت الإدارة على طلب إضافة الرصيد' : 'رفضت الإدارة طلب إضافة الرصيد',
    `${amountText(asset, amount)} إلى ${request.driver_name}${a.approve ? '' : `. السبب: ${a.reason!.trim()}`}`, { grant_request_id: g.id });
  return { request, realtime };
}
