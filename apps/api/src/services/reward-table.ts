import { many, one, type Db } from '../db.js';

/** A vehicle's points and extra in a branch: the branch's own amount, else the shared one. */
const POINTS = (at: string) => `COALESCE((SELECT o.reward_points FROM branch_vehicle_rewards o WHERE o.branch_id = ${at} AND o.vehicle_class_id = vc.id), vc.reward_points)`;
const EXTRA_POINTS = (at: string) => `COALESCE((SELECT o.extra_points_max FROM branch_vehicle_rewards o WHERE o.branch_id = ${at} AND o.vehicle_class_id = vc.id), vc.extra_points_max)`;
/** A trip's cash and extra in a branch, for a row `r` of vehicle_nationality_rates. */
const TRIP = (at: string, col: 'cash_minor' | 'extra_cash_max_minor') =>
  `COALESCE((SELECT o.${col} FROM branch_trip_rates o WHERE o.branch_id = ${at} AND o.vehicle_class_id = r.vehicle_class_id AND o.nationality_id = r.nationality_id), r.${col})`;

/**
 * What the cashier can pick: active vehicles (points), active nationalities, and the trip cash of each priced pair.
 * With a branch: that branch's own amounts where it set them.
 */
export async function rewardOptions(c: Db, at: string | null = null) {
  const vehicles = await many(c,
    `SELECT vc.id, vc.name_ar, ${POINTS('$1::uuid')} AS reward_points, ${EXTRA_POINTS('$1::uuid')} AS extra_points_max
     FROM vehicle_classes vc WHERE vc.active AND vc.member_type = 'driver' ORDER BY vc.name_ar`, [at]);
  const nationalities = await many(c, `SELECT id, name_ar FROM nationalities WHERE active ORDER BY name_ar`);
  const rates = await many(c,
    `SELECT r.id, r.vehicle_class_id, r.nationality_id, ${TRIP('$1::uuid', 'cash_minor')} AS cash_minor, ${TRIP('$1::uuid', 'extra_cash_max_minor')} AS extra_cash_max_minor
     FROM vehicle_nationality_rates r
     JOIN nationalities n ON n.id = r.nationality_id JOIN vehicle_classes vc ON vc.id = r.vehicle_class_id
     WHERE r.active AND n.active AND vc.active`, [at]);
  return { vehicles, nationalities, rates };
}

/** A vehicle (or companion type) with its points and extra in a branch. */
export async function vehicleReward(c: Db, classId: string, memberType: string, at: string | null) {
  return one(c,
    `SELECT vc.id, ${POINTS('$3::uuid')} AS reward_points, vc.reward_cash_minor, ${EXTRA_POINTS('$3::uuid')} AS extra_points_max, vc.active
     FROM vehicle_classes vc WHERE vc.id = $1 AND vc.member_type = $2`, [classId, memberType, at]);
}

/**
 * Cash of one trip for a vehicle + passengers' nationality, in a branch (its own amount where set).
 * `active` is false when the admin stopped the price or the nationality.
 */
export async function tripRate(c: Db, vehicleClassId: string, nationalityId: string, at: string | null = null): Promise<{ cash_minor: number; extra_cash_max_minor: number; active: boolean } | undefined> {
  return one(c,
    `SELECT ${TRIP('$3::uuid', 'cash_minor')} AS cash_minor, ${TRIP('$3::uuid', 'extra_cash_max_minor')} AS extra_cash_max_minor, r.active AND n.active AS active
     FROM vehicle_nationality_rates r JOIN nationalities n ON n.id = r.nationality_id
     WHERE r.vehicle_class_id = $1 AND r.nationality_id = $2`, [vehicleClassId, nationalityId, at]);
}

/** Every change to the reward table creates a version; offline events cite it. Branches' own amounts are under `branches`. */
export async function snapshotRules(c: Db, by: string | undefined) {
  const rows = await many(c, `SELECT id, reward_points, active FROM vehicle_classes`);
  const rates = await many(c, `SELECT vehicle_class_id, nationality_id, cash_minor, active FROM vehicle_nationality_rates`);
  const own = await many(c, `SELECT branch_id, vehicle_class_id, reward_points FROM branch_vehicle_rewards`);
  const ownRates = await many(c, `SELECT branch_id, vehicle_class_id, nationality_id, cash_minor FROM branch_trip_rates`);
  const branches: Record<string, { points: Record<string, number>; rates: Record<string, number> }> = {};
  const of = (b: string) => (branches[b] ??= { points: {}, rates: {} });
  for (const o of own) of(o.branch_id).points[o.vehicle_class_id] = o.reward_points;
  for (const o of ownRates) of(o.branch_id).rates[`${o.vehicle_class_id}:${o.nationality_id}`] = Number(o.cash_minor);
  const snap = {
    ...Object.fromEntries(rows.map((r) => [r.id, { reward_points: r.reward_points, active: r.active }])),
    rates: Object.fromEntries(rates.map((r) => [`${r.vehicle_class_id}:${r.nationality_id}`, { cash_minor: r.cash_minor, active: r.active }])),
    branches,
  };
  await c.query(`INSERT INTO rules_versions (snapshot, created_by) VALUES ($1, $2)`, [JSON.stringify(snap), by ?? null]);
}
