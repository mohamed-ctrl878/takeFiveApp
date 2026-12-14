import { many, one, type Db } from '../db.js';
import { audit } from './audit.js';
import { snapshotRules } from './reward-table.js';

/**
 * Dahab tips list of 18/8/2026. Cash is per trip in EGP, by vehicle and nationality.
 * The list gives every person one meal: sandwich + 1 L water + hot drink. Each person collects it on their own account,
 * so drivers of every vehicle and all companions get the points of exactly one meal.
 */
export const ITEM_POINTS = { sandwich: 30, hot: 15, water: 5 };
export const MEAL_POINTS = ITEM_POINTS.sandwich + ITEM_POINTS.hot + ITEM_POINTS.water;

export const TRIPS: { code: string; name: string; match: RegExp; cash: Record<string, number> }[] = [
  { code: 'BUS', name: 'أتوبيس سياحي', match: /او?توبيس/, cash: {
    'متعدد الجنسيات': 200, 'أتراك': 250, 'أمريكي': 250, 'إيطالي': 250, 'إندونيسي': 200, 'عرب 48': 500, 'أردني': 350, 'إسرائيلي': 350 } },
  { code: 'COASTER', name: 'كوستر', match: /كوستر/, cash: { 'عرب 48': 250, 'أردني': 170, 'إسرائيلي': 170, 'متعدد الجنسيات': 120 } },
  { code: 'HIACE', name: 'هايس', match: /هايس/, cash: { 'عرب 48': 150, 'إيطالي': 100, 'متعدد الجنسيات': 100 } },
  { code: 'LIMOUSINE', name: 'ليموزين', match: /ليموزين/, cash: { 'عرب': 50, 'أجانب': 40 } },
  { code: 'H1', name: 'سيارة 7 راكب H1', match: /h1|اتش ?وان/, cash: { 'عرب 48': 70, 'أجانب': 50 } },
  { code: 'JEEP', name: 'جيب', match: /^جيب/, cash: { 'إيطالي': 100 } },
];

const ITEMS = [
  { points: ITEM_POINTS.sandwich, name: 'ساندويتش', category: 'مأكولات', match: /سا?ندوي?تش/, not: /$^/ },
  { points: ITEM_POINTS.hot, name: 'مشروب ساخن', category: 'مشروبات', match: /شاي|قهوه|قوه ترك|نسكافيه|كابتشينو|ينسون|نعناع|سحلب|ساخن/, not: /مثلج|بارد|ايس/ },
  { points: ITEM_POINTS.water, name: 'مياه 1 لتر', category: 'مشروبات', match: /مياه|^ماء/, not: /غازي/ },
];

/** Same word whatever the hamza, taa marbuta, case or spacing. */
const norm = (s: string) => s.toLowerCase().replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/[ً-ْـ]/g, '').replace(/\s+/g, ' ').trim();

/** Applies the list and returns what changed, in Arabic. Run in a transaction; roll back for a preview. Running twice changes nothing. */
export async function loadPriceList(c: Db): Promise<{ changes: string[]; notInList: string[] }> {
  const actor = { role: 'system' };
  const changes: string[] = [], notInList: string[] = [];
  const points = async (v: any) => {
    if (v.reward_points === MEAL_POINTS && v.active) return;
    const after = await one(c, `UPDATE vehicle_classes SET reward_points = $2, active = true WHERE id = $1 RETURNING *`, [v.id, MEAL_POINTS]);
    await audit(c, actor, 'vehicle_class.update', 'vehicle_class', v.id, { before: v, after });
    changes.push(`${v.name_ar}: ${v.reward_points} ← ${MEAL_POINTS} نقطة${v.active ? '' : ' (وتفعيل)'}`);
  };

  const all = await many(c, `SELECT * FROM vehicle_classes ORDER BY created_at, id FOR UPDATE`);
  for (const v of all.filter((x) => x.member_type !== 'driver')) await points(v);
  const vehicles = all.filter((x) => x.member_type === 'driver');
  const nationalities = await many(c, `SELECT * FROM nationalities FOR UPDATE`);
  const listed = new Set<string>(), priced = new Set<string>();

  for (const t of TRIPS) {
    const same = vehicles.filter((v) => t.match.test(norm(v.name_ar)));
    let v = same.find((x) => norm(x.name_ar) === norm(t.name)) ?? same.find((x) => x.active) ?? same[0];
    if (v) await points(v);
    else {
      const code = all.some((x) => x.code === t.code) ? `${t.code}_LIST` : t.code;
      v = await one(c, `INSERT INTO vehicle_classes (code, name_ar, reward_points) VALUES ($1,$2,$3) RETURNING *`, [code, t.name, MEAL_POINTS]);
      await audit(c, actor, 'vehicle_class.create', 'vehicle_class', v.id, { code, name_ar: t.name, reward_points: MEAL_POINTS, active: true });
      changes.push(`مركبة جديدة: ${t.name} (${MEAL_POINTS} نقطة)`);
    }
    listed.add(v.id);
    for (const [name, egp] of Object.entries(t.cash)) {
      let n = nationalities.find((x) => norm(x.name_ar) === norm(name));
      if (!n) {
        n = await one(c, `INSERT INTO nationalities (name_ar) VALUES ($1) RETURNING *`, [name]);
        nationalities.push(n);
        await audit(c, actor, 'nationality.create', 'nationality', n.id, { name_ar: name, active: true });
        changes.push(`جنسية جديدة: ${name}`);
      } else if (!n.active) {
        const after = await one(c, `UPDATE nationalities SET active = true WHERE id = $1 RETURNING *`, [n.id]);
        await audit(c, actor, 'nationality.update', 'nationality', n.id, { before: n, after });
        n.active = true; changes.push(`تفعيل الجنسية: ${n.name_ar}`);
      }
      const r = await one(c, `SELECT id, cash_minor, active FROM vehicle_nationality_rates WHERE vehicle_class_id = $1 AND nationality_id = $2 FOR UPDATE`, [v.id, n.id]);
      const minor = egp * 100;
      if (!r) {
        const x = await one(c, `INSERT INTO vehicle_nationality_rates (vehicle_class_id, nationality_id, cash_minor) VALUES ($1,$2,$3) RETURNING id`, [v.id, n.id, minor]);
        priced.add(x.id);
        await audit(c, actor, 'vehicle_rate.create', 'vehicle_rate', x.id, { vehicle_class_id: v.id, nationality_id: n.id, cash_minor: minor, active: true });
        changes.push(`سعر جديد: ${v.name_ar} + ${n.name_ar} = ${egp} ج.م`);
      } else {
        priced.add(r.id);
        if (r.cash_minor !== minor || !r.active) {
          const after = await one(c, `UPDATE vehicle_nationality_rates SET cash_minor = $2, active = true WHERE id = $1 RETURNING id, cash_minor, active`, [r.id, minor]);
          await audit(c, actor, 'vehicle_rate.update', 'vehicle_rate', r.id, { before: r, after });
          changes.push(`${v.name_ar} + ${n.name_ar}: ${r.cash_minor / 100} ← ${egp} ج.م${r.active ? '' : ' (وتفعيل)'}`);
        }
      }
    }
  }
  if (changes.length) await snapshotRules(c, undefined);

  const items = await many(c, `SELECT * FROM catalog_items ORDER BY name_ar FOR UPDATE`);
  const known = new Set<string>();
  for (const k of ITEMS) {
    const same = items.filter((i) => k.match.test(norm(i.name_ar)) && !k.not.test(norm(i.name_ar)));
    for (const i of same) {
      known.add(i.id);
      if (i.price_points === k.points) continue;
      const after = await one(c, `UPDATE catalog_items SET price_points = $2 WHERE id = $1 RETURNING *`, [i.id, k.points]);
      await audit(c, actor, 'catalog_item.update', 'catalog_item', i.id, { before: i, after });
      changes.push(`${i.name_ar}: ${i.price_points ?? 'بلا سعر'} ← ${k.points} نقطة`);
    }
    if (!same.some((i) => i.active)) {
      const x = await one(c, `INSERT INTO catalog_items (name_ar, category, price_points) VALUES ($1,$2,$3) RETURNING id`, [k.name, k.category, k.points]);
      await audit(c, actor, 'catalog_item.create', 'catalog_item', x.id, { name_ar: k.name, category: k.category, price_points: k.points, active: true });
      changes.push(`صنف جديد: ${k.name} (${k.points} نقطة)`);
    }
  }

  // Never touched, only reported: the owner decides.
  for (const v of vehicles) if (v.active && !listed.has(v.id)) notInList.push(`مركبة: ${v.name_ar} (${v.reward_points} نقطة)`);
  for (const r of await many(c, `SELECT r.id, r.cash_minor, v.name_ar AS vehicle, n.name_ar AS nationality FROM vehicle_nationality_rates r
    JOIN vehicle_classes v ON v.id = r.vehicle_class_id JOIN nationalities n ON n.id = r.nationality_id WHERE r.active AND v.active AND n.active`)) {
    if (!priced.has(r.id)) notInList.push(`سعر رحلة: ${r.vehicle} + ${r.nationality} = ${r.cash_minor / 100} ج.م`);
  }
  for (const i of items) if (i.active && !known.has(i.id)) notInList.push(`صنف: ${i.name_ar} (${i.price_points ?? '—'} نقطة)`);
  return { changes, notInList };
}
