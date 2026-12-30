import { randomUUID } from 'node:crypto';
import { assertScannerCaps, computeReward, DomainError, isCompanion, type RewardAmounts, type RewardOutcome } from '@tf/domain';
import { one, type Db } from '../db.js';
import { balances, lockDriverWallets, post } from '../ledger/ledger.js';
import { audit, type AuditActor } from './audit.js';
import { notifyUser, type RealtimeEvent } from './notify.js';
import { allowanceFor, foodText, grantFood, type FoodGrant } from './food.js';
import { tripRate, vehicleReward } from './reward-table.js';
import { getRest, restFor } from './settings.js';
import { gateExtraLeft, requestGrant } from './grant-requests.js';
import { assertReason } from './reasons.js';
import { branchOf } from './branches.js';

export interface GrantInput {
  driverId: string;
  scannerId: string;
  deviceId: string | null;
  outcome: RewardOutcome;
  /** The vehicle the cashier picked (required for a driver's reward; companions use their fixed row). */
  vehicleClassId?: string;
  /** The passengers' nationality: with the vehicle it decides the cash. */
  nationalityId?: string;
  override?: Partial<RewardAmounts>;
  /**
   * Online only: extra on top of the table, with a reason from the list. Up to the vehicle's (points) and the
   * vehicle + nationality's (cash) limit, and what is left of the cashier's daily extra, it is given with the visit;
   * the rest becomes a grant request for the administration.
   */
  extra?: { points?: number; cashMinor?: number; reason?: string };
  /**
   * Online only: taken off this visit's reward (not off the driver's balance), without the administration.
   * Up to the whole amount; not together with an extra.
   */
  reduce?: { points?: number; cashMinor?: number };
  /**
   * The branch's «يدوي» gate mode, online only: with passengers, the points and cash the cashier typed (up to the branch's
   * manualRewardMax), without approval. Alone (outcome POINTS) gives the vehicle's meal only.
   */
  manual?: { points?: number; cashMinor?: number };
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
  /** The extra: what was given with the visit (inside `granted`), and what waits for the administration. */
  extra?: { given: { points: number; cash_minor: number }; requested: { id: string; asset: 'POINTS' | 'EGP'; amount: number }[] };
  /** Food units this visit added to the food wallet. */
  food: FoodGrant[];
  driver_balance: { points: number; cash_minor: number };
  replayed: boolean;
  realtime: RealtimeEvent[];
}

async function existingVisit(c: Db, clientEventId: string): Promise<GrantResult | undefined> {
  const v = await one(c, `SELECT id, txn_id, points, cash_minor, driver_id, food, extra_points, extra_cash_minor, branch_id FROM visits WHERE client_event_id = $1`, [clientEventId]);
  if (!v) return undefined;
  const requested = await c.query(`SELECT id, asset, amount FROM grant_requests WHERE visit_id = $1 ORDER BY asset`, [v.id]);
  const hasExtra = v.extra_points > 0 || Number(v.extra_cash_minor) > 0 || requested.rows.length > 0;
  return {
    visit_id: v.id, txn_id: v.txn_id, granted: { points: v.points, cash_minor: v.cash_minor }, food: v.food ?? [],
    ...(hasExtra ? { extra: { given: { points: v.extra_points, cash_minor: Number(v.extra_cash_minor) },
      requested: requested.rows.map((r) => ({ id: r.id, asset: r.asset, amount: Number(r.amount) })) } } : {}),
    driver_balance: await balances(c, v.driver_id, v.branch_id), replayed: true, realtime: [],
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

  const { settings, timezone } = await restFor(c, input.scannerId); // the cashier's branch may set its own wait and limits
  const prof = await one(c,
    `SELECT member_type, vehicle_class_id FROM driver_profiles WHERE user_id = $1`, [input.driverId]);
  if (!prof) throw new DomainError('DRIVER_NOT_ACTIVE', 'Driver has no verified profile');
  // A place worker is not a visitor: no visit, no points, no food from the gate (their food comes per work day).
  if (prof.member_type === 'worker') throw new DomainError('WORKER_NO_REWARD', 'Place workers get nothing at the gate');
  const companion = isCompanion(prof.member_type);
  if (companion && (input.outcome === 'POINTS_AND_CASH' || input.override?.cashMinor)) {
    throw new DomainError('VALIDATION_FAILED', 'Companions earn points only', { field: 'outcome' });
  }
  const withCash = input.outcome === 'POINTS_AND_CASH';
  // «يدوي» gate mode (per branch): drivers only; companions keep their fixed points.
  const manualMode = settings.gateMode === 'manual' && !companion;
  const typed = { points: input.manual?.points ?? 0, cashMinor: input.manual?.cashMinor ?? 0 };
  if (input.manual && !manualMode) throw new DomainError('VALIDATION_FAILED', 'Typed amounts are for the manual gate mode only', { field: 'manual' });
  if (manualMode) {
    if ((input.extra?.points ?? 0) + (input.extra?.cashMinor ?? 0) + (input.reduce?.points ?? 0) + (input.reduce?.cashMinor ?? 0) > 0 || input.override) {
      throw new DomainError('VALIDATION_FAILED', 'In the manual gate mode the cashier types the amount', { field: 'manual' });
    }
    if (withCash) {
      if (input.source !== 'online' && !input.skipChecks) throw new DomainError('VALIDATION_FAILED', 'Typed amounts need a connection', { field: 'manual' });
      if (typed.points + typed.cashMinor <= 0) throw new DomainError('VALIDATION_FAILED', 'Type the points or the cash', { field: 'manual' });
      if (typed.points > settings.manualRewardMax.points) throw new DomainError('VALIDATION_FAILED', 'Above the most for one visit', { field: 'manual.points', max: settings.manualRewardMax.points });
      if (typed.cashMinor > settings.manualRewardMax.cashMinor) throw new DomainError('VALIDATION_FAILED', 'Above the most for one visit', { field: 'manual.cash_minor', max: settings.manualRewardMax.cashMinor });
    } else if (input.manual && typed.points + typed.cashMinor > 0) {
      throw new DomainError('VALIDATION_FAILED', 'Alone: the meal only', { field: 'manual' });
    }
  }
  const classId: string | null = companion ? prof.vehicle_class_id : input.vehicleClassId ?? null;
  if (!classId && input.outcome !== 'NONE') throw new DomainError('VALIDATION_FAILED', 'Choose the vehicle', { field: 'vehicle_class_id' });
  // What this visit gives belongs to the cashier's branch: its own amounts and meal, and its wait between visits.
  const branchId = await branchOf(c, input.scannerId);
  const vc = classId && await vehicleReward(c, classId, prof.member_type, branchId);
  if (classId && !vc) throw new DomainError('VALIDATION_FAILED', 'Unknown vehicle', { field: 'vehicle_class_id' });

  let cash = 0;
  let extraCashMax = 0;
  if (withCash && !manualMode) {
    const rate = input.nationalityId ? await tripRate(c, vc.id, input.nationalityId, branchId) : undefined;
    if (rate && (rate.active || input.skipChecks)) { cash = rate.cash_minor; extraCashMax = Number(rate.extra_cash_max_minor); }
    // Recorded offline before nationalities existed: only an admin can approve it, at the vehicle's old amount.
    else if (!input.nationalityId && input.skipChecks && vc.reward_cash_minor > 0) cash = vc.reward_cash_minor;
    else throw new DomainError('RATE_NOT_SET', 'No cash amount is set for this vehicle and nationality', { field: 'nationality_id' });
  }
  const nationalityId = withCash ? input.nationalityId ?? null : null;
  if (manualMode && vc && !vc.active && !input.skipChecks) throw new DomainError('VALIDATION_FAILED', 'Vehicle class is inactive');

  await lockDriverWallets(c, [input.driverId]);
  const again = await existingVisit(c, input.clientEventId); // a concurrent retry may have won the lock
  if (again) return again;

  const amounts = !vc ? { points: 0, cashMinor: 0 } : manualMode ? (withCash ? { ...typed } : { points: 0, cashMinor: 0 }) : computeReward(
    input.outcome,
    { id: vc.id, rewardPoints: vc.reward_points, rewardCashMinor: cash, active: vc.active || !!input.skipChecks },
    { override: input.override, overrideMaxPct: settings.rewardOverrideMaxPct },
  );
  // Lowered by the cashier: this visit only.
  const cutPoints = input.reduce?.points ?? 0, cutCash = input.reduce?.cashMinor ?? 0;
  if (cutPoints + cutCash > 0) {
    if (input.source !== 'online' || !vc || input.outcome === 'NONE') throw new DomainError('VALIDATION_FAILED', 'A reduction comes only with an online reward', { field: 'reduce' });
    if ((input.extra?.points ?? 0) + (input.extra?.cashMinor ?? 0) > 0) throw new DomainError('VALIDATION_FAILED', 'Either an extra or a reduction', { field: 'reduce' });
    if (cutPoints > amounts.points) throw new DomainError('VALIDATION_FAILED', 'More than the reward', { field: 'reduce.points', max: amounts.points });
    if (cutCash > amounts.cashMinor) throw new DomainError('VALIDATION_FAILED', 'More than the reward', { field: 'reduce.cash_minor', max: amounts.cashMinor });
    amounts.points -= cutPoints;
    amounts.cashMinor -= cutCash;
  }
  // Extra on top of the table (online, with a reason from the list).
  const askPoints = input.extra?.points ?? 0, askCash = input.extra?.cashMinor ?? 0;
  let extraReason: string | null = null;
  const given = { points: 0, cashMinor: 0 };
  if (askPoints > 0 || askCash > 0) {
    if (input.source !== 'online' || !vc || input.outcome === 'NONE') throw new DomainError('VALIDATION_FAILED', 'Extra comes only with an online reward', { field: 'extra' });
    if (askCash > 0 && !withCash) throw new DomainError('VALIDATION_FAILED', 'Extra cash only for a trip with passengers', { field: 'extra' });
    extraReason = await assertReason(c, 'reward_extra', input.extra?.reason);
    const left = await gateExtraLeft(c, input.scannerId);
    given.points = Math.min(askPoints, vc.extra_points_max, left.points);
    given.cashMinor = Math.min(askCash, extraCashMax, left.cash_minor);
    amounts.points += given.points;
    amounts.cashMinor += given.cashMinor;
  }
  const rewarding = amounts.points > 0 || amounts.cashMinor > 0;
  // Food comes with any rewarded arrival (not with a visit recorded without a reward).
  const food = vc && input.outcome !== 'NONE' ? await allowanceFor(c, vc.id, branchId) : [];
  const meta: Record<string, unknown> = { source: input.source, ...(input.extraMeta ?? {}) };

  if ((rewarding || food.length) && !input.skipChecks) {
    // BR-5 cooldown, around occurred_at (offline events may arrive out of order).
    const conflict = await one(c,
      `SELECT id, occurred_at FROM visits
       WHERE driver_id = $1 AND branch_id = $4 AND (txn_id IS NOT NULL OR food_units > 0)
         AND occurred_at > $2::timestamptz - make_interval(mins => $3)
         AND occurred_at < $2::timestamptz + make_interval(mins => $3)
       ORDER BY occurred_at LIMIT 1`, [input.driverId, input.occurredAt, settings.cooldownMinutes, branchId]);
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
  if (input.rulesVersion !== undefined && vc) {
    const rv = await one(c, `SELECT snapshot FROM rules_versions WHERE version = $1`, [input.rulesVersion]);
    // The tablet had its branch's amounts where the branch set its own.
    const own = rv?.snapshot?.branches?.[branchId];
    const points = own?.points?.[vc.id] ?? rv?.snapshot?.[vc.id]?.reward_points;
    const oldCash = nationalityId ? own?.rates?.[`${vc.id}:${nationalityId}`] ?? rv?.snapshot?.rates?.[`${vc.id}:${nationalityId}`]?.cash_minor : undefined;
    if ((points !== undefined && points !== vc.reward_points) || (oldCash !== undefined && oldCash !== cash)) {
      meta.rules_version_mismatch = { scanner_version: input.rulesVersion, scanner_amounts: { reward_points: points, cash_minor: oldCash } };
    }
  }

  const visit = await one(c,
    `INSERT INTO visits (driver_id, scanner_id, device_id, vehicle_class_id, outcome, has_passengers, points, cash_minor,
       rules_version, source, occurred_at, client_event_id, evidence_key, nationality_id, extra_points, extra_cash_minor, extra_reason, manual_id,
       reduced_points, reduced_cash_minor)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING id`,
    [input.driverId, input.scannerId, input.deviceId, vc?.id ?? null, input.outcome, withCash,
     amounts.points, amounts.cashMinor, input.rulesVersion ?? null, input.source, input.occurredAt, input.clientEventId,
     input.evidenceKey ?? null, nationalityId, given.points, given.cashMinor, extraReason, input.actor.manualId ?? null, cutPoints, cutCash]);

  let txnId: string | null = null;
  if (rewarding) {
    const r = await post(c, {
      kind: 'GRANT', idempotencyKey: `grant:${input.clientEventId}`, actorId: input.actor.userId, deviceId: input.deviceId,
      sourceType: 'visit', sourceId: visit.id, occurredAt: input.occurredAt, meta,
      legs: [
        { system: 'ISSUANCE_POINTS', asset: 'POINTS', amount: -amounts.points },
        { driver: input.driverId, asset: 'POINTS', amount: amounts.points, branches: [branchId] },
        { system: 'ISSUANCE_EGP', asset: 'EGP', amount: -amounts.cashMinor },
        { driver: input.driverId, asset: 'EGP', amount: amounts.cashMinor, branches: [branchId] },
      ],
    });
    txnId = r.txnId;
    await c.query(`UPDATE visits SET txn_id = $2 WHERE id = $1`, [visit.id, txnId]);
  }
  // The part of the extra above the limits waits for the administration, linked to this visit.
  const requested: { id: string; asset: 'POINTS' | 'EGP'; amount: number }[] = [];
  for (const [asset, amount] of [['POINTS', askPoints - given.points], ['EGP', askCash - given.cashMinor]] as const) {
    if (amount <= 0) continue;
    const g = await requestGrant(c, {
      clientKey: randomUUID(), driverId: input.driverId, scannerId: input.scannerId, deviceId: input.deviceId,
      asset, amount, reason: extraReason!, actor: input.actor, visitId: visit.id,
    });
    requested.push({ id: g.request.id, asset, amount });
  }
  if (food.length) await grantFood(c, { driverId: input.driverId, visitId: visit.id, occurredAt: input.occurredAt, grants: food, actor: input.actor, deviceId: input.deviceId, branchId });
  if (rewarding || food.length) {
    const parts = [
      ...(amounts.points > 0 ? [`${amounts.points} نقطة`] : []),
      ...(amounts.cashMinor > 0 ? [`${(amounts.cashMinor / 100).toFixed(2)} ج.م`] : []),
      ...(food.length ? [`وجبة: ${foodText(food)}`] : []),
    ];
    await notifyUser(c, input.driverId, 'reward', 'تمت إضافة مكافأة', parts.join(' + '), { visit_id: visit.id, ...amounts });
  }
  await audit(c, input.actor, 'visit.record', 'visit', visit.id, {
    driver_id: input.driverId, outcome: input.outcome, ...(manualMode ? { gate_mode: 'manual' } : {}), points: amounts.points, cash_minor: amounts.cashMinor, source: input.source,
    ...(extraReason ? { extra: { asked: { points: askPoints, cash_minor: askCash }, given: { points: given.points, cash_minor: given.cashMinor }, reason: extraReason } } : {}),
    ...(food.length ? { food: food.map((f) => ({ kind: f.name_ar, qty: f.qty })) } : {}),
    skip_checks: input.skipChecks ?? false,
  });
  const bal = await balances(c, input.driverId, branchId);
  return {
    visit_id: visit.id, txn_id: txnId, granted: { points: amounts.points, cash_minor: amounts.cashMinor }, food,
    ...(extraReason ? { extra: { given: { points: given.points, cash_minor: given.cashMinor }, requested } } : {}),
    driver_balance: bal, replayed: false,
    realtime: rewarding ? [{ userId: input.driverId, event: 'wallet.updated', data: { balance: bal, reason: 'reward' } }] : [],
  };
}
