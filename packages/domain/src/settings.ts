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
  /** Per reason list: whether «أخرى» with a typed reason is allowed besides the administration's options. */
  reasonOther: Record<ReasonContext, boolean>;
  /** Extra a gate cashier may give on top of the table amounts per day without approval (the per-visit limits are on the tables). */
  gateDailyExtraCap: { points: number; cashMinor: number };
  /** A manual addition up to this much is approved at once; 0 = always needs the administration. */
  grantNoApproval: { points: number; cashMinor: number };
  /** What one gate cashier may take off balances per day without approval; above it the administration decides. 0 = always asks. */
  gateDeductNoApproval: { points: number; cashMinor: number };
  /** A driver without phone or card: found by phone number and identified by their own PIN. Above dailyCap per cashier, the administration approves. */
  manualIdentify: { enabled: boolean; dailyCap: number };
  /** Use above the recipes' expected use by more than this percent, at a count, tells the administration; 0 = never. */
  recipeVariancePct: number;
  /** Place workers: the hour (rest's time, 0-23) a new work day starts and the daily food allowance renews. */
  workerDayStartHour: number;
  /** What the driver app shows. Seeing only: rewards, food and the ranking go on as before when a part is hidden. */
  driverView: DriverView;
  /**
   * How the gate rewards drivers (companions keep their fixed points either way):
   * - 'tables': the administration's tables (vehicle → nationality → points and cash);
   * - 'manual': alone = the vehicle's meal only; with passengers = points and cash the cashier types, up to `manualRewardMax`,
   *   without approval (online only).
   */
  gateMode: GateMode;
  /** 'manual' gate mode: the most a cashier may type for one visit. */
  manualRewardMax: { points: number; cashMinor: number };
}

export const GATE_MODES = ['tables', 'manual'] as const;
export type GateMode = (typeof GATE_MODES)[number];

/** The parts of the driver app the administration can hide. */
export const DRIVER_VIEW_PARTS = ['points', 'cash', 'food', 'rank', 'rankList'] as const;
export type DriverViewPart = (typeof DRIVER_VIEW_PARTS)[number];
export type DriverView = Record<DriverViewPart, boolean>;

/** The places where a cashier gives a reason, each with its own list. */
export const REASON_CONTEXTS = ['food_extra', 'reward_extra', 'grant', 'identify', 'deduct'] as const;
export type ReasonContext = (typeof REASON_CONTEXTS)[number];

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
  reasonOther: { food_extra: true, reward_extra: true, grant: true, identify: true, deduct: true },
  gateDailyExtraCap: { points: 500, cashMinor: 500_00 },
  grantNoApproval: { points: 0, cashMinor: 0 },
  gateDeductNoApproval: { points: 100, cashMinor: 100_00 },
  manualIdentify: { enabled: true, dailyCap: 10 },
  recipeVariancePct: 10,
  workerDayStartHour: 6,
  driverView: { points: true, cash: true, food: true, rank: true, rankList: true },
  gateMode: 'tables',
  manualRewardMax: { points: 100, cashMinor: 500_00 },
};

export function mergeSettings(partial: unknown): RestSettings {
  const p = (partial && typeof partial === 'object' ? partial : {}) as Partial<RestSettings>;
  return {
    ...DEFAULT_SETTINGS,
    ...p,
    offline: { ...DEFAULT_SETTINGS.offline, ...(p.offline ?? {}) },
    withdrawalMethods: { ...DEFAULT_SETTINGS.withdrawalMethods, ...(p.withdrawalMethods ?? {}) },
    reasonOther: { ...DEFAULT_SETTINGS.reasonOther, ...(p.reasonOther ?? {}) },
    gateDailyExtraCap: { ...DEFAULT_SETTINGS.gateDailyExtraCap, ...(p.gateDailyExtraCap ?? {}) },
    grantNoApproval: { ...DEFAULT_SETTINGS.grantNoApproval, ...(p.grantNoApproval ?? {}) },
    gateDeductNoApproval: { ...DEFAULT_SETTINGS.gateDeductNoApproval, ...(p.gateDeductNoApproval ?? {}) },
    manualIdentify: { ...DEFAULT_SETTINGS.manualIdentify, ...(p.manualIdentify ?? {}) },
    driverView: { ...DEFAULT_SETTINGS.driverView, ...(p.driverView ?? {}) },
    manualRewardMax: { ...DEFAULT_SETTINGS.manualRewardMax, ...(p.manualRewardMax ?? {}) },
  };
}

/**
 * The settings a branch may set for itself; the rest are shared by every branch (what drivers see, how they are paid,
 * the QR, buying with points...). Nested ones are overridden as a whole group.
 */
export const BRANCH_SETTING_KEYS = [
  'cooldownMinutes', 'rewardOverrideMaxPct', 'scannerDailyGrantCap', 'scannerDailyCashCapMinor', 'requirePlatePhotoForCash',
  'foodValidHours', 'kitchenDailyExtraCap', 'gateDailyExtraCap', 'grantNoApproval', 'gateDeductNoApproval', 'manualIdentify',
  'offline', 'gateMode', 'manualRewardMax',
] as const satisfies readonly (keyof RestSettings)[];
export type BranchSettingKey = (typeof BRANCH_SETTING_KEYS)[number];
export type BranchSettings = Partial<Pick<RestSettings, BranchSettingKey>>;

/** The shared settings with a branch's own values on top (only the keys a branch may set). */
export function withBranch(shared: RestSettings, own: unknown): RestSettings {
  const o = (own && typeof own === 'object' ? own : {}) as Record<string, unknown>;
  const out: Record<string, unknown> = { ...shared };
  for (const k of BRANCH_SETTING_KEYS) {
    const v = o[k];
    if (v === undefined || v === null) continue;
    out[k] = typeof v === 'object' && !Array.isArray(v) ? { ...(shared[k] as object), ...(v as object) } : v;
  }
  return out as unknown as RestSettings;
}
