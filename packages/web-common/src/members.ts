export type MemberType = 'driver' | 'photographer' | 'security' | 'trip_leader';
export const MEMBER_TYPES: MemberType[] = ['driver', 'photographer', 'security', 'trip_leader'];
export const MEMBER_TYPE_AR: Record<MemberType, string> = {
  driver: 'سائق', photographer: 'مصور', security: 'أمن', trip_leader: 'قائد رحلة',
};
/** Companions earn food points only. Missing type (older cached data) means driver. */
export const isCompanion = (t: MemberType | null | undefined) => !!t && t !== 'driver';
