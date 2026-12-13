import { assertWithdrawalAmount, DomainError, nextWithdrawalStatus, releasesFunds, type WithdrawalAction } from '@tf/domain';
import { one, type Db } from '../db.js';
import { decryptField, encryptField, lookupHash } from '../lib/crypto.js';
import { balances, post } from '../ledger/ledger.js';
import { audit, type AuditActor } from './audit.js';
import { notifyUser, type RealtimeEvent } from './notify.js';
import { getRest } from './settings.js';

/** FR-13: request a withdrawal; funds are held immediately (WITHDRAW_HOLD). OTP re-verified by the route (T14). */
export async function requestWithdrawal(c: Db, a: {
  driverId: string; amountMinor: number; method: string; destination: string; idempotencyKey: string; actor: AuditActor;
}) {
  const { settings } = await getRest(c);
  assertWithdrawalAmount(a.amountMinor, settings.minWithdrawalMinor);
  const destHash = lookupHash(`${a.method}:${a.destination}`);
  const prior = await one(c,
    `SELECT 1 FROM withdrawals WHERE driver_id = $1 AND destination_hash = $2 AND status = 'paid' LIMIT 1`, [a.driverId, destHash]);
  const r = await post(c, {
    kind: 'WITHDRAW_HOLD', idempotencyKey: `wd-hold:${a.driverId}:${a.idempotencyKey}`, actorId: a.driverId,
    sourceType: 'withdrawal', occurredAt: new Date(),
    legs: [{ driver: a.driverId, asset: 'EGP', amount: -a.amountMinor }, { system: 'WITHDRAWAL_HOLD_EGP', asset: 'EGP', amount: a.amountMinor }],
  });
  if (r.replayed) {
    const ex = await one(c, `SELECT id FROM withdrawals WHERE hold_txn_id = $1`, [r.txnId]);
    return withdrawalView(c, ex.id, false);
  }
  const w = await one(c,
    `INSERT INTO withdrawals (driver_id, amount_minor, method, destination_enc, destination_hash, new_destination, status, hold_txn_id)
     VALUES ($1,$2,$3,$4,$5,$6,'pending',$7) RETURNING id`,
    [a.driverId, a.amountMinor, a.method, encryptField(a.destination), destHash, !prior, r.txnId]);
  await audit(c, a.actor, 'withdrawal.request', 'withdrawal', w.id, { amount_minor: a.amountMinor, method: a.method, new_destination: !prior });
  const { rows: admins } = await c.query(`SELECT id FROM users WHERE role IN ('owner','admin') AND status = 'active'`);
  for (const ad of admins) {
    await notifyUser(c, ad.id, 'withdrawal.pending', 'طلب سحب جديد', `${(a.amountMinor / 100).toFixed(2)} ج.م`, { withdrawal_id: w.id });
  }
  return withdrawalView(c, w.id, false);
}

export async function withdrawalView(c: Db, id: string, includeDestination: boolean, forStaff = false) {
  const w = await one(c, `SELECT w.*, u.name AS driver_name, b.name AS processed_by_name FROM withdrawals w JOIN users u ON u.id = w.driver_id
    LEFT JOIN users b ON b.id = w.processed_by WHERE w.id = $1`, [id]);
  if (!w) throw new DomainError('NOT_FOUND', 'Withdrawal not found');
  const dest = decryptField(w.destination_enc);
  return {
    id: w.id, driver_id: w.driver_id, driver_name: w.driver_name, amount_minor: w.amount_minor, method: w.method,
    destination: includeDestination ? dest : `••••${dest.slice(-4)}`, new_destination: w.new_destination,
    status: w.status, reference: w.paid_reference ?? w.reference, paid_reference: w.paid_reference, bank_reference: w.bank_reference, reject_reason: w.reject_reason,
    created_at: w.created_at, approved_at: w.approved_at, paid_at: w.paid_at, closed_at: w.closed_at,
    ...(forStaff ? { processed_by_name: w.processed_by_name as string | null } : {}),
  };
}

/** FR-14 and doc 04 §6 state machine. */
export async function transitionWithdrawal(c: Db, a: {
  id: string; action: WithdrawalAction; actor: AuditActor; driverId?: string; reason?: string; bankReference?: string;
}): Promise<{ withdrawal: Awaited<ReturnType<typeof withdrawalView>>; realtime: RealtimeEvent[] }> {
  const w = await one(c, `SELECT * FROM withdrawals WHERE id = $1 FOR UPDATE`, [a.id]);
  if (!w || (a.driverId && w.driver_id !== a.driverId)) throw new DomainError('NOT_FOUND', 'Withdrawal not found');
  const to = nextWithdrawalStatus(w.status, a.action);
  const { settings } = await getRest(c);
  const reference: string | undefined = a.action === 'pay' ? w.reference : undefined; // automatic and unique (migration 003)

  if (a.action === 'approve' && w.new_destination) {
    const earliest = new Date(new Date(w.created_at).getTime() + settings.newDestinationCooldownHours * 3600_000);
    if (earliest > new Date()) {
      throw new DomainError('INVALID_STATE', 'New payout destination is in its cooldown period', { approvable_at: earliest.toISOString() });
    }
  }
  if (a.action === 'reject' && !a.reason?.trim()) throw new DomainError('VALIDATION_FAILED', 'Reason required');

  const bankReference = a.action === 'pay' ? a.bankReference?.trim() || undefined : undefined; // optional, as typed by the admin

  let finalTxn: string | null = null;
  if (to === 'paid') {
    finalTxn = (await post(c, {
      kind: 'WITHDRAW_PAID', idempotencyKey: `wd-paid:${w.id}`, actorId: a.actor.userId, sourceType: 'withdrawal', sourceId: w.id,
      occurredAt: new Date(), meta: { reference, bank_reference: bankReference },
      legs: [{ system: 'WITHDRAWAL_HOLD_EGP', asset: 'EGP', amount: -w.amount_minor }, { system: 'PAYOUTS_EGP', asset: 'EGP', amount: w.amount_minor }],
    })).txnId;
  } else if (releasesFunds(to)) {
    finalTxn = (await post(c, {
      kind: 'WITHDRAW_RELEASE', idempotencyKey: `wd-release:${w.id}`, actorId: a.actor.userId, sourceType: 'withdrawal', sourceId: w.id,
      occurredAt: new Date(), meta: { reason: a.reason ?? a.action },
      legs: [{ system: 'WITHDRAWAL_HOLD_EGP', asset: 'EGP', amount: -w.amount_minor }, { driver: w.driver_id, asset: 'EGP', amount: w.amount_minor }],
    })).txnId;
  }
  await c.query(
    `UPDATE withdrawals SET status = $2, final_txn_id = COALESCE($3, final_txn_id), processed_by = $4,
       paid_reference = COALESCE($5, paid_reference), reject_reason = COALESCE($6, reject_reason), bank_reference = COALESCE($7, bank_reference),
       approved_at = CASE WHEN $2 = 'approved' THEN now() ELSE approved_at END,
       paid_at = CASE WHEN $2 = 'paid' THEN now() ELSE paid_at END,
       closed_at = CASE WHEN $2 IN ('paid','rejected','cancelled') THEN now() ELSE closed_at END
     WHERE id = $1`,
    [w.id, to, finalTxn, a.actor.userId, reference ?? null, a.action === 'reject' ? a.reason : null, bankReference ?? null]);
  await audit(c, a.actor, `withdrawal.${a.action}`, 'withdrawal', w.id, { from: w.status, to, reference, bank_reference: bankReference, reason: a.reason });
  const titles: Record<string, string> = { approved: 'تمت الموافقة على طلب السحب', paid: 'تم تحويل المبلغ', rejected: 'تم رفض طلب السحب', cancelled: 'تم إلغاء طلب السحب' };
  if (a.action !== 'cancel') await notifyUser(c, w.driver_id, `withdrawal.${to}`, titles[to] ?? to, a.reason ?? (reference ? `رقم المرجع ${reference}${bankReference ? ` · رقم عملية التحويل ${bankReference}` : ''}` : ''), { withdrawal_id: w.id });
  const realtime: RealtimeEvent[] = [{ userId: w.driver_id, event: 'withdrawal.updated', data: { id: w.id, status: to } }];
  if (releasesFunds(to)) realtime.push({ userId: w.driver_id, event: 'wallet.updated', data: { balance: await balances(c, w.driver_id), reason: 'withdrawal_release' } });
  return { withdrawal: await withdrawalView(c, w.id, !a.driverId, !a.driverId), realtime };
}
