import { z } from 'zod';
import { DomainError } from '@tf/domain';
import { many, one, type Db } from '../db.js';
import { period } from './reports.js';
import { getRest } from './settings.js';
import { bounds, CASH_EVENTS, expectedUse, splitUse, usageByItem } from './staff-reports.js';

/**
 * Shift analysis: for a counter and a stretch of time, what came in and what should be left.
 *
 * Food and drinks: what the cashier received at the start (their «what I received» count) + what the administration
 * delivered since − what the units sold take by the recipes = what should be left, beside what was left (the next count).
 * The units sold (made) are listed by item and way of paying.
 *
 * Gate: the cash the cashier held at the start + what the administration gave − what they handed back − what they paid to
 * drivers in cash = what they should be holding, with every movement in between.
 *
 * A stretch is a shift, or a period of days:
 * - a food or drinks shift starts at a cashier's «what I received» and ends at their «what I left», or at the next
 *   cashier's «what I received», whichever comes first; open until then;
 * - a gate shift starts at a cashier's first receipt of cash (none before it, or a hand-back just before) and ends at
 *   their next hand-back; further receipts in between are part of it;
 * - over a period of days the counter's counts bound the materials: the last approved count at or before the start (else
 *   the first inside it) to the last approved count inside it.
 * Rejected reports never count. Pending ones count for a shift's own bounds, and are shown apart for deliveries.
 */

type Station = 'food' | 'drinks' | 'gate';
const COUNTS = `('stock_count','shift_in')`;
const round3 = (x: number) => Math.round(x * 1000) / 1000;
const uuid = z.string().uuid().optional();

/** Counters and their stock are per branch: one branch at a time (the route fills it: the manager's, the one asked, else the main one). */
export const shiftsFilter = z.object({ station: z.enum(['food', 'drinks', 'gate']), scanner_id: uuid, branch_id: uuid, limit: z.coerce.number().int().min(1).max(200).default(60) });

/** Shifts of a counter, newest first. */
export async function listShifts(c: Db, f: z.infer<typeof shiftsFilter>) {
  const rows = f.station === 'gate'
    ? await many(c,
      `WITH cash AS (
         SELECT r.id, r.scanner_id, r.kind, r.created_at, r.status, r.amount_minor, r.branch_id,
                lag(r.kind) OVER (PARTITION BY r.scanner_id ORDER BY r.created_at, r.id) AS prev
         FROM staff_reports r WHERE r.kind IN ('cash_in','cash_out') AND r.status <> 'rejected')
       SELECT y.*, y.start_at::text AS start_ts, y.end_at::text AS end_ts FROM (
       SELECT s.id, s.scanner_id, u.name AS scanner_name, s.created_at AS start_at, s.status,
              (SELECT min(x.created_at) FROM cash x WHERE x.scanner_id = s.scanner_id AND x.kind = 'cash_out' AND x.created_at > s.created_at) AS end_at
       FROM cash s JOIN users u ON u.id = s.scanner_id
       WHERE s.kind = 'cash_in' AND (s.prev IS NULL OR s.prev = 'cash_out') AND ($1::uuid IS NULL OR s.scanner_id = $1) AND ($3::uuid IS NULL OR s.branch_id = $3)
       ORDER BY s.created_at DESC LIMIT $2) y`, [f.scanner_id ?? null, f.limit, f.branch_id ?? null])
    : await many(c,
      `SELECT y.*, y.start_at::text AS start_ts, y.end_at::text AS end_ts FROM (
       SELECT s.id, s.scanner_id, u.name AS scanner_name, s.created_at AS start_at, s.status, s.mismatch,
              LEAST(
                (SELECT min(x.created_at) FROM staff_reports x WHERE x.station = s.station AND x.scanner_id = s.scanner_id
                   AND x.kind = 'stock_count' AND x.status <> 'rejected' AND x.created_at > s.created_at),
                (SELECT min(x.created_at) FROM staff_reports x WHERE x.station = s.station AND x.branch_id = s.branch_id AND x.kind = 'shift_in'
                   AND x.status <> 'rejected' AND x.created_at > s.created_at)) AS end_at
       FROM staff_reports s JOIN users u ON u.id = s.scanner_id
       WHERE s.station = $1 AND s.kind = 'shift_in' AND s.status <> 'rejected' AND ($2::uuid IS NULL OR s.scanner_id = $2) AND ($4::uuid IS NULL OR s.branch_id = $4)
       ORDER BY s.created_at DESC LIMIT $3) y`, [f.station, f.scanner_id ?? null, f.limit, f.branch_id ?? null]);
  return rows.map((r) => ({
    id: r.id as string, scanner_id: r.scanner_id as string, scanner_name: r.scanner_name as string,
    start_at: r.start_at as Date, end_at: (r.end_at ?? null) as Date | null, open: !r.end_at, status: r.status as string,
    ...(r.mismatch !== undefined ? { mismatch: !!r.mismatch } : {}),
    // Exact database times (a JavaScript date drops the microseconds), for the bounds of the analysis.
    start_ts: r.start_ts as string, end_ts: (r.end_ts ?? null) as string | null,
  }));
}

export const analysisFilter = z.object({
  ...period,
  station: z.enum(['food', 'drinks', 'gate']),
  mode: z.enum(['shift', 'period']).default('shift'),
  /** A shift's id from listShifts; none = the counter's latest shift. */
  shift_id: uuid,
  /** Period mode: only this cashier's sales (food and drinks) or cash (gate). */
  scanner_id: uuid,
  /** The branch whose counter it is (the route fills it). */
  branch_id: z.string().uuid(),
});

/** from/to: shown; fromTs/toTs: the same moments as exact database text, used in the queries. */
interface Window { from: Date; to: Date; fromTs: string; toTs: string; open: boolean; scanner_id: string | null; scanner_name: string | null; shift_id: string | null; branch_id: string }

export async function shiftAnalysis(c: Db, f: z.infer<typeof analysisFilter>) {
  let win: Window | null;
  if (f.mode === 'shift') {
    const shifts = await listShifts(c, { station: f.station, branch_id: f.branch_id, limit: 200 });
    const s = f.shift_id ? shifts.find((x) => x.id === f.shift_id) : shifts[0];
    if (f.shift_id && !s) throw new DomainError('NOT_FOUND');
    const now = s && !s.end_ts ? await one(c, `SELECT now() AS at, now()::text AS ts`) : null;
    win = s ? {
      from: s.start_at, to: s.end_at ?? now.at, fromTs: s.start_ts, toTs: s.end_ts ?? now.ts,
      open: s.open, scanner_id: s.scanner_id, scanner_name: s.scanner_name, shift_id: s.id, branch_id: f.branch_id,
    } : null;
  } else {
    const b = await bounds(c, f);
    const who = f.scanner_id ? await one(c, `SELECT name FROM users WHERE id = $1 AND role = 'scanner'`, [f.scanner_id]) : null;
    if (f.scanner_id && !who) throw new DomainError('NOT_FOUND');
    win = { from: b.from, to: b.to, fromTs: new Date(b.from).toISOString(), toTs: new Date(b.to).toISOString(), open: false, scanner_id: f.scanner_id ?? null, scanner_name: who?.name ?? null, shift_id: null, branch_id: f.branch_id };
  }
  if (!win) return { station: f.station, mode: f.mode, window: null };
  const { fromTs: _f, toTs: _t, branch_id: _b, ...shown } = win;
  return f.station === 'gate'
    ? { station: f.station, mode: f.mode, window: shown, cash: await cashPart(c, win) }
    : { station: f.station, mode: f.mode, window: shown, ...(await stockPart(c, f.station, f.mode, win)) };
}

// ───────── Food and drinks ─────────

async function countLines(c: Db, reportId: string) {
  const rows = await many(c, `SELECT material_id, qty FROM staff_report_lines WHERE report_id = $1`, [reportId]);
  return new Map(rows.map((r) => [r.material_id as string, Number(r.qty)]));
}

async function stockPart(c: Db, station: Exclude<Station, 'gate'>, mode: 'shift' | 'period', win: Window) {
  // The two counts that bound the materials, and the stretch between them (exact database times).
  type Count = { id: string; at: Date; ts: string };
  const pick = (sql: string, params: unknown[]) => one(c, `SELECT id, created_at AS at, created_at::text AS ts FROM staff_reports
    WHERE station = $1 AND branch_id = '${win.branch_id}'::uuid AND kind IN ${COUNTS} AND ${sql}`, params) as Promise<Count | null>;
  let start: Count | null = null;
  let end: Count | null = null;
  if (mode === 'shift') {
    start = { id: win.shift_id!, at: win.from, ts: win.fromTs };
    // A closed shift ends at a count: the cashier's «what I left», or the next cashier's «what I received».
    if (!win.open) end = await pick(`status <> 'rejected' AND created_at = $2 ORDER BY (kind = 'stock_count') DESC LIMIT 1`, [station, win.toTs]);
  } else {
    start = await pick(`status = 'approved' AND created_at <= $2 ORDER BY created_at DESC LIMIT 1`, [station, win.fromTs])
      ?? await pick(`status = 'approved' AND created_at > $2 AND created_at < $3 ORDER BY created_at LIMIT 1`, [station, win.fromTs, win.toTs]);
    if (start) end = await pick(`status = 'approved' AND created_at > $2 AND created_at < $3 ORDER BY created_at DESC LIMIT 1`, [station, start.ts, win.toTs]);
  }
  const mFrom = start?.ts ?? win.fromTs;
  const mTo = end?.ts ?? win.toTs;

  const mats = await many(c,
    `SELECT m.id, m.name_ar, m.measure, m.unit_ar, m.active FROM stock_materials m
     WHERE m.station = $1 AND (m.branch_ids = '{}' OR $2::uuid = ANY(m.branch_ids)) ORDER BY m.sort, m.name_ar`, [station, win.branch_id]);
  const opening = start ? await countLines(c, start.id) : new Map<string, number>();
  const closing = end ? await countLines(c, end.id) : new Map<string, number>();
  const ins = await many(c,
    `SELECT l.material_id, r.status, sum(l.qty) AS q FROM staff_report_lines l JOIN staff_reports r ON r.id = l.report_id
     WHERE r.station = $1 AND r.branch_id = $4 AND r.kind = 'stock_in' AND r.status <> 'rejected' AND r.created_at > $2 AND r.created_at <= $3
     GROUP BY l.material_id, r.status`, [station, mFrom, mTo, win.branch_id]);
  const insOf = (id: string, status: string) => Number(ins.find((x) => x.material_id === id && x.status === status)?.q ?? 0);
  const expected = await expectedUse(c, mats.map((m) => m.id), mFrom, mTo, win.branch_id);
  const byItem = await usageByItem(c, mats.map((m) => m.id), mFrom, mTo, win.branch_id);
  const pct = (await getRest(c)).settings.recipeVariancePct;

  const materials = mats.flatMap((m) => {
    const open = start ? (opening.get(m.id) ?? 0) : null;
    const received = round3(insOf(m.id, 'approved'));
    const pending = round3(insOf(m.id, 'pending'));
    const exp = expected.has(m.id) ? expected.get(m.id)! : null;
    const left = end ? (closing.get(m.id) ?? 0) : null;
    if (!m.active && !open && !received && !pending && !exp && !left) return [];
    const shouldLeft = open !== null && exp !== null ? round3(open + received - exp) : null;
    const used = open !== null && left !== null ? round3(open + received - left) : null;
    const diff = shouldLeft !== null && left !== null ? round3(left - shouldLeft) : null;
    return [{
      material_id: m.id, name_ar: m.name_ar, measure: m.measure, unit_ar: m.unit_ar,
      opening: open, received, pending_received: pending, expected_use: exp, should_be_left: shouldLeft, left, used,
      // Below what should be left = missing (negative); above = more than expected.
      diff, diff_pct: diff !== null && exp ? Math.round((diff / exp) * 100) : null,
      over_limit: diff !== null && diff < 0 && (exp ? -diff * 100 > exp * pct : true) && pct > 0,
      // Which items the expected use comes from, and each one's share of what was really used.
      by_item: splitUse(byItem.get(m.id) ?? [], used, m.measure),
    }];
  });

  // What was made: units sold at this counter, by item and way of paying.
  // A shift: everything sold at the counter while it was the cashier's. A period: the chosen cashier's sales, or all.
  const scanner = mode === 'shift' ? null : win.scanner_id;
  const pFrom = win.fromTs;
  const items = await many(c,
    `SELECT i.item_id, ci.name_ar, sum(i.qty)::int AS qty,
       COALESCE(sum(i.qty) FILTER (WHERE o.pay_asset = 'FOOD'), 0)::int AS qty_food,
       COALESCE(sum(i.extra_qty) FILTER (WHERE o.pay_asset = 'FOOD'), 0)::int AS qty_extra,
       COALESCE(sum(i.qty) FILTER (WHERE o.pay_asset = 'EGP'), 0)::int AS qty_egp,
       COALESCE(sum(i.line_total) FILTER (WHERE o.pay_asset = 'EGP'), 0)::bigint AS egp_minor,
       COALESCE(sum(i.qty) FILTER (WHERE o.pay_asset = 'POINTS'), 0)::int AS qty_points,
       COALESCE(sum(i.line_total) FILTER (WHERE o.pay_asset = 'POINTS'), 0)::bigint AS points,
       count(DISTINCT o.id)::int AS orders,
       (SELECT count(*) FROM recipe_history rl WHERE rl.item_id = i.item_id AND rl.valid_from < max(o.occurred_at) AND (rl.valid_to IS NULL OR rl.valid_to > min(o.occurred_at)))::int AS recipe_lines
     FROM order_items i JOIN orders o ON o.id = i.order_id JOIN users u ON u.id = o.scanner_id JOIN catalog_items ci ON ci.id = i.item_id
     WHERE o.status = 'paid' AND u.station = $1 AND o.branch_id = $5 AND o.occurred_at > $2 AND o.occurred_at <= $3 AND ($4::uuid IS NULL OR o.scanner_id = $4)
     GROUP BY i.item_id, ci.name_ar ORDER BY sum(i.qty) DESC, ci.name_ar`, [station, pFrom, win.toTs, scanner, win.branch_id]);
  const made = items.map((r) => ({
    item_id: r.item_id, name_ar: r.name_ar, qty: r.qty, qty_food: r.qty_food, qty_extra: r.qty_extra, qty_egp: r.qty_egp,
    egp_minor: Number(r.egp_minor), qty_points: r.qty_points, points: Number(r.points), has_recipe: r.recipe_lines > 0,
  }));
  const sum = (k: keyof (typeof made)[number]) => made.reduce((s, r) => s + Number(r[k]), 0);
  const orders = await one(c,
    `SELECT count(*)::int AS n FROM orders o JOIN users u ON u.id = o.scanner_id
     WHERE o.status = 'paid' AND u.station = $1 AND o.branch_id = $5 AND o.occurred_at > $2 AND o.occurred_at <= $3 AND ($4::uuid IS NULL OR o.scanner_id = $4)`,
    [station, pFrom, win.toTs, scanner, win.branch_id]);

  return {
    variance_alert_pct: pct,
    counts: {
      from: start ? { id: start.id, at: start.at } : null,
      to: end ? { id: end.id, at: end.at } : null,
    },
    materials,
    made,
    totals: {
      orders: orders.n, units: sum('qty'), units_food: sum('qty_food'), units_extra: sum('qty_extra'), units_egp: sum('qty_egp'),
      egp_minor: sum('egp_minor'), units_points: sum('qty_points'), points: sum('points'),
      short_materials: materials.filter((m) => m.diff !== null && m.diff < 0).length,
      over_limit: materials.filter((m) => m.over_limit).length,
      units_without_recipe: made.filter((m) => !m.has_recipe).reduce((s, m) => s + m.qty, 0),
    },
  };
}

// ───────── Gate cash ─────────

/** The gate cashiers of the branch ($4): a gate's cash belongs to its branch (the main one for a cashier without one). */
const BRANCH_CASHIERS = `SELECT id FROM users WHERE role = 'scanner' AND COALESCE(branch_id, main_branch()) = $4::uuid`;

async function cashPart(c: Db, win: Window) {
  const r = await one(c,
    `SELECT COALESCE(sum(delta) FILTER (WHERE at < $1), 0)::bigint AS opening,
            COALESCE(sum(delta) FILTER (WHERE kind = 'cash_in' AND at >= $1 AND at <= $2), 0)::bigint AS received,
            COALESCE(-sum(delta) FILTER (WHERE kind = 'cash_out' AND at >= $1 AND at <= $2), 0)::bigint AS returned,
            COALESCE(-sum(delta) FILTER (WHERE kind = 'paid_cash' AND at >= $1 AND at <= $2), 0)::bigint AS paid,
            count(*) FILTER (WHERE kind = 'paid_cash' AND at >= $1 AND at <= $2)::int AS paid_count
     FROM (${CASH_EVENTS}) e WHERE ($3::uuid IS NULL OR e.uid = $3) AND e.uid IN (${BRANCH_CASHIERS})`, [win.fromTs, win.toTs, win.scanner_id, win.branch_id]);
  // A pending receipt or hand-back in the stretch: not in the sums until approved.
  const pending = await one(c,
    `SELECT COALESCE(sum(amount_minor) FILTER (WHERE kind = 'cash_in'), 0)::bigint AS pin,
            COALESCE(sum(amount_minor) FILTER (WHERE kind = 'cash_out'), 0)::bigint AS pout
     FROM staff_reports WHERE status = 'pending' AND kind IN ('cash_in','cash_out') AND created_at >= $1 AND created_at <= $2
       AND ($3::uuid IS NULL OR scanner_id = $3) AND branch_id = $4`, [win.fromTs, win.toTs, win.scanner_id, win.branch_id]);
  const moves = await many(c,
    `SELECT * FROM (
       SELECT e.*, u.name AS scanner_name, sum(e.delta) OVER (PARTITION BY e.uid ORDER BY e.at, e.id) AS balance
       FROM (${CASH_EVENTS}) e JOIN users u ON u.id = e.uid WHERE ($3::uuid IS NULL OR e.uid = $3) AND e.uid IN (${BRANCH_CASHIERS})
     ) x WHERE x.at >= $1 AND x.at <= $2 ORDER BY x.at DESC, x.id DESC LIMIT 300`, [win.fromTs, win.toTs, win.scanner_id, win.branch_id]);
  const opening = Number(r.opening); const received = Number(r.received); const returned = Number(r.returned); const paid = Number(r.paid);
  return {
    opening_minor: opening, received_minor: received, returned_minor: returned, paid_cash_minor: paid, paid_count: r.paid_count,
    should_hold_minor: opening + received - returned - paid,
    pending_in_minor: Number(pending.pin), pending_out_minor: Number(pending.pout),
    movements: moves.map((m) => ({
      at: m.at, kind: m.kind, id: m.id, ref: m.ref, scanner_name: m.scanner_name, delta_minor: Number(m.delta), balance_minor: Number(m.balance),
      ...(m.src === 'withdrawal' ? { driver_name: m.note } : { note: m.note }),
    })),
  };
}
