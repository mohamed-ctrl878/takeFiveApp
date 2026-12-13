import { assertScannerCaps, computeReward, DomainError, isCompanion, type RewardAmounts, type RewardOutcome } from '@tf/domain';
import { one, type Db } from '../db.js';
import { balances, lockDriverWallets, post } from '../ledger/ledger.js';
import { audit, type AuditActor } from './audit.js';
import { notifyUser, type RealtimeEvent } from './notify.js';
import { getRest } from './settings.js';

export interface GrantInput {
  driverId: string;
  scannerId: string;
  deviceId: string | null;
  outcome: RewardOutcome;
  vehicleClassId?: string;
  override?: Partial<RewardAmounts>;
  occurredAt: Date;
  clientEventId: string;
  source: 'online' | 'offline' | 'admin';
  rulesVersion?: number;
  evidenceKey?: string;
  /** Admin approval of a flagged event: bypass cooldown and caps (balance rules still apply). */
  skipChecks?: boolean;
  actor: AuditActor;
  extraMeta?: Record<string, unknown>;
}

export interface GrantResult {
  visit_id: string;
  txn_id: string | null;
  granted: { points: number; cash_minor: number };
  driver_balance: { points: number; cash_minor: number };
  replayed: boolean;
  realtime: RealtimeEvent[];
}

async function existingVisit(c: Db, clientEventId: string): Promise<GrantResult | undefined> {
  const v = await one(c, `SELECT id, txn_id, points, cash_minor, driver_id FROM visits WHERE client_event_id = $1`, [clientEventId]);
  if (!v) return undefined;
  return {
    visit_id: v.id, txn_id: v.txn_id, granted: { points: v.points, cash_minor: v.cash_minor },
    driver_balance: await balances(c, v.driver_id), replayed: true, realtime: [],
  };
}

/**
 * Records a visit and grants the reward (BR-1..BR-5, FR-5..FR-8). Runs inside a transaction.
 * The driver's wallets are locked first, which serialises concurrent grants to the same driver,
 * so the cooldown check cannot race.
 */
export async function grantReward(c: Db, input: GrantInput): Promise<GrantResult> {
  const dup = await existingVisit(c, input.clientEventId);
  if (dup) return dup;

  const { settings, timezone } = await getRest(c);
  const prof = await one(c,
    `SELECT p.member_type, p.vehicle_class_id, vc.reward_points, vc.reward_cash_minor, vc.active
     FROM driver_profiles p JOIN vehicle_classes vc ON vc.id = p.vehicle_class_id WHERE p.user_id = $1`, [input.driverId]);
  if (!prof) throw new DomainError('DRIVER_NOT_ACTIVE', 'Driver has no verified profile');
  if (isCompanion(prof.member_type) && (input.outcome === 'POINTS_AND_CASH' || input.override?.cashMinor)) {
    throw new DomainError('VALIDATION_FAILED', 'Companions earn points only', { field: 'outcome' });
  }
  if (input.vehicleClassId && input.vehicleClassId !== prof.vehicle_class_id) {
    throw new DomainError('VALIDATION_FAILED', 'Vehicle class does not match the verified driver profile');
  }

  await lockDriverWallets(c, [input.driverId]);
  const again = await existingVisit(c, input.clientEventId); // a concurrent retry may have won the lock
  if (again) return again;

  const amounts = computeReward(
    input.outcome,
    { id: prof.vehicle_class_id, rewardPoints: prof.reward_points, rewardCashMinor: prof.reward_cash_minor, active: prof.active },
    { override: input.override, overrideMaxPct: settings.rewardOverrideMaxPct },
  );
  const rewarding = amounts.points > 0 || amounts.cashMinor > 0;
  const meta: Record<string, unknown> = { source: input.source, ...(input.extraMeta ?? {}) };

  if (rewarding && !input.skipChecks) {
    // BR-5 cooldown, around occurred_at (offline events may arrive out of order).
    const conflict = await one(c,
      `SELECT id, occurred_at FROM visits
       WHERE driver_id = $1 AND txn_id IS NOT NULL
         AND occurred_at > $2::timestamptz - make_interval(mins => $3)
         AND occurred_at < $2::timestamptz + make_interval(mins => $3)
       ORDER BY occurred_at LIMIT 1`, [input.driverId, input.occurredAt, settings.cooldownMinutes]);
    if (conflict) {
      const next = new Date(new Date(conflict.occurred_at).getTime() + settings.cooldownMinutes * 60_000);
      throw new DomainError('COOLDOWN_ACTIVE', 'Driver was rewarded within the cooldown window', {
        next_eligible_at: next.toISOString(), conflicting_visit_id: conflict.id,
      });
    }
    // FR-8 per-scanner daily caps (day in the rest's timezone).
    const stats = await one(c,
      `SELECT count(*)::int AS grants, COALESCE(SUM(cash_minor),0)::bigint AS cash FROM visits
       WHERE scanner_id = $1 AND txn_id IS NOT NULL
         AND (occurred_at AT TIME ZONE $3)::date = ($2::timestamptz AT TIME ZONE $3)::date`,
      [input.scannerId, input.occurredAt, timezone]);
    assertScannerCaps({ grantsToday: stats.grants, cashTodayMinor: stats.cash }, amounts, settings);
    if (amounts.cashMinor > 0 && settings.requirePlatePhotoForCash && !input.evidenceKey) {
      throw new DomainError('VALIDATION_FAILED', 'A plate photo is required for cash grants', { field: 'evidence_key' });
    }
  }

  // Offline: note if the scanner applied an older reward table (doc 06 §7: server amounts win).
  if (input.rulesVersion !== undefined) {
    const rv = await one(c, `SELECT snapshot FROM rules_versions WHERE version = $1`, [input.rulesVersion]);
    const old = rv?.snapshot?.[prof.vehicle_class_id];
    if (old && (old.reward_points !== prof.reward_points || old.reward_cash_minor !== prof.reward_cash_minor)) {
      meta.rules_version_mismatch = { scanner_version: input.rulesVersion, scanner_amounts: old };
    }
  }

  const visit = await one(c,
    `INSERT INTO visits (driver_id, scanner_id, device_id, vehicle_class_id, outcome, has_passengers, points, cash_minor,
       rules_version, source, occurred_at, client_event_id, evidence_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
    [input.driverId, input.scannerId, input.deviceId, prof.vehicle_class_id, input.outcome, input.outcome === 'POINTS_AND_CASH',
     amounts.points, amounts.cashMinor, input.rulesVersion ?? null, input.source, input.occurredAt, input.clientEventId,
     input.evidenceKey ?? null]);

  let txnId: string | null = null;
  if (rewarding) {
    const r = await post(c, {
      kind: 'GRANT', idempotencyKey: `grant:${input.clientEventId}`, actorId: input.actor.userId, deviceId: input.deviceId,
      sourceType: 'visit', sourceId: visit.id, occurredAt: input.occurredAt, meta,
      legs: [
        { system: 'ISSUANCE_POINTS', asset: 'POINTS', amount: -amounts.points },
        { driver: input.driverId, asset: 'POINTS', amount: amounts.points },
        { system: 'ISSUANCE_EGP', asset: 'EGP', amount: -amounts.cashMinor },
        { driver: input.driverId, asset: 'EGP', amount: amounts.cashMinor },
      ],
    });
    txnId = r.txnId;
    await c.query(`UPDATE visits SET txn_id = $2 WHERE id = $1`, [visit.id, txnId]);
    const body = amounts.cashMinor > 0
      ? `${amounts.points} نقطة + ${(amounts.cashMinor / 100).toFixed(2)} ج.م`
      : `${amounts.points} نقطة`;
    await notifyUser(c, input.driverId, 'reward', 'تمت إضافة مكافأة', body, { visit_id: visit.id, ...amounts });
  }
  await audit(c, input.actor, 'visit.record', 'visit', visit.id, {
    driver_id: input.driverId, outcome: input.outcome, points: amounts.points, cash_minor: amounts.cashMinor, source: input.source,
    skip_checks: input.skipChecks ?? false,
  });
  const bal = await balances(c, input.driverId);
  return {
    visit_id: visit.id, txn_id: txnId, granted: { points: amounts.points, cash_minor: amounts.cashMinor },
    driver_balance: bal, replayed: false,
    realtime: rewarding ? [{ userId: input.driverId, event: 'wallet.updated', data: { balance: bal, reason: 'reward' } }] : [],
  };
}
