import { z } from 'zod';
import { DomainError } from '@tf/domain';
import { many, one, type Db } from '../db.js';
import { audit, type AuditActor } from './audit.js';
import { notifyUser } from './notify.js';
import { period, Where } from './reports.js';
import { getRest } from './settings.js';

/**
 * Cashiers' reports (migration 013). Gate cashiers report the cash they receive from the administration (cash_in) and hand
 * back to it (cash_out); food and drinks cashiers report the materials they receive (stock_in) and count what is left
 * (stock_count). Nothing counts until the administration approves it. Reports are never edited: a wrong one is rejected
 * with a reason and reported again.
 *
 * A gate cashier's cash = approved cash_in − approved cash_out − cash withdrawals they paid to drivers.
 * A material's use between two approved counts = first count + approved receipts in between − second count.
 *
 * Shift handover (migration 016): at the end of a shift the cashier counts what they leave (stock_count). The next cashier
 * of the same counter receives it (shift_in, also a full count). Equal quantities approve both by themselves; a difference
 * waits for the administration, which is told at once. Both are counts for the use above.
 *
 * Recipes (migration 017): units sold between two counts × each item's recipe = the expected use, shown beside the use the
 * counts give. At an approved count, a material used above it by more than the set percent tells the administration.
 */

export type Station = 'gate' | 'food' | 'drinks';
export type ReportKind = 'cash_in' | 'cash_out' | 'stock_in' | 'stock_count' | 'shift_in';
const COUNTS = `('stock_count','shift_in')`;
export const KINDS_FOR: Record<Station, ReportKind[]> = { gate: ['cash_in', 'cash_out'], food: ['stock_in', 'stock_count', 'shift_in'], drinks: ['stock_in', 'stock_count', 'shift_in'] };

export const KIND_AR: Record<ReportKind, string> = {
  cash_in: 'استلام نقدية من الإدارة', cash_out: 'تسليم نقدية للإدارة', stock_in: 'استلام خامات من الإدارة', stock_count: 'ما تركته (تسليم الوردية)', shift_in: 'ما استلمته (استلام الوردية)',
};
const money = (m: number | string) => `${(Number(m) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ج.م`;
const qtyText = (q: number, measure: string, unit: string) => measure === 'weight' ? `${q} كجم` : `${q} ${unit}`;
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

export const reportInput = z.object({
  client_key: z.string().uuid(),
  kind: z.enum(['cash_in', 'cash_out', 'stock_in', 'stock_count', 'shift_in']),
  /** shift_in: the handover the cashier saw. Another one arrived meanwhile → conflict, so they look again. */
  handover_id: z.string().uuid().optional(),
  amount_minor: z.number().int().positive().max(100_000_000).optional(),
  note: z.string().trim().max(300).optional().transform((s) => s || undefined),
  lines: z.array(z.object({ material_id: z.string().uuid(), qty: z.number().min(0).max(1_000_000) })).max(100).optional(),
});
export type ReportInput = z.infer<typeof reportInput>;

// ───────── Cash ─────────

/** Every cash movement of gate cashiers: approved reports and cash withdrawals they paid. */
export const CASH_EVENTS = `
  SELECT r.scanner_id AS uid, r.created_at AS at, 'report' AS src, r.id, r.ref::text AS ref, r.kind, r.note,
         CASE WHEN r.kind = 'cash_in' THEN r.amount_minor ELSE -r.amount_minor END AS delta
  FROM staff_reports r WHERE r.status = 'approved' AND r.kind IN ('cash_in','cash_out')
  UNION ALL
  SELECT w.processed_by, w.paid_at, 'withdrawal', w.id, w.reference::text, 'paid_cash', d.name, -w.amount_minor
  FROM withdrawals w JOIN users d ON d.id = w.driver_id
  WHERE w.status = 'paid' AND w.method = 'cash' AND w.processed_by IS NOT NULL AND w.paid_at IS NOT NULL`;

export interface CashBalance { received_minor: number; returned_minor: number; paid_cash_minor: number; balance_minor: number; pending_in_minor: number; pending_out_minor: number }

/** What this gate cashier should be holding now. */
export async function cashBalance(c: Db, scannerId: string): Promise<CashBalance> {
  const r = await one(c,
    `SELECT COALESCE(sum(delta) FILTER (WHERE kind = 'cash_in'), 0)::bigint AS received,
            COALESCE(-sum(delta) FILTER (WHERE kind = 'cash_out'), 0)::bigint AS returned,
            COALESCE(-sum(delta) FILTER (WHERE kind = 'paid_cash'), 0)::bigint AS paid,
            COALESCE(sum(delta), 0)::bigint AS balance,
            (SELECT COALESCE(sum(amount_minor), 0) FROM staff_reports WHERE scanner_id = $1 AND status = 'pending' AND kind = 'cash_in')::bigint AS pin,
            (SELECT COALESCE(sum(amount_minor), 0) FROM staff_reports WHERE scanner_id = $1 AND status = 'pending' AND kind = 'cash_out')::bigint AS pout
     FROM (${CASH_EVENTS}) e WHERE e.uid = $1`, [scannerId]);
  return {
    received_minor: Number(r.received), returned_minor: Number(r.returned), paid_cash_minor: Number(r.paid),
    balance_minor: Number(r.balance), pending_in_minor: Number(r.pin), pending_out_minor: Number(r.pout),
  };
}

/** Bounds of a local period as timestamps (open ends: the beginning of time and now). */
export async function bounds(c: Db, f: { from?: string; to?: string }) {
  const w = new Where();
  const tz = `(SELECT timezone FROM rest_settings WHERE id = 1)`;
  const to = f.to ? (f.to.length === 10 ? new Date(Date.parse(`${f.to}T00:00:00Z`) + 86400_000).toISOString().slice(0, 10) : f.to) : null;
  const r = await one(c,
    `SELECT COALESCE((${w.p(f.from ?? null)}::timestamp AT TIME ZONE ${tz}), 'epoch'::timestamptz) AS from_ts,
            LEAST(COALESCE((${w.p(to)}::timestamp AT TIME ZONE ${tz}), 'infinity'::timestamptz), now() + interval '1 second') AS to_ts`, w.params);
  return { from: r.from_ts as Date, to: r.to_ts as Date };
}

export const cashFilter = z.object({ ...period, scanner_id: z.string().uuid().optional(), branch_id: z.string().uuid().optional() });

/** Per gate cashier for a period: opening, received, handed back, paid to drivers in cash, closing. */
export async function cashSummary(c: Db, f: z.infer<typeof cashFilter>) {
  const b = await bounds(c, f);
  const rows = await many(c,
    `SELECT u.id AS scanner_id, u.name, u.station, u.status,
       COALESCE(sum(e.delta) FILTER (WHERE e.at < $1), 0)::bigint AS opening,
       COALESCE(sum(e.delta) FILTER (WHERE e.kind = 'cash_in' AND e.at >= $1 AND e.at < $2), 0)::bigint AS received,
       COALESCE(-sum(e.delta) FILTER (WHERE e.kind = 'cash_out' AND e.at >= $1 AND e.at < $2), 0)::bigint AS returned,
       COALESCE(-sum(e.delta) FILTER (WHERE e.kind = 'paid_cash' AND e.at >= $1 AND e.at < $2), 0)::bigint AS paid_cash,
       count(*) FILTER (WHERE e.kind = 'paid_cash' AND e.at >= $1 AND e.at < $2)::int AS paid_count,
       COALESCE(sum(e.delta) FILTER (WHERE e.at < $2), 0)::bigint AS closing,
       (SELECT count(*) FROM staff_reports p WHERE p.scanner_id = u.id AND p.status = 'pending' AND p.kind IN ('cash_in','cash_out'))::int AS pending
     FROM users u LEFT JOIN (${CASH_EVENTS}) e ON e.uid = u.id
     WHERE u.role = 'scanner' AND (u.station = 'gate' OR e.uid IS NOT NULL) AND ($3::uuid IS NULL OR u.id = $3)
       AND ($4::uuid IS NULL OR u.branch_id = $4)
     GROUP BY u.id ORDER BY u.name`, [b.from, b.to, f.scanner_id ?? null, f.branch_id ?? null]);
  const n = (k: string) => rows.reduce((s, r) => s + Number(r[k]), 0);
  const cashiers = rows.map((r) => ({
    scanner_id: r.scanner_id, name: r.name, station: r.station, status: r.status, pending: r.pending, paid_count: r.paid_count,
    opening_minor: Number(r.opening), received_minor: Number(r.received), returned_minor: Number(r.returned),
    paid_cash_minor: Number(r.paid_cash), closing_minor: Number(r.closing),
  }));
  return {
    cashiers,
    totals: { opening_minor: n('opening'), received_minor: n('received'), returned_minor: n('returned'), paid_cash_minor: n('paid_cash'), closing_minor: n('closing') },
  };
}

/** One cashier's cash movements in a period, newest first, each with the balance after it. */
export async function cashMovements(c: Db, scannerId: string, f: { from?: string; to?: string }, limit = 200) {
  const b = await bounds(c, f);
  const rows = await many(c,
    `SELECT * FROM (
       SELECT e.*, sum(e.delta) OVER (ORDER BY e.at, e.id) AS balance FROM (${CASH_EVENTS}) e WHERE e.uid = $1
     ) x WHERE x.at >= $2 AND x.at < $3 ORDER BY x.at DESC, x.id DESC LIMIT $4`, [scannerId, b.from, b.to, limit]);
  return rows.map((r) => ({
    at: r.at, source: r.src, id: r.id, ref: r.ref, kind: r.kind, delta_minor: Number(r.delta), balance_minor: Number(r.balance),
    // For a withdrawal the note column carries the driver's name.
    ...(r.src === 'withdrawal' ? { driver_name: r.note } : { note: r.note }),
  }));
}

/** Who is told about a branch's reports: the owner and the admins of all branches or of that branch. */
async function branchAdmins(c: Db, branchId: string): Promise<{ id: string }[]> {
  return (await c.query(`SELECT id FROM users WHERE role IN ('owner','admin') AND status = 'active' AND (branch_id IS NULL OR branch_id = $1)`, [branchId])).rows;
}

// ───────── Materials and stock ─────────

/** A material kept in the branch `p` (a SQL parameter): every branch, or one of those listed. */
const KEPT = (p: string) => `(m.branch_ids = '{}' OR ${p}::uuid = ANY(m.branch_ids))`;

/** The counter's materials in the cashier's branch, with the branch's last approved count of each. */
export async function stationMaterials(c: Db, station: 'food' | 'drinks', at: string) {
  return many(c,
    `SELECT m.id, m.name_ar, m.measure, m.unit_ar, m.sort,
       (SELECT json_build_object('qty', l.qty, 'at', r.created_at) FROM staff_report_lines l JOIN staff_reports r ON r.id = l.report_id
         WHERE l.material_id = m.id AND r.branch_id = $2 AND r.kind IN ${COUNTS} AND r.status = 'approved' ORDER BY r.created_at DESC LIMIT 1) AS last_count
     FROM stock_materials m WHERE m.station = $1 AND m.active AND ${KEPT('$2')} ORDER BY m.sort, m.name_ar`, [station, at]);
}

/** Stock is kept per branch: one branch at a time (none = the main branch; a branch manager always sees their own). */
export const stockFilter = z.object({ ...period, station: z.enum(['food', 'drinks']).optional(), branch_id: z.string().uuid().optional() });

/**
 * Per material for a period: what was received in it, and its use between the two approved counts that cover the
 * period best (the last count at or before its start, else the first inside it; and the last count before its end).
 * When the material is linked to a food kind, the units handed out between the same counts are given beside it.
 */
export async function stockSummary(c: Db, f: z.infer<typeof stockFilter>) {
  const b = await bounds(c, f);
  const at = f.branch_id ?? (await one(c, `SELECT main_branch() AS id`)).id as string;
  const mats = await many(c,
    `SELECT m.id, m.name_ar, m.station, m.measure, m.unit_ar, m.active, m.food_kind_id, k.name_ar AS food_kind
     FROM stock_materials m LEFT JOIN food_kinds k ON k.id = m.food_kind_id
     WHERE ($1::text IS NULL OR m.station = $1) AND ${KEPT('$2')} ORDER BY m.station, m.sort, m.name_ar`, [f.station ?? null, at]);
  const lines = await many(c,
    `SELECT l.material_id, l.qty, r.kind, r.created_at AS at FROM staff_report_lines l JOIN staff_reports r ON r.id = l.report_id
     WHERE r.status = 'approved' AND r.branch_id = $3 AND r.created_at < $1 AND l.material_id = ANY($2::uuid[]) ORDER BY r.created_at`,
    [b.to, mats.map((m) => m.id), at]);
  const out = [];
  for (const m of mats) {
    const mine = lines.filter((l) => l.material_id === m.id).map((l) => ({ kind: l.kind, at: new Date(l.at), qty: Number(l.qty) }));
    // A material first received before it was ever counted started from nothing: a zero count just before that receipt.
    const counts = [...(mine[0]?.kind === 'stock_in' ? [{ kind: 'start', at: new Date(mine[0].at.getTime() - 1), qty: 0 }] : []),
      ...mine.filter((l) => l.kind === 'stock_count' || l.kind === 'shift_in')];
    const ins = mine.filter((l) => l.kind === 'stock_in');
    const received = ins.filter((l) => l.at >= b.from).reduce((s, l) => s + l.qty, 0);
    const start = [...counts].reverse().find((x) => x.at <= b.from) ?? counts.find((x) => x.at > b.from);
    const end = counts.length ? counts[counts.length - 1] : undefined;
    let use: null | { from: Date; to: Date; start_qty: number; received: number; end_qty: number; used: number; served: number | null;
      expected: number | null; variance: number | null; variance_pct: number | null; by_item: ItemUse[] } = null;
    if (start && end && end.at > start.at) {
      const between = ins.filter((l) => l.at > start.at && l.at <= end.at).reduce((s, l) => s + l.qty, 0);
      let served: number | null = null;
      if (m.food_kind_id) {
        const r = await one(c,
          `SELECT COALESCE(sum(i.qty), 0)::int AS n FROM order_items i JOIN orders o ON o.id = i.order_id
           WHERE i.food_kind_id = $1 AND o.pay_asset = 'FOOD' AND o.status = 'paid' AND o.branch_id = $4 AND o.occurred_at > $2 AND o.occurred_at <= $3`,
          [m.food_kind_id, start.at, end.at, at]);
        served = r.n;
      }
      const used = round3(start.qty + between - end.qty);
      const expected = (await expectedUse(c, [m.id], start.at, end.at, at)).get(m.id) ?? null;
      const byItem = splitUse((await usageByItem(c, [m.id], start.at, end.at, at)).get(m.id) ?? [], used, m.measure);
      use = { from: start.at, to: end.at, start_qty: start.qty, received: round3(between), end_qty: end.qty, used, served, ...varianceOf(used, expected), by_item: byItem };
    }
    if (!m.active && !received && !use) continue;
    out.push({
      material_id: m.id, name_ar: m.name_ar, station: m.station, measure: m.measure, unit_ar: m.unit_ar, food_kind: m.food_kind,
      received: round3(received), last_count: end ? { at: end.at, qty: end.qty } : null, use,
      per_served: use && use.served ? round3(use.used / use.served) : null,
    });
  }
  return { branch_id: at, materials: out, variance_alert_pct: (await getRest(c)).settings.recipeVariancePct };
}
const round3 = (x: number) => Math.round(x * 1000) / 1000;

// ───────── Recipes: expected use (migration 017) ─────────

/**
 * Expected use of each material between two moments: units sold (paid orders, any way of paying) × the item's recipe,
 * in kilograms for a material counted by weight (recipes are in grams), in pieces otherwise. Today's recipes apply.
 * A material in no recipe is not in the map.
 */
export async function expectedUse(c: Db, materialIds: string[], from: Date | string, to: Date | string, at: string) {
  const out = new Map<string, number>();
  if (!materialIds.length) return out;
  const rows = await many(c,
    // Each sale with the recipe in force when it was sold (recipe_history), not today's.
    `SELECT m.id, m.measure, COALESCE(sum(i.qty * rl.qty) FILTER (WHERE o.id IS NOT NULL), 0) AS q
     FROM stock_materials m JOIN recipe_history rl ON rl.material_id = m.id
     LEFT JOIN order_items i ON i.item_id = rl.item_id
     LEFT JOIN orders o ON o.id = i.order_id AND o.status = 'paid' AND o.branch_id = $4 AND o.occurred_at > $2 AND o.occurred_at <= $3
       AND o.occurred_at >= rl.valid_from AND (rl.valid_to IS NULL OR o.occurred_at < rl.valid_to)
     WHERE m.id = ANY($1::uuid[]) GROUP BY m.id, m.measure`, [materialIds, from, to, at]);
  for (const r of rows) out.set(r.id, round3(r.measure === 'weight' ? Number(r.q) / 1000 : Number(r.q)));
  return out;
}
/** One item's part in a material's use: units sold × its recipe, and (from the count) its share of what was really used. */
export interface ItemUse {
  item_id: string; name_ar: string; units: number;
  /** The recipe for one unit: grams for a material counted by weight, pieces otherwise. */
  recipe_per_unit: number;
  /** units × recipe, in kilograms (weight) or pieces. */
  expected: number;
  /** Its share of the counted use, split by the expected; exact when it is the only item using the material. Null without a count. */
  used: number | null;
  /** What one unit really took (grams or pieces), from `used`. */
  used_per_unit: number | null;
  /** used − expected (kilograms or pieces); above the recipe = positive. */
  diff: number | null;
  diff_pct: number | null;
  /** True when the material goes into this item only: the numbers are measured, not estimated. */
  exact: boolean;
}

/** For each material: the items sold between two moments that use it, with their recipe and their expected use. */
export async function usageByItem(c: Db, materialIds: string[], from: Date | string, to: Date | string, at: string) {
  const out = new Map<string, Omit<ItemUse, 'used' | 'used_per_unit' | 'diff' | 'diff_pct' | 'exact'>[]>();
  if (!materialIds.length) return out;
  const rows = await many(c,
    `SELECT rl.material_id, m.measure, rl.item_id, COALESCE(ci.name_ar, max(i.name_snapshot)) AS name_ar, rl.qty AS per_unit,
       sum(i.qty)::int AS units
     FROM recipe_history rl JOIN stock_materials m ON m.id = rl.material_id
     LEFT JOIN catalog_items ci ON ci.id = rl.item_id
     JOIN order_items i ON i.item_id = rl.item_id
     JOIN orders o ON o.id = i.order_id AND o.status = 'paid' AND o.branch_id = $4 AND o.occurred_at > $2 AND o.occurred_at <= $3
       AND o.occurred_at >= rl.valid_from AND (rl.valid_to IS NULL OR o.occurred_at < rl.valid_to)
     WHERE rl.material_id = ANY($1::uuid[])
     GROUP BY rl.material_id, m.measure, rl.item_id, ci.name_ar, rl.qty
     ORDER BY units DESC, name_ar`, [materialIds, from, to, at]);
  for (const r of rows) {
    const per = Number(r.per_unit);
    const list = out.get(r.material_id) ?? [];
    list.push({ item_id: r.item_id, name_ar: r.name_ar, units: r.units, recipe_per_unit: per,
      expected: round3((r.measure === 'weight' ? per / 1000 : per) * r.units) });
    out.set(r.material_id, list);
  }
  return out;
}

/** Splits the counted use of a material over its items by their expected use (weight: kilograms in, grams per unit out). */
export function splitUse(items: Omit<ItemUse, 'used' | 'used_per_unit' | 'diff' | 'diff_pct' | 'exact'>[], used: number | null, measure: string): ItemUse[] {
  const total = items.reduce((s, i) => s + i.expected, 0);
  const exact = items.length === 1;
  return items.map((i) => {
    const share = used === null || total <= 0 ? null : round3((used * i.expected) / total);
    const diff = share === null ? null : round3(share - i.expected);
    return {
      ...i, used: share, exact,
      used_per_unit: share === null || !i.units ? null : round3(((measure === 'weight' ? share * 1000 : share) / i.units)),
      diff, diff_pct: diff === null || !i.expected ? null : Math.round((diff / i.expected) * 100),
    };
  });
}

/** Use above the expected (positive) or below it; the percent is of the expected, null when nothing was expected. */
function varianceOf(used: number, expected: number | null) {
  if (expected === null) return { expected: null, variance: null, variance_pct: null };
  const variance = round3(used - expected);
  return { expected, variance, variance_pct: expected > 0 ? Math.round((variance / expected) * 100) : null };
}

/**
 * At an approved count (what was left, or what was received): the use since the counter's previous approved count, for
 * each material in a recipe. Above the expected by more than the set percent (or any use when nothing was sold), the
 * administration is told. Returns what was over.
 */
export async function checkVariance(c: Db, reportId: string) {
  const pct = (await getRest(c)).settings.recipeVariancePct;
  if (!pct) return [];
  const r = await one(c, `SELECT id, station, branch_id, created_at FROM staff_reports WHERE id = $1 AND kind IN ${COUNTS} AND status = 'approved'`, [reportId]);
  if (!r) return [];
  const prev = await one(c,
    `SELECT id, created_at FROM staff_reports WHERE station = $1 AND branch_id = $4 AND kind IN ${COUNTS} AND status = 'approved' AND created_at < $2 AND id <> $3
     ORDER BY created_at DESC LIMIT 1`, [r.station, r.created_at, r.id, r.branch_id]);
  // Never counted before: the counter started from nothing at its first approved receipt.
  const first = prev ? null : await one(c,
    `SELECT created_at - interval '1 millisecond' AS created_at FROM staff_reports WHERE station = $1 AND branch_id = $3 AND kind = 'stock_in' AND status = 'approved' AND created_at < $2
     ORDER BY created_at LIMIT 1`, [r.station, r.created_at, r.branch_id]);
  if (!prev && !first) return [];
  const from = prev ?? { id: null, created_at: first.created_at };
  const lines = await many(c,
    `SELECT l.report_id, l.material_id, l.qty, m.name_ar, m.measure, m.unit_ar FROM staff_report_lines l JOIN stock_materials m ON m.id = l.material_id
     WHERE l.report_id = ANY($1::uuid[])`, [[r.id]]);
  const ins = await many(c,
    `SELECT l.material_id, sum(l.qty) AS q FROM staff_report_lines l JOIN staff_reports s ON s.id = l.report_id
     WHERE s.kind = 'stock_in' AND s.status = 'approved' AND s.station = $1 AND s.branch_id = $4 AND s.created_at > $2 AND s.created_at <= $3 GROUP BY l.material_id`,
    [r.station, from.created_at, r.created_at, r.branch_id]);
  const endLines = lines.filter((l) => l.report_id === r.id);
  const startLines = prev ? await many(c, `SELECT material_id, qty FROM staff_report_lines WHERE report_id = $1`, [prev.id]) : [];
  const expected = await expectedUse(c, endLines.map((l) => l.material_id), new Date(from.created_at), new Date(r.created_at), r.branch_id);
  const over = [];
  for (const e of endLines) {
    const s = prev ? startLines.find((l) => l.material_id === e.material_id) : { qty: 0 };
    const exp = expected.get(e.material_id);
    if (!s || exp === undefined) continue;
    const got = Number(ins.find((x) => x.material_id === e.material_id)?.q ?? 0);
    const used = round3(Number(s.qty) + got - Number(e.qty));
    const v = varianceOf(used, exp);
    if (exp > 0 ? used * 100 > exp * (100 + pct) : used > 0) over.push({ material_id: e.material_id, name_ar: e.name_ar, measure: e.measure, unit_ar: e.unit_ar, used, ...v });
  }
  if (!over.length) return over;
  const body = over.slice(0, 4).map((o) => `${o.name_ar}: متوقع ${qtyText(o.expected!, o.measure, o.unit_ar)}، فعلي ${qtyText(o.used, o.measure, o.unit_ar)}`
    + (o.variance_pct !== null ? ` (+${o.variance_pct}%)` : '')).join('، ') + (over.length > 4 ? '…' : '');
  for (const ad of await branchAdmins(c, r.branch_id)) {
    await notifyUser(c, ad.id, 'stock.variance', `استهلاك أكبر من الوصفات في ${r.station === 'food' ? 'الطعام' : 'المشروبات'}`, body, { staff_report_id: r.id });
  }
  return over;
}

// ───────── Shift handover ─────────

/**
 * The handover waiting at this counter for this cashier: the counter's latest «what I left», by someone else, not received
 * yet and not rejected. An older one is never offered: the latest count is what is there.
 */
export async function openHandover(c: Db, station: Station, scannerId: string, lock = false) {
  if (station === 'gate') return null;
  // The counter in this cashier's branch: another branch's counter is another stock.
  const last = await one(c,
    `SELECT r.id, r.scanner_id, r.status FROM staff_reports r WHERE r.station = $1 AND r.kind = 'stock_count'
       AND r.branch_id = (SELECT branch_id FROM users WHERE id = $2)
     ORDER BY r.created_at DESC LIMIT 1${lock ? ' FOR UPDATE' : ''}`, [station, scannerId]);
  if (!last || last.scanner_id === scannerId || last.status === 'rejected') return null;
  if (await one(c, `SELECT 1 FROM staff_reports WHERE handover_id = $1`, [last.id])) return null;
  // Received in another way already: this cashier counted the counter after it.
  if (await one(c, `SELECT 1 FROM staff_reports r JOIN staff_reports h ON h.id = $1
                    WHERE r.scanner_id = $2 AND r.station = $3 AND r.kind = 'shift_in' AND r.created_at > h.created_at`, [last.id, scannerId, station])) return null;
  return reportView(c, last.id);
}

type QtyLine = { material_id: string; name_ar: string; measure: string; unit_ar: string; qty: number };
/** Materials whose quantity differs between what was left and what was received (a missing line counts as zero). */
export function handoverDiff(left: QtyLine[], received: QtyLine[]) {
  const ids = [...new Set([...left, ...received].map((l) => l.material_id))];
  return ids.flatMap((id) => {
    const a = left.find((l) => l.material_id === id); const b = received.find((l) => l.material_id === id);
    const m = (a ?? b)!;
    const l = Number(a?.qty ?? 0); const r = Number(b?.qty ?? 0);
    return Math.round(l * 1000) === Math.round(r * 1000) ? [] : [{ material_id: id, name_ar: m.name_ar, measure: m.measure, unit_ar: m.unit_ar, left: l, received: r, diff: round3(r - l) }];
  });
}

// ───────── Reports: create, decide, list ─────────

export async function createReport(c: Db, a: { input: ReportInput; scannerId: string; deviceId: string | null; station: Station; actor: AuditActor }) {
  const b = a.input;
  const ex = await one(c, `SELECT id, scanner_id FROM staff_reports WHERE client_key = $1`, [b.client_key]);
  if (ex) {
    if (ex.scanner_id !== a.scannerId) throw new DomainError('CONFLICT', 'This report key belongs to someone else');
    return { report: await reportView(c, ex.id), replayed: true };
  }
  if (!KINDS_FOR[a.station].includes(b.kind)) throw new DomainError('FORBIDDEN', 'This report is not for your counter');
  const cash = b.kind === 'cash_in' || b.kind === 'cash_out';
  let lineRows: { material_id: string; qty: number; name_ar: string; measure: string; unit_ar: string }[] = [];
  if (cash) {
    if (!b.amount_minor) throw new DomainError('VALIDATION_FAILED', 'Amount is required', { field: 'amount_minor' });
    if (b.lines?.length) throw new DomainError('VALIDATION_FAILED', 'A cash report has no materials', { field: 'lines' });
    // Serialise this cashier's cash reports, so two hand-backs cannot both pass the check below.
    await c.query(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [a.scannerId]);
    if (b.kind === 'cash_out') {
      const bal = await cashBalance(c, a.scannerId);
      const can = bal.balance_minor - bal.pending_out_minor;
      if (b.amount_minor > can) throw new DomainError('VALIDATION_FAILED', 'More than the cash you hold', { field: 'amount_minor', available_minor: Math.max(0, can) });
    }
  } else {
    if (b.amount_minor) throw new DomainError('VALIDATION_FAILED', 'A materials report has no amount', { field: 'amount_minor' });
    const lines = b.lines ?? [];
    if (new Set(lines.map((l) => l.material_id)).size !== lines.length) throw new DomainError('VALIDATION_FAILED', 'Each material once', { field: 'lines' });
    const mats = await many(c, `SELECT m.id, m.name_ar, m.measure, m.unit_ar FROM stock_materials m
      WHERE m.station = $1 AND m.active AND ${KEPT('(SELECT branch_id FROM users WHERE id = $2)')}`, [a.station, a.scannerId]);
    for (const l of lines) {
      const m = mats.find((x) => x.id === l.material_id);
      if (!m) throw new DomainError('VALIDATION_FAILED', 'Material is not used at your counter', { field: 'lines', material_id: l.material_id });
      if (m.measure === 'count' && !Number.isInteger(l.qty)) throw new DomainError('VALIDATION_FAILED', 'Counted materials are whole numbers', { field: 'lines', material: m.name_ar });
      if (m.measure === 'weight' && Math.round(l.qty * 1000) !== l.qty * 1000) throw new DomainError('VALIDATION_FAILED', 'Weight to the gram at most', { field: 'lines', material: m.name_ar });
      lineRows.push({ ...m, material_id: m.id, qty: l.qty });
    }
    if (b.kind === 'stock_in') {
      lineRows = lineRows.filter((l) => l.qty > 0);
      if (!lineRows.length) throw new DomainError('VALIDATION_FAILED', 'Nothing received', { field: 'lines' });
    } else {
      // A count (what is left, or what was received from the previous shift) is a full count: every material, zero included.
      const missing = mats.filter((m) => !lineRows.some((l) => l.material_id === m.id)).map((m) => m.name_ar);
      if (!mats.length) throw new DomainError('VALIDATION_FAILED', 'No materials are set for your counter', { field: 'lines' });
      if (missing.length) throw new DomainError('VALIDATION_FAILED', 'Count every material', { field: 'lines', missing });
    }
  }
  if (b.handover_id && b.kind !== 'shift_in') throw new DomainError('VALIDATION_FAILED', 'Only a shift receipt follows a handover', { field: 'handover_id' });
  // A receipt always answers the handover waiting at the counter, whether accepted, corrected or counted anew.
  const handover = b.kind === 'shift_in' ? await openHandover(c, a.station, a.scannerId, true) : null;
  if (b.kind === 'shift_in' && (b.handover_id ?? null) !== (handover?.id ?? null) && b.handover_id) {
    throw new DomainError('CONFLICT', 'The handover changed: look at it again', { handover_id: handover?.id ?? null });
  }
  const diff = handover ? handoverDiff(handover.lines, lineRows) : [];
  const matched = !!handover && diff.length === 0;
  const r = await one(c,
    `INSERT INTO staff_reports (client_key, kind, scanner_id, device_id, station, amount_minor, note, handover_id, mismatch,
       status, auto_approved, decided_at, decision_note)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, $10, $11, CASE WHEN $11 THEN now() END, $12) RETURNING id, ref`,
    [b.client_key, b.kind, a.scannerId, a.deviceId, a.station, cash ? b.amount_minor : null, b.note ?? null,
      handover?.id ?? null, b.kind === 'shift_in' ? diff.length > 0 : null,
      matched ? 'approved' : 'pending', matched, matched ? `مطابق لتسليم رقم ${handover!.ref}` : null]);
  for (const l of lineRows) {
    await c.query(`INSERT INTO staff_report_lines (report_id, material_id, qty) VALUES ($1,$2,$3)`, [r.id, l.material_id, l.qty]);
  }
  await audit(c, a.actor, `staff_report.${b.kind}`, 'staff_report', r.id, {
    ref: Number(r.ref), amount_minor: b.amount_minor, note: b.note, lines: lineRows.map((l) => ({ material: l.name_ar, qty: l.qty })),
    ...(handover ? { handover_ref: handover.ref, mismatch: diff.map((d) => ({ material: d.name_ar, left: d.left, received: d.received })) } : {}),
  });
  const who = await one(c, `SELECT name FROM users WHERE id = $1`, [a.scannerId]);
  const lineText = (ls: { name_ar: string; measure: string; unit_ar: string }[], q: (l: any) => string) =>
    ls.slice(0, 4).map((l) => `${l.name_ar} ${q(l)}`).join('، ') + (ls.length > 4 ? '…' : '');
  const what = cash ? money(b.amount_minor!) : lineText(lineRows, (l) => qtyText(l.qty, l.measure, l.unit_ar));
  const admins = async () => branchAdmins(c, (await one(c, `SELECT branch_id FROM staff_reports WHERE id = $1`, [r.id])).branch_id);

  if (handover) {
    if (matched) {
      // The next cashier found exactly what was left: the handover needs no one else.
      if (handover.status === 'pending') {
        await c.query(`UPDATE staff_reports SET status = 'approved', auto_approved = true, decided_at = now(), decision_note = $2 WHERE id = $1`,
          [handover.id, `استلمه ${who.name} مطابقاً (تقرير رقم ${r.ref})`]);
        await checkVariance(c, handover.id);
      }
      await notifyUser(c, handover.scanner_id, 'staff_report.received', `استلم ${who.name} ورديتك`, 'الكميات مطابقة لما تركته', { staff_report_id: handover.id });
    } else {
      const d = lineText(diff, (x) => `تُرك ${qtyText(x.left, x.measure, x.unit_ar)} واستُلم ${qtyText(x.received, x.measure, x.unit_ar)}`);
      for (const ad of await admins()) {
        await notifyUser(c, ad.id, 'staff_report.mismatch', `عدم مطابقة في تسليم وردية ${a.station === 'food' ? 'الطعام' : 'المشروبات'}`,
          `${handover.scanner_name} ← ${who.name}: ${d}`, { staff_report_id: r.id });
      }
      await notifyUser(c, handover.scanner_id, 'staff_report.received', `استلم ${who.name} ورديتك بفرق في الكميات`, d, { staff_report_id: handover.id });
    }
  } else if (b.kind !== 'stock_count') {
    // What a cashier left waits for the next cashier, not for the administration.
    for (const ad of await admins()) {
      await notifyUser(c, ad.id, 'staff_report.pending', `${KIND_AR[b.kind]} يحتاج مراجعة`, `${who.name}: ${what}`, { staff_report_id: r.id });
    }
  }
  return { report: await reportView(c, r.id), replayed: false };
}

export async function decideReport(c: Db, a: { id: string; approve: boolean; note?: string; actor: AuditActor }) {
  const r = await one(c, `SELECT * FROM staff_reports WHERE id = $1 FOR UPDATE`, [a.id]);
  if (!r) throw new DomainError('NOT_FOUND');
  if (r.status !== 'pending') throw new DomainError('INVALID_STATE', `Report is ${r.status}`);
  const note = a.note?.trim() || null;
  if (!a.approve && !note) throw new DomainError('VALIDATION_FAILED', 'A reason is required', { field: 'note' });
  if (a.approve && r.kind === 'cash_out') {
    // The cashier may have paid drivers since asking: never approve a hand-back above what they hold.
    const bal = await cashBalance(c, r.scanner_id);
    if (r.amount_minor > bal.balance_minor) throw new DomainError('VALIDATION_FAILED', 'More than the cash this cashier holds', { available_minor: bal.balance_minor });
  }
  await c.query(`UPDATE staff_reports SET status = $2, decided_by = $3, decided_at = now(), decision_note = $4 WHERE id = $1`,
    [r.id, a.approve ? 'approved' : 'rejected', a.actor.userId, note]);
  await audit(c, a.actor, a.approve ? 'staff_report.approve' : 'staff_report.reject', 'staff_report', r.id, { ref: Number(r.ref), kind: r.kind, note });
  if (a.approve) await checkVariance(c, r.id);
  const what = r.amount_minor ? ` (${money(r.amount_minor)})` : '';
  await notifyUser(c, r.scanner_id, `staff_report.${a.approve ? 'approved' : 'rejected'}`,
    `${a.approve ? 'قبلت' : 'رفضت'} الإدارة تقرير ${KIND_AR[r.kind as ReportKind]} رقم ${r.ref}${what}`,
    note ? (a.approve ? `ملاحظة: ${note}` : `السبب: ${note}`) : '', { staff_report_id: r.id });
  return reportView(c, r.id);
}

const LINES = (id: string) => `COALESCE((SELECT json_agg(json_build_object('material_id', m.id, 'name_ar', m.name_ar, 'measure', m.measure, 'unit_ar', m.unit_ar, 'qty', l.qty)
      ORDER BY m.sort, m.name_ar) FROM staff_report_lines l JOIN stock_materials m ON m.id = l.material_id WHERE l.report_id = ${id}), '[]')`;

const REPORT_SELECT = `
  SELECT r.id, r.ref, r.kind, r.station, r.amount_minor, r.note, r.status, r.created_at, r.decided_at, r.decision_note,
    r.auto_approved, r.mismatch, r.handover_id,
    r.scanner_id, s.name AS scanner_name, x.name AS decided_by_name, sd.name AS device_name,
    ${LINES('r.id')} AS lines,
    -- shift_in: the handover it received · stock_count: who received it
    CASE WHEN r.handover_id IS NOT NULL THEN (SELECT json_build_object('id', h.id, 'ref', h.ref, 'scanner_name', hs.name, 'created_at', h.created_at, 'lines', ${LINES('h.id')})
      FROM staff_reports h JOIN users hs ON hs.id = h.scanner_id WHERE h.id = r.handover_id) END AS handover,
    CASE WHEN r.kind = 'stock_count' THEN (SELECT json_build_object('id', g.id, 'ref', g.ref, 'scanner_name', gs.name, 'created_at', g.created_at, 'mismatch', g.mismatch)
      FROM staff_reports g JOIN users gs ON gs.id = g.scanner_id WHERE g.handover_id = r.id) END AS received_by
  FROM staff_reports r JOIN users s ON s.id = r.scanner_id LEFT JOIN users x ON x.id = r.decided_by LEFT JOIN scanner_devices sd ON sd.id = r.device_id`;

const numLines = (ls: any[]) => ls.map((l) => ({ ...l, qty: Number(l.qty) }));
const shape = (r: any) => {
  if (!r) return r;
  const lines = numLines(r.lines);
  const handover = r.handover && { ...r.handover, ref: Number(r.handover.ref), lines: numLines(r.handover.lines) };
  return {
    ...r, ref: Number(r.ref), amount_minor: num(r.amount_minor), lines, handover,
    received_by: r.received_by && { ...r.received_by, ref: Number(r.received_by.ref) },
    diff: handover ? handoverDiff(handover.lines, lines) : [],
  };
};

export async function reportView(c: Db, id: string) {
  return shape(await one(c, `${REPORT_SELECT} WHERE r.id = $1`, [id]));
}

export const reportFilter = z.object({
  ...period,
  kind: z.enum(['cash_in', 'cash_out', 'stock_in', 'stock_count', 'shift_in', 'cash', 'stock', 'mismatch']).optional(),
  status: z.enum(['pending', 'approved', 'rejected']).optional(),
  station: z.enum(['gate', 'food', 'drinks']).optional(),
  scanner_id: z.string().uuid().optional(),
  material_id: z.string().uuid().optional(),
  branch_id: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

/** The log of reports for the administration (newest first), with counts for the same filter. */
export async function listReports(c: Db, f: z.infer<typeof reportFilter>, tz: string) {
  const w = new Where();
  w.period('r.created_at', tz, f);
  if (f.kind === 'cash') w.add(`r.kind IN ('cash_in','cash_out')`);
  else if (f.kind === 'stock') w.add(`r.kind IN ('stock_in','stock_count','shift_in')`);
  else if (f.kind === 'mismatch') w.add(`r.mismatch`);
  else if (f.kind) w.add(`r.kind = ${w.p(f.kind)}`);
  if (f.status) w.add(`r.status = ${w.p(f.status)}`);
  if (f.station) w.add(`r.station = ${w.p(f.station)}`);
  if (f.scanner_id) w.add(`r.scanner_id = ${w.p(f.scanner_id)}`);
  if (f.branch_id) w.add(`r.branch_id = ${w.p(f.branch_id)}`);
  if (f.material_id) w.add(`EXISTS (SELECT 1 FROM staff_report_lines l WHERE l.report_id = r.id AND l.material_id = ${w.p(f.material_id)})`);
  const totals = await one(c,
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE r.status = 'pending')::int AS pending,
       count(*) FILTER (WHERE r.status = 'approved')::int AS approved, count(*) FILTER (WHERE r.status = 'rejected')::int AS rejected,
       COALESCE(sum(r.amount_minor) FILTER (WHERE r.kind = 'cash_in' AND r.status = 'approved'), 0)::bigint AS cash_in_minor,
       COALESCE(sum(r.amount_minor) FILTER (WHERE r.kind = 'cash_out' AND r.status = 'approved'), 0)::bigint AS cash_out_minor
     FROM staff_reports r ${w.sql}`, w.params);
  const items = await many(c, `${REPORT_SELECT} ${w.sql} ORDER BY r.created_at DESC LIMIT ${w.p(f.limit)}`, w.params);
  return {
    totals: { ...totals, cash_in_minor: Number(totals.cash_in_minor), cash_out_minor: Number(totals.cash_out_minor) },
    items: items.map(shape),
  };
}

/** A cashier's own recent reports. */
export async function myReports(c: Db, scannerId: string, limit = 50) {
  return (await many(c, `${REPORT_SELECT} WHERE r.scanner_id = $1 ORDER BY r.created_at DESC LIMIT $2`, [scannerId, limit])).map(shape);
}
