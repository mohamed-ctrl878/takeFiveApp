import { assertWithdrawalAmount, DomainError, enabledWithdrawalMethods, nextWithdrawalStatus, type RestSettings, releasesFunds, type WithdrawalAction } from '@tf/domain';
import { one, type Db } from '../db.js';
import { decryptField, encryptField, lookupHash } from '../lib/crypto.js';
import { balances, post } from '../ledger/ledger.js';
import { audit, type AuditActor } from './audit.js';
import { notifyUser, type RealtimeEvent } from './notify.js';
import { getRest } from './settings.js';
import { branchOf } from './branches.js';

/** A new withdrawal may only use a method the administration has turned on. Pending ones keep their method. */
export function assertMethodOn(settings: RestSettings, method: string) {
  if (!(enabledWithdrawalMethods(settings) as string[]).includes(method)) {
    throw new DomainError('WITHDRAWAL_METHOD_OFF', 'This payment method is turned off', { method });
  }
}

/** FR-13: request a withdrawal; funds are held immediately (WITHDRAW_HOLD). OTP re-verified by the route (T14). */
export async function requestWithdrawal(c: Db, a: {
  driverId: string; amountMinor: number; method: string; destination: string; idempotencyKey: string; actor: AuditActor;
}) {
  const { settings } = await getRest(c);
  assertMethodOn(settings, a.method);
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
  // The administration and the gate cashiers can both handle it.
  const { rows: staff } = await c.query(
    `SELECT id FROM users WHERE status = 'active' AND (role IN ('owner','admin') OR (role = 'scanner' AND station = 'gate'))`);
  const who = await one(c, `SELECT name FROM users WHERE id = $1`, [a.driverId]);
  for (const s of staff) {
    await notifyUser(c, s.id, 'withdrawal.pending', 'طلب سحب جديد', `${who?.name ?? 'سائق'}: ${(a.amountMinor / 100).toFixed(2)} ج.م`, { withdrawal_id: w.id });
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
    at_counter: w.at_counter as boolean,
    destination: includeDestination || w.at_counter ? dest : `••••${dest.slice(-4)}`, new_destination: w.new_destination,
    status: w.status, reference: w.paid_reference ?? w.reference, paid_reference: w.paid_reference, bank_reference: w.bank_reference, reject_reason: w.reject_reason,
    created_at: w.created_at, approved_at: w.approved_at, paid_at: w.paid_at, closed_at: w.closed_at,
    ...(forStaff ? { processed_by_name: w.processed_by_name as string | null } : {}),
  };
}

const METHOD_AR: Record<string, string> = { instapay: 'إنستاباي', wallet: 'محفظة إلكترونية', bank: 'تحويل بنكي', cash: 'نقداً' };

/**
 * Cashier withdrawal: the driver is at the counter and their single-use QR was scanned, so request, approval and payment are
 * one step. No new-destination wait: the cashier hands the money over in person. Idempotent on clientEventId.
 */
export async function counterWithdrawal(c: Db, a: {
  driverId: string; amountMinor: number; method: string; bankReference?: string; clientEventId: string; actor: AuditActor;
  /**
   * «إضافة رصيد وسحبه»: the visit whose cash reward is paid out in the same step. The reward was just added, so the
   * minimum withdrawal does not apply to it.
   */
  rewardVisitId?: string;
}): Promise<{ withdrawal: Awaited<ReturnType<typeof withdrawalView>>; replayed: boolean; realtime: RealtimeEvent[] }> {
  const { settings } = await getRest(c);
  // Paid at this cashier's counter: only from what can be used in the cashier's branch.
  const at = a.actor.userId ? await branchOf(c, a.actor.userId) : null;
  const hold = await post(c, {
    kind: 'WITHDRAW_HOLD', idempotencyKey: `wd-counter:${a.driverId}:${a.clientEventId}`, actorId: a.actor.userId, deviceId: a.actor.deviceId,
    sourceType: 'withdrawal', occurredAt: new Date(),
    legs: [{ driver: a.driverId, asset: 'EGP', amount: -a.amountMinor, at }, { system: 'WITHDRAWAL_HOLD_EGP', asset: 'EGP', amount: a.amountMinor }],
  });
  if (hold.replayed) {
    const ex = await one(c, `SELECT id, amount_minor, method FROM withdrawals WHERE hold_txn_id = $1`, [hold.txnId]);
    if (ex.amount_minor !== a.amountMinor || ex.method !== a.method) {
      throw new DomainError('CONFLICT', 'This scan already paid another withdrawal', { paid_minor: ex.amount_minor });
    }
    return { withdrawal: await withdrawalView(c, ex.id, true, true), replayed: true, realtime: [] };
  }
  assertMethodOn(settings, a.method);
  if (!a.rewardVisitId) assertWithdrawalAmount(a.amountMinor, settings.minWithdrawalMinor);
  const destination = a.rewardVisitId ? 'مكافأة سُحبت نقداً عند موظف الإكرامية' : 'من موظف الإكرامية مباشرة';
  const w = await one(c,
    `INSERT INTO withdrawals (driver_id, amount_minor, method, destination_enc, destination_hash, new_destination, status, hold_txn_id, at_counter)
     VALUES ($1,$2,$3,$4,$5,false,'approved',$6,true) RETURNING id, reference`,
    [a.driverId, a.amountMinor, a.method, encryptField(destination), lookupHash(`counter:${a.method}`), hold.txnId]);
  const bankReference = a.bankReference?.trim() || undefined;
  const paid = await post(c, {
    kind: 'WITHDRAW_PAID', idempotencyKey: `wd-paid:${w.id}`, actorId: a.actor.userId, deviceId: a.actor.deviceId, sourceType: 'withdrawal', sourceId: w.id,
    occurredAt: new Date(), meta: { reference: w.reference, bank_reference: bankReference, at_counter: true, ...(a.rewardVisitId ? { reward_visit_id: a.rewardVisitId } : {}) },
    legs: [{ system: 'WITHDRAWAL_HOLD_EGP', asset: 'EGP', amount: -a.amountMinor }, { system: 'PAYOUTS_EGP', asset: 'EGP', amount: a.amountMinor }],
  });
  await c.query(
    `UPDATE withdrawals SET status = 'paid', final_txn_id = $2, processed_by = $3, paid_reference = reference, bank_reference = $4,
       approved_at = now(), paid_at = now(), closed_at = now() WHERE id = $1`, [w.id, paid.txnId, a.actor.userId, bankReference ?? null]);
  await audit(c, a.actor, 'withdrawal.counter', 'withdrawal', w.id, {
    amount_minor: a.amountMinor, method: a.method, reference: w.reference, bank_reference: bankReference, ...(a.rewardVisitId ? { with_reward: a.rewardVisitId } : {}),
  });
  const by = await one(c, `SELECT name FROM users WHERE id = $1`, [a.actor.userId]);
  await notifyUser(c, a.driverId, 'withdrawal.paid', `تم سحب ${(a.amountMinor / 100).toFixed(2)} ج.م من رصيدك`,
    `${METHOD_AR[a.method] ?? a.method} · موظف الإكرامية ${by.name} · رقم المرجع ${w.reference}`, { withdrawal_id: w.id });
  return {
    withdrawal: await withdrawalView(c, w.id, true, true), replayed: false,
    realtime: [
      { userId: a.driverId, event: 'withdrawal.updated', data: { id: w.id, status: 'paid' } },
      { userId: a.driverId, event: 'wallet.updated', data: { balance: await balances(c, a.driverId, at), reason: 'withdrawal' } },
    ],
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
      // Back to the pockets (branches) the hold took it from.
      legs: [{ system: 'WITHDRAWAL_HOLD_EGP', asset: 'EGP', amount: -w.amount_minor }, { driver: w.driver_id, asset: 'EGP', amount: w.amount_minor, undo: w.hold_txn_id }],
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
