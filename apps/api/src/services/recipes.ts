import { z } from 'zod';
import { DomainError } from '@tf/domain';
import { many, one, type Db } from '../db.js';
import { audit, type AuditActor } from './audit.js';

/**
 * Standard recipes (migration 017): what one unit of a menu item takes from the counter's materials. Grams of a material
 * counted by weight, pieces of one counted by number. The counts' use is compared with sales × recipes in staff-reports.
 */

export const recipeInput = z.object({
  lines: z.array(z.object({
    material_id: z.string().uuid(),
    /** Kept to 3 decimals (numeric(12,3)). */
    qty: z.number().positive().max(100_000).transform((q) => Math.round(q * 1000) / 1000).refine((q) => q > 0, 'Too small'),
  })).max(30),
});

export async function getRecipe(c: Db, itemId: string) {
  const item = await one(c,
    `SELECT i.id, i.name_ar, i.food_kind_id, k.station FROM catalog_items i LEFT JOIN food_kinds k ON k.id = i.food_kind_id WHERE i.id = $1`, [itemId]);
  if (!item) throw new DomainError('NOT_FOUND');
  const lines = await many(c,
    `SELECT rl.material_id, rl.qty, m.name_ar, m.measure, m.unit_ar, m.station, m.active
     FROM recipe_lines rl JOIN stock_materials m ON m.id = rl.material_id WHERE rl.item_id = $1 ORDER BY m.station, m.sort, m.name_ar`, [itemId]);
  return {
    item: { id: item.id, name_ar: item.name_ar, station: (item.station ?? null) as 'food' | 'drinks' | null },
    lines: lines.map((l) => ({ ...l, qty: Number(l.qty) })),
  };
}

/** Replaces the whole recipe of an item. An item handed out from a meal kind takes only materials of that kind's counter. */
export async function setRecipe(c: Db, itemId: string, input: z.infer<typeof recipeInput>, actor: AuditActor) {
  if (!(await one(c, `SELECT id FROM catalog_items WHERE id = $1 FOR UPDATE`, [itemId]))) throw new DomainError('NOT_FOUND');
  const before = await getRecipe(c, itemId);
  const ids = input.lines.map((l) => l.material_id);
  if (new Set(ids).size !== ids.length) throw new DomainError('VALIDATION_FAILED', 'A material appears twice', { field: 'lines' });
  const mats = await many(c, `SELECT id, name_ar, station, active FROM stock_materials WHERE id = ANY($1::uuid[])`, [ids]);
  for (const id of ids) {
    const m = mats.find((x) => x.id === id);
    if (!m) throw new DomainError('VALIDATION_FAILED', 'Unknown material', { field: 'lines', material_id: id });
    const kept = before.lines.some((l) => l.material_id === id);
    if (!m.active && !kept) throw new DomainError('VALIDATION_FAILED', 'This material is stopped', { field: 'lines', material_id: id });
    if (before.item.station && m.station !== before.item.station) {
      throw new DomainError('VALIDATION_FAILED', 'This material belongs to the other counter', { field: 'lines', material_id: id });
    }
  }
  await c.query(`DELETE FROM recipe_lines WHERE item_id = $1`, [itemId]);
  for (const l of input.lines) {
    await c.query(`INSERT INTO recipe_lines (item_id, material_id, qty) VALUES ($1,$2,$3)`, [itemId, l.material_id, l.qty]);
  }
  // The history: the version in force ends now and the new one starts now (sales before keep the old one).
  await c.query(`DELETE FROM recipe_history WHERE item_id = $1 AND valid_to IS NULL AND valid_from = now()`, [itemId]); // saved twice in one go
  await c.query(`UPDATE recipe_history SET valid_to = now() WHERE item_id = $1 AND valid_to IS NULL`, [itemId]);
  for (const l of input.lines) {
    await c.query(`INSERT INTO recipe_history (item_id, material_id, qty, valid_from) VALUES ($1,$2,$3, now())`, [itemId, l.material_id, l.qty]);
  }
  const after = await getRecipe(c, itemId);
  const brief = (r: typeof before) => r.lines.map((l) => ({ material: l.name_ar, qty: l.qty }));
  await audit(c, actor, 'catalog_item.recipe', 'catalog_item', itemId, { item: after.item.name_ar, before: brief(before), after: brief(after) });
  return after;
}
