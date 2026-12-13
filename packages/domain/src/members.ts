/**
 * Who a wallet holder is. Companions travel with a driver: they register with a name, phone and ID-card photo,
 * and earn food points only (never cash, no withdrawals).
 */
export const COMPANION_TYPES = ['photographer', 'security', 'trip_leader'] as const;
export const MEMBER_TYPES = ['driver', ...COMPANION_TYPES] as const;
export type CompanionType = (typeof COMPANION_TYPES)[number];
export type MemberType = (typeof MEMBER_TYPES)[number];

export const MEMBER_TYPE_AR: Record<MemberType, string> = {
  driver: 'سائق', photographer: 'مصور', security: 'أمن', trip_leader: 'قائد رحلة',
};

export const isCompanion = (t: MemberType): t is CompanionType => t !== 'driver';
