import { DomainError } from './errors.js';

/** FR-6 */
export type RewardOutcome = 'NONE' | 'POINTS' | 'POINTS_AND_CASH';

export interface VehicleClassRates {
  id: string;
  rewardPoints: number;
  rewardCashMinor: number;
  active: boolean;
}

export interface RewardAmounts {
  points: number;
  cashMinor: number;
}

/**
 * BR-1, BR-2, BR-4, FR-7. Amounts come from the vehicle-class table.
 * An override is accepted only within ±maxPct of the table value.
 */
export function computeReward(
  outcome: RewardOutcome,
  vc: VehicleClassRates,
  opts: { override?: Partial<RewardAmounts>; overrideMaxPct: number } = { overrideMaxPct: 0 },
): RewardAmounts {
  if (!vc.active) throw new DomainError('VALIDATION_FAILED', 'Vehicle class is inactive');
  if (outcome === 'NONE') return { points: 0, cashMinor: 0 };

  const base: RewardAmounts = {
    points: vc.rewardPoints,
    cashMinor: outcome === 'POINTS_AND_CASH' ? vc.rewardCashMinor : 0,
  };
  const o = opts.override;
  if (!o) return base;

  const check = (requested: number | undefined, table: number, field: string): number => {
    if (requested === undefined) return table;
    if (!Number.isInteger(requested) || requested < 0) {
      throw new DomainError('VALIDATION_FAILED', `${field} must be a non-negative integer`);
    }
    const delta = Math.floor((table * opts.overrideMaxPct) / 100);
    if (requested < table - delta || requested > table + delta) {
      throw new DomainError('OVERRIDE_OUT_OF_BOUNDS', `${field} outside allowed bounds`, {
        field, min: table - delta, max: table + delta,
      });
    }
    return requested;
  };

  const points = check(o.points, base.points, 'points');
  const cashMinor =
    outcome === 'POINTS_AND_CASH' ? check(o.cashMinor, base.cashMinor, 'cash_minor') : 0;
  if (outcome === 'POINTS' && o.cashMinor) {
    throw new DomainError('VALIDATION_FAILED', 'Cash is only granted with passengers on board');
  }
  return { points, cashMinor };
}

export interface CooldownState {
  active: boolean;
  nextEligibleAt: Date | null;
}

/** BR-5 */
export function cooldownState(lastRewardAt: Date | null, now: Date, cooldownMinutes: number): CooldownState {
  if (!lastRewardAt) return { active: false, nextEligibleAt: null };
  const next = new Date(lastRewardAt.getTime() + cooldownMinutes * 60_000);
  return next.getTime() > now.getTime()
    ? { active: true, nextEligibleAt: next }
    : { active: false, nextEligibleAt: null };
}

export interface ScannerDayStats {
  grantsToday: number;
  cashTodayMinor: number;
}

/** FR-8 per-scanner daily caps. Throws LIMIT_EXCEEDED. */
export function assertScannerCaps(
  stats: ScannerDayStats,
  grant: RewardAmounts,
  caps: { scannerDailyGrantCap: number; scannerDailyCashCapMinor: number },
): void {
  if (grant.points === 0 && grant.cashMinor === 0) return;
  if (stats.grantsToday + 1 > caps.scannerDailyGrantCap) {
    throw new DomainError('LIMIT_EXCEEDED', 'Scanner daily grant cap reached', { cap: 'grants' });
  }
  if (stats.cashTodayMinor + grant.cashMinor > caps.scannerDailyCashCapMinor) {
    throw new DomainError('LIMIT_EXCEEDED', 'Scanner daily cash cap reached', { cap: 'cash' });
  }
}
