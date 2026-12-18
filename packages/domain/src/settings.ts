/** Rest-wide configuration (single rest). Stored as JSON in rest_settings, edited by the admin. */
export interface RestSettings {
  /** BR-5: minimum minutes between two rewards for the same driver. */
  cooldownMinutes: number;
  /** Seconds a driver's QR lives if nobody scans it. The first scan ends it earlier. */
  qrWindowSec: number;
  /** Seconds a (mid, nonce) pair is remembered for replay detection. */
  qrReplayWindowSec: number;
  /** FR-7: max % a scanner may override the vehicle-class amounts (0 = no override). */
  rewardOverrideMaxPct: number;
  /** FR-8: per-scanner daily caps. */
  scannerDailyGrantCap: number;
  scannerDailyCashCapMinor: number;
  /** FR-13 */
  minWithdrawalMinor: number;
  /** Doc 04 §5: order expires without driver confirmation. */
  orderConfirmTimeoutSec: number;
  /** Doc 05 T3/Q7 */
  requirePlatePhotoForCash: boolean;
  /** Doc 05 T14: hours a newly used withdrawal destination must wait. */
  newDestinationCooldownHours: number;
  offline: {
    maxOfflineHours: number;
    maxGrantsPerDevice: number;
    maxCashPerDeviceMinor: number;
    purchaseCapPointsPerDriver: number;
    cashPurchasesEnabled: boolean;
    purchaseCapCashMinorPerDriver: number;
  };
  /** Allowed future skew for client-reported times, seconds. */
  maxClockSkewSec: number;
  /** Food wallet: hours a visit's food stays valid. */
  foodValidHours: number;
  /** Units a kitchen cashier may give above the food balance per day without asking (approved requests not counted). */
  kitchenDailyExtraCap: number;
  /** Points keep being granted; when false nothing can be bought with them (kitchen, gate, offline). */
  pointsSpendingEnabled: boolean;
  /** Ways a driver can be paid. A method turned off cannot be chosen for a new withdrawal (app or counter). */
  withdrawalMethods: Record<WithdrawalMethod, boolean>;
}

export const WITHDRAWAL_METHOD_LIST = ['cash', 'instapay', 'wallet', 'bank'] as const;
export type WithdrawalMethod = (typeof WITHDRAWAL_METHOD_LIST)[number];

/** The methods turned on, in display order. */
export const enabledWithdrawalMethods = (s: Pick<RestSettings, 'withdrawalMethods'>): WithdrawalMethod[] =>
  WITHDRAWAL_METHOD_LIST.filter((m) => s.withdrawalMethods[m] !== false);

/** After a scan the cashier has this much longer to finish, even if the QR's hour ends meanwhile. */
export const QR_FINISH_SEC = 600;

export const DEFAULT_SETTINGS: RestSettings = {
  cooldownMinutes: 360,
  qrWindowSec: 3600,
  qrReplayWindowSec: 120,
  rewardOverrideMaxPct: 0,
  scannerDailyGrantCap: 300,
  scannerDailyCashCapMinor: 5_000_00,
  minWithdrawalMinor: 50_00,
  orderConfirmTimeoutSec: 60,
  requirePlatePhotoForCash: false,
  newDestinationCooldownHours: 24,
  offline: {
    maxOfflineHours: 24,
    maxGrantsPerDevice: 200,
    maxCashPerDeviceMinor: 2_000_00,
    purchaseCapPointsPerDriver: 300,
    cashPurchasesEnabled: false,
    purchaseCapCashMinorPerDriver: 0,
  },
  maxClockSkewSec: 120,
  foodValidHours: 6,
  kitchenDailyExtraCap: 30,
  pointsSpendingEnabled: false,
  withdrawalMethods: { cash: true, instapay: true, wallet: true, bank: true },
};

export function mergeSettings(partial: unknown): RestSettings {
  const p = (partial && typeof partial === 'object' ? partial : {}) as Partial<RestSettings>;
  return {
    ...DEFAULT_SETTINGS,
    ...p,
    offline: { ...DEFAULT_SETTINGS.offline, ...(p.offline ?? {}) },
    withdrawalMethods: { ...DEFAULT_SETTINGS.withdrawalMethods, ...(p.withdrawalMethods ?? {}) },
  };
}
