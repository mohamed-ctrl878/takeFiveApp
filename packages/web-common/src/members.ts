export type MemberType = 'driver' | 'photographer' | 'security' | 'trip_leader' | 'worker';
export const MEMBER_TYPES: MemberType[] = ['driver', 'photographer', 'security', 'trip_leader', 'worker'];
/** What a person may choose in the driver app: a place worker is added by the administration only. */
export const SELF_REGISTER_TYPES: MemberType[] = ['driver', 'photographer', 'security', 'trip_leader'];
export const MEMBER_TYPE_AR: Record<MemberType, string> = {
  driver: 'سائق', photographer: 'مصور', security: 'أمن', trip_leader: 'قائد رحلة', worker: 'عامل في المكان',
};
/** Not a driver (companion or place worker): no plate and no cash. Missing type (older cached data) means driver. */
export const isCompanion = (t: MemberType | null | undefined) => !!t && t !== 'driver';
/** A place worker: no rewards at the gate, a daily food allowance at the counters. */
export const isWorker = (t: MemberType | null | undefined) => t === 'worker';
