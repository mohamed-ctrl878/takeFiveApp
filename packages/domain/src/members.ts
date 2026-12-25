/**
 * Who a wallet holder is. Companions travel with a driver: they register with a name, phone and ID-card photo,
 * and earn food points only (never cash, no withdrawals).
 * A place worker (migration 018) works at the rest: only the administration registers one, the gate gives them nothing,
 * and the food and drinks counters hand out their daily allowance.
 */
export const COMPANION_TYPES = ['photographer', 'security', 'trip_leader'] as const;
export const MEMBER_TYPES = ['driver', ...COMPANION_TYPES, 'worker'] as const;
/** What a person may choose when registering from the driver app: a place worker is added by the administration only. */
export const SELF_REGISTER_TYPES = ['driver', ...COMPANION_TYPES] as const;
export type CompanionType = (typeof COMPANION_TYPES)[number];
export type MemberType = (typeof MEMBER_TYPES)[number];
/** Everyone registered with an ID-card photo instead of a license and plate. */
export type NonDriverType = Exclude<MemberType, 'driver'>;

export const MEMBER_TYPE_AR: Record<MemberType, string> = {
  driver: 'سائق', photographer: 'مصور', security: 'أمن', trip_leader: 'قائد رحلة', worker: 'عامل في المكان',
};

/** Not a driver (a companion or a place worker): no plate, no license, and never any cash. */
export const isCompanion = (t: MemberType): t is NonDriverType => t !== 'driver';
export const isWorker = (t: MemberType | null | undefined): t is 'worker' => t === 'worker';
