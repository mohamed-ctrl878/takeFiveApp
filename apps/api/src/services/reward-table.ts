import { many, one, type Db } from '../db.js';

/** What the cashier can pick: active vehicles (points), active nationalities, and the trip cash of each priced pair. */
export async function rewardOptions(c: Db) {
  const vehicles = await many(c, `SELECT id, name_ar, reward_points FROM vehicle_classes WHERE active AND member_type = 'driver' ORDER BY name_ar`);
  const nationalities = await many(c, `SELECT id, name_ar FROM nationalities WHERE active ORDER BY name_ar`);
  const rates = await many(c,
    `SELECT r.id, r.vehicle_class_id, r.nationality_id, r.cash_minor FROM vehicle_nationality_rates r
     JOIN nationalities n ON n.id = r.nationality_id JOIN vehicle_classes vc ON vc.id = r.vehicle_class_id
     WHERE r.active AND n.active AND vc.active`);
  return { vehicles, nationalities, rates };
}

/** Cash of one trip for a vehicle + passengers' nationality. `active` is false when the admin stopped the price or the nationality. */
export async function tripRate(c: Db, vehicleClassId: string, nationalityId: string): Promise<{ cash_minor: number; active: boolean } | undefined> {
  return one(c,
    `SELECT r.cash_minor, r.active AND n.active AS active FROM vehicle_nationality_rates r JOIN nationalities n ON n.id = r.nationality_id
     WHERE r.vehicle_class_id = $1 AND r.nationality_id = $2`, [vehicleClassId, nationalityId]);
}
