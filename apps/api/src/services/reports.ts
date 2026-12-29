import { z } from 'zod';
import { COMPANION_TYPES, MEMBER_TYPES } from '@tf/domain';
import { many, one, pool } from '../db.js';

/**
 * Filters for the admin "visits and sales" page. A period bound is a local date ("2026-12-15") or a local date
 * and time ("2026-12-15T18:30") in the rest's timezone. A date-only `to` includes that whole day; with a time it
 * is exclusive.
 */
export const LOCAL = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/;
export const period = { from: z.string().regex(LOCAL).optional(), to: z.string().regex(LOCAL).optional() };
const id = z.string().uuid().optional();
const search = z.string().trim().max(50).optional().transform((s) => s || undefined);

export const visitFilter = z.object({
  ...period,
  driver_id: id, scanner_id: id, vehicle_class_id: id, nationality_id: id,
  /** with_passengers = arrived with a group (cash reward), alone = points only, none = recorded without reward. */
  kind: z.enum(['with_passengers', 'alone', 'none']).optional(),
  member_type: z.enum([...MEMBER_TYPES, 'companion']).optional(),
  source: z.enum(['online', 'offline', 'admin']).optional(),
  branch_id: id,
  q: search,
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export type VisitFilter = z.infer<typeof visitFilter>;

export const orderFilter = z.object({
  ...period,
  scanner_id: id, item_id: id,
  category: z.string().trim().max(60).optional(),
  status: z.enum(['pending_confirmation', 'paid', 'expired', 'cancelled']).optional(),
  pay_asset: z.enum(['POINTS', 'EGP', 'FOOD']).optional(),
  /** FOOD lines: only extras, or only from the meal. */
  food: z.enum(['extra', 'meal']).optional(),
  /** kitchen = food and drinks together (the old single counter). */
  station: z.enum(['gate', 'food', 'drinks', 'kitchen']).optional(),
  branch_id: id,
  q: search,
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export type OrderFilter = z.infer<typeof orderFilter>;

export const rankFilter = z.object({
  ...period,
  kind: z.enum(['with_passengers', 'alone']).default('with_passengers'),
  branch_id: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

const nextDay = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + 86400_000).toISOString().slice(0, 10);

/** Collects SQL conditions with numbered parameters. */
export class Where {
  params: unknown[] = [];
  parts: string[] = [];
  p(v: unknown) { this.params.push(v); return `$${this.params.length}`; }
  add(sql: string) { this.parts.push(sql); }
  /** `col` falls inside the period, read in the rest's timezone. */
  period(col: string, tz: string, f: { from?: string; to?: string }) {
    if (!f.from && !f.to) return;
    const t = this.p(tz);
    if (f.from) this.add(`${col} >= (${this.p(f.from)}::timestamp AT TIME ZONE ${t})`);
    if (f.to) this.add(`${col} < (${this.p(f.to.length === 10 ? nextDay(f.to) : f.to)}::timestamp AT TIME ZONE ${t})`);
  }
  get sql() { return this.parts.length ? `WHERE ${this.parts.join(' AND ')}` : ''; }
}

export const timezone = async () => (await one(pool, `SELECT timezone FROM rest_settings WHERE id = 1`)).timezone as string;

const KIND_SQL = {
  with_passengers: `v.outcome = 'POINTS_AND_CASH'`,
  alone: `v.outcome = 'POINTS'`,
  none: `v.outcome = 'NONE'`,
} as const;

const VISIT_FROM = `FROM visits v JOIN users d ON d.id = v.driver_id JOIN driver_profiles dp ON dp.user_id = v.driver_id
  JOIN users s ON s.id = v.scanner_id LEFT JOIN scanner_devices sd ON sd.id = v.device_id
  LEFT JOIN vehicle_classes vc ON vc.id = v.vehicle_class_id AND vc.member_type = 'driver'
  LEFT JOIN nationalities n ON n.id = v.nationality_id`;

function visitWhere(f: VisitFilter, tz: string) {
  const w = new Where();
  w.period('v.occurred_at', tz, f);
  if (f.driver_id) w.add(`v.driver_id = ${w.p(f.driver_id)}`);
  if (f.scanner_id) w.add(`v.scanner_id = ${w.p(f.scanner_id)}`);
  if (f.branch_id) w.add(`v.branch_id = ${w.p(f.branch_id)}`);
  if (f.vehicle_class_id) w.add(`v.vehicle_class_id = ${w.p(f.vehicle_class_id)}`);
  if (f.nationality_id) w.add(`v.nationality_id = ${w.p(f.nationality_id)}`);
  if (f.kind) w.add(KIND_SQL[f.kind]);
  if (f.member_type === 'companion') w.add(`dp.member_type = ANY(${w.p([...COMPANION_TYPES])})`);
  else if (f.member_type) w.add(`dp.member_type = ${w.p(f.member_type)}`);
  if (f.source) w.add(`v.source = ${w.p(f.source)}`);
  if (f.q) {
    const q = w.p(f.q);
    w.add(`(d.name ILIKE '%' || ${q} || '%' OR dp.plate ILIKE '%' || ${q} || '%' OR d.phone LIKE '%' || ${q} || '%')`);
  }
  return w;
}

export async function listVisits(f: VisitFilter) {
  const w = visitWhere(f, await timezone());
  return many(pool,
    `SELECT v.id, v.occurred_at, v.outcome, v.has_passengers, v.points, v.cash_minor, v.extra_points, v.extra_cash_minor, v.reduced_points, v.reduced_cash_minor, v.source, v.evidence_key IS NOT NULL AS has_evidence, v.manual_id IS NOT NULL AS manual,
       v.driver_id, d.name AS driver_name, dp.member_type, dp.plate, s.name AS scanner_name, sd.name AS device_name, v.branch_id, (SELECT name_ar FROM branches WHERE id = v.branch_id) AS branch_name,
       vc.name_ar AS vehicle, n.name_ar AS nationality
     ${VISIT_FROM} ${w.sql} ORDER BY v.occurred_at DESC LIMIT ${w.p(f.limit)}`, w.params);
}

/** Counts for the same filter, without the row limit. */
export async function visitSummary(f: VisitFilter) {
  const w = visitWhere(f, await timezone());
  const counts = `count(*)::int AS total,
       count(*) FILTER (WHERE v.outcome = 'POINTS_AND_CASH')::int AS with_passengers,
       count(*) FILTER (WHERE v.outcome = 'POINTS')::int AS alone,
       count(*) FILTER (WHERE v.outcome = 'NONE')::int AS no_reward,
       count(DISTINCT v.driver_id)::int AS members,
       COALESCE(SUM(v.points), 0)::bigint AS points, COALESCE(SUM(v.cash_minor), 0)::bigint AS cash_minor`;
  const totals = await one(pool, `SELECT ${counts} ${VISIT_FROM} ${w.sql}`, w.params);
  const byGroup = await many(pool,
    `SELECT v.vehicle_class_id, v.nationality_id, vc.name_ar AS vehicle, n.name_ar AS nationality, dp.member_type, ${counts}
     ${VISIT_FROM} ${w.sql} GROUP BY v.vehicle_class_id, v.nationality_id, vc.name_ar, n.name_ar, dp.member_type
     ORDER BY total DESC, vehicle NULLS LAST, nationality NULLS FIRST`, w.params);
  return { ...totals, by_group: byGroup };
}

const ORDER_FROM = `FROM orders o JOIN users d ON d.id = o.driver_id JOIN users s ON s.id = o.scanner_id
  LEFT JOIN driver_profiles dp ON dp.user_id = o.driver_id`;

function orderWhere(f: OrderFilter, tz: string) {
  const w = new Where();
  w.period('o.occurred_at', tz, f);
  if (f.scanner_id) w.add(`o.scanner_id = ${w.p(f.scanner_id)}`);
  if (f.branch_id) w.add(`o.branch_id = ${w.p(f.branch_id)}`);
  if (f.status) w.add(`o.status = ${w.p(f.status)}`);
  if (f.pay_asset) w.add(`o.pay_asset = ${w.p(f.pay_asset)}`);
  if (f.station === 'kitchen') w.add(`s.station IN ('food','drinks')`);
  else if (f.station) w.add(`s.station = ${w.p(f.station)}`);
  if (f.food === 'extra') w.add(`o.pay_asset = 'FOOD' AND EXISTS (SELECT 1 FROM order_items x WHERE x.order_id = o.id AND x.extra_qty > 0)`);
  if (f.food === 'meal') w.add(`o.pay_asset = 'FOOD' AND NOT EXISTS (SELECT 1 FROM order_items x WHERE x.order_id = o.id AND x.extra_qty > 0)`);
  if (f.item_id) w.add(`EXISTS (SELECT 1 FROM order_items x WHERE x.order_id = o.id AND x.item_id = ${w.p(f.item_id)})`);
  if (f.category) w.add(`EXISTS (SELECT 1 FROM order_items x JOIN catalog_items c ON c.id = x.item_id WHERE x.order_id = o.id AND c.category = ${w.p(f.category)})`);
  if (f.q) {
    const q = w.p(f.q);
    w.add(`(d.name ILIKE '%' || ${q} || '%' OR dp.plate ILIKE '%' || ${q} || '%' OR d.phone LIKE '%' || ${q} || '%' OR o.receipt_no::text = ${q})`);
  }
  return w;
}

export async function listOrders(f: OrderFilter) {
  const w = orderWhere(f, await timezone());
  return many(pool,
    `SELECT o.id, o.created_at, o.occurred_at, o.status, o.pay_asset, o.total, o.source, o.receipt_no, o.driver_id, o.manual_id IS NOT NULL AS manual,
       d.name AS driver_name, s.name AS scanner_name, s.station, o.branch_id, (SELECT name_ar FROM branches WHERE id = o.branch_id) AS branch_name,
       (SELECT string_agg(i.name_snapshot || ' × ' || i.qty, '، ' ORDER BY i.name_snapshot) FROM order_items i WHERE i.order_id = o.id) AS items,
       (SELECT COALESCE(sum(i.extra_qty), 0)::int FROM order_items i WHERE i.order_id = o.id) AS extra_units
     ${ORDER_FROM} ${w.sql} ORDER BY o.occurred_at DESC LIMIT ${w.p(f.limit)}`, w.params);
}

/** How many of each item were sold in the filtered orders. With an item or category filter, only those lines count. */
export async function salesSummary(f: OrderFilter) {
  const w = orderWhere(f, await timezone());
  const totals = await one(pool,
    `SELECT count(*)::int AS orders,
       COALESCE(SUM(o.total) FILTER (WHERE o.pay_asset = 'POINTS'), 0)::bigint AS points,
       COALESCE(SUM(o.total) FILTER (WHERE o.pay_asset = 'EGP'), 0)::bigint AS cash_minor,
       COALESCE(SUM(o.total) FILTER (WHERE o.pay_asset = 'FOOD'), 0)::bigint AS food_units,
       COALESCE(SUM((SELECT sum(x.extra_qty) FROM order_items x WHERE x.order_id = o.id)) FILTER (WHERE o.pay_asset = 'FOOD'), 0)::bigint AS food_extra
     ${ORDER_FROM} ${w.sql}`, w.params);
  // Extras per kitchen cashier: who gives how much above the meal (before the item filter adds its parameters).
  const extras = await many(pool,
    `SELECT o.scanner_id, s.name AS scanner_name, SUM(i.extra_qty)::int AS units, count(DISTINCT o.id)::int AS orders
     ${ORDER_FROM} JOIN order_items i ON i.order_id = o.id
     ${w.sql}${w.sql ? ' AND ' : ' WHERE '}o.pay_asset = 'FOOD' AND i.extra_qty > 0
     GROUP BY o.scanner_id, s.name ORDER BY units DESC`, w.params);
  const line: string[] = [];
  if (f.item_id) line.push(`i.item_id = ${w.p(f.item_id)}`);
  if (f.category) line.push(`c.category = ${w.p(f.category)}`);
  const items = await many(pool,
    `SELECT i.item_id, COALESCE(c.name_ar, max(i.name_snapshot)) AS name, c.category,
       SUM(i.qty)::int AS qty, count(DISTINCT o.id)::int AS orders,
       COALESCE(SUM(i.line_total) FILTER (WHERE o.pay_asset = 'POINTS'), 0)::bigint AS points,
       COALESCE(SUM(i.line_total) FILTER (WHERE o.pay_asset = 'EGP'), 0)::bigint AS cash_minor,
       COALESCE(SUM(i.qty) FILTER (WHERE o.pay_asset = 'FOOD'), 0)::int AS food_units,
       COALESCE(SUM(i.extra_qty) FILTER (WHERE o.pay_asset = 'FOOD'), 0)::int AS food_extra
     ${ORDER_FROM} JOIN order_items i ON i.order_id = o.id LEFT JOIN catalog_items c ON c.id = i.item_id
     ${w.sql}${line.length ? `${w.sql ? ' AND ' : ' WHERE '}${line.join(' AND ')}` : ''}
     GROUP BY i.item_id, c.name_ar, c.category ORDER BY qty DESC, name`, w.params);
  return { ...totals, items, extras };
}

/**
 * Drivers ranked by rewarded arrivals in the period: with a group (any nationality, cash reward) or alone
 * (points only). Visits recorded without a reward are not counted. Companions are not ranked.
 */
export async function driverRank(f: z.infer<typeof rankFilter>) {
  const w = new Where();
  w.add(`dp.member_type = 'driver'`);
  w.add(`v.txn_id IS NOT NULL`);
  w.add(`v.outcome IN ('POINTS', 'POINTS_AND_CASH')`);
  w.period('v.occurred_at', await timezone(), f);
  if (f.branch_id) w.add(`v.branch_id = ${w.p(f.branch_id)}`);
  const sort = f.kind === 'with_passengers' ? 'with_passengers' : 'alone';
  return many(pool,
    `SELECT * FROM (
       SELECT v.driver_id, d.name AS driver_name, dp.plate,
         count(*) FILTER (WHERE v.outcome = 'POINTS_AND_CASH')::int AS with_passengers,
         count(*) FILTER (WHERE v.outcome = 'POINTS')::int AS alone,
         COALESCE(SUM(v.points), 0)::bigint AS points, COALESCE(SUM(v.cash_minor), 0)::bigint AS cash_minor,
         max(v.occurred_at) AS last_visit_at
       FROM visits v JOIN users d ON d.id = v.driver_id JOIN driver_profiles dp ON dp.user_id = v.driver_id
       ${w.sql} GROUP BY v.driver_id, d.name, dp.plate) r
     WHERE ${sort} > 0
     ORDER BY ${sort} DESC, (with_passengers + alone) DESC, last_visit_at DESC
     LIMIT ${w.p(f.limit)}`, w.params);
}

/** "محمد علي حسن" → "محمد ع." : other drivers see only a first name and an initial. */
export function shortName(name: string) {
  const [a, b] = name.trim().split(/\s+/);
  return b ? `${a} ${[...b][0]}.` : (a ?? '');
}

const RANK_TOP = 10;

/**
 * What a driver sees on the home screen: this month's ranking by arrivals with passengers (rewarded, drivers only),
 * the top ten with short names, and the driver's own place even outside the top ten. Equal counts share a place.
 */
/** `driverId` null: the list only, with nobody marked as the asker (their own place is hidden). `branchId`: arrivals there only. */
export async function myGroupRank(driverId: string | null, branchId: string | null = null) {
  const tz = await timezone();
  const rows = await many<{ driver_id: string; name: string; count: number; place: number }>(pool,
    `WITH m AS (SELECT date_trunc('month', now() AT TIME ZONE $1) AS start),
     r AS (
       SELECT v.driver_id, d.name, count(*)::int AS count, max(v.occurred_at) AS last_at
       FROM visits v JOIN users d ON d.id = v.driver_id JOIN driver_profiles dp ON dp.user_id = v.driver_id, m
       WHERE dp.member_type = 'driver' AND v.txn_id IS NOT NULL AND v.outcome = 'POINTS_AND_CASH'
         AND v.occurred_at >= (m.start AT TIME ZONE $1) AND ($2::uuid IS NULL OR v.branch_id = $2)
       GROUP BY v.driver_id, d.name)
     SELECT driver_id, name, count, (rank() OVER (ORDER BY count DESC))::int AS place
     FROM r ORDER BY count DESC, last_at ASC`, [tz, branchId]);
  const mine = rows.find((x) => x.driver_id === driverId);
  const month = (await one(pool, `SELECT to_char(now() AT TIME ZONE $1, 'YYYY-MM') AS m`, [tz])).m as string;
  return {
    month,
    drivers: rows.length,
    top: rows.slice(0, RANK_TOP).map((x) => ({ place: x.place, name: x.driver_id === driverId ? x.name : shortName(x.name), count: x.count, me: x.driver_id === driverId })),
    me: mine ? { place: mine.place, count: mine.count } : null,
  };
}

// ───────── Driver flow: arrivals over time, alone vs with passengers ─────────

export const BUCKETS = ['hour', 'day', 'week', 'month'] as const;
export type Bucket = (typeof BUCKETS)[number];
const MAX_POINTS = 400;
const BUCKET_HOURS: Record<Bucket, number> = { hour: 1, day: 24, week: 168, month: 730 };

export const flowFilter = z.object({
  ...period,
  /** One driver or a group: comma separated ids. Empty = all drivers. */
  driver_ids: z.string().max(40 * 50).optional()
    .transform((s) => (s ? [...new Set(s.split(',').map((x) => x.trim()).filter(Boolean))] : []))
    .pipe(z.array(z.string().uuid()).max(50)),
  bucket: z.enum(['auto', ...BUCKETS]).default('auto'),
  branch_id: z.string().uuid().optional(),
});
export type FlowFilter = z.infer<typeof flowFilter>;

/** The smallest step that keeps the chart readable; a step the owner picked is kept unless it would draw too many columns. */
export function pickBucket(asked: FlowFilter['bucket'], spanHours: number): Bucket {
  const auto: Bucket = spanHours <= 48 ? 'hour' : spanHours <= 92 * 24 ? 'day' : spanHours <= 730 * 24 ? 'week' : 'month';
  let b: Bucket = asked === 'auto' ? auto : asked;
  while (b !== 'month' && spanHours / BUCKET_HOURS[b] > MAX_POINTS) b = BUCKETS[BUCKETS.indexOf(b) + 1]!;
  return b;
}

/**
 * Drivers only (companions do not bring passengers), rewarded arrivals only: «with passengers» = POINTS_AND_CASH,
 * «alone» = POINTS. Visits recorded without a reward are not part of the flow. Times are the rest's local time.
 */
export async function driverFlow(f: FlowFilter) {
  const tz = await timezone();
  const w = new Where();
  const t = w.p(tz);
  w.add(`dp.member_type = 'driver'`);
  w.add(`v.outcome IN ('POINTS', 'POINTS_AND_CASH')`);
  w.period('v.occurred_at', tz, f);
  if (f.driver_ids.length) w.add(`v.driver_id = ANY(${w.p(f.driver_ids)}::uuid[])`);
  if (f.branch_id) w.add(`v.branch_id = ${w.p(f.branch_id)}`);
  const base = `SELECT (v.occurred_at AT TIME ZONE ${t}) AS lt, v.outcome, v.driver_id
    FROM visits v JOIN driver_profiles dp ON dp.user_id = v.driver_id ${w.sql}`;
  const wp = `count(*) FILTER (WHERE outcome = 'POINTS_AND_CASH')::int AS with_passengers, count(*) FILTER (WHERE outcome = 'POINTS')::int AS alone`;

  // Queries that do not draw the time axis use only the filter's own parameters (unused ones make Postgres fail).
  const own = [...w.params];
  // The span drawn: the chosen period (up to now), or from the first to the last arrival.
  const nowLocal = `(now() AT TIME ZONE ${t})`;
  const lo = f.from ? `${w.p(f.from)}::timestamp` : `(SELECT min(lt) FROM base)`;
  const hi = f.to
    ? `LEAST(${w.p(f.to.length === 10 ? nextDay(f.to) : f.to)}::timestamp - interval '1 second', ${nowLocal})`
    : f.from ? nowLocal : `(SELECT max(lt) FROM base)`;
  const span = await one(pool,
    `WITH base AS (${base}) SELECT to_char(${lo}, 'YYYY-MM-DD"T"HH24:MI') AS lo, to_char(${hi}, 'YYYY-MM-DD"T"HH24:MI') AS hi,
       EXTRACT(EPOCH FROM (${hi}) - (${lo})) / 3600 AS hours`, w.params);
  const bucket = pickBucket(f.bucket, Math.max(0, Number(span?.hours ?? 0)));

  const [totals, series, byHour, byWeekday, byDriver] = await Promise.all([
    one(pool, `WITH base AS (${base}) SELECT count(*)::int AS total, ${wp}, count(DISTINCT driver_id)::int AS drivers FROM base`, own),
    span?.lo && span?.hi
      ? many(pool,
        `WITH base AS (${base}),
           g AS (SELECT generate_series(date_trunc('${bucket}', ${lo}), date_trunc('${bucket}', ${hi}), interval '1 ${bucket}') AS t)
         SELECT to_char(g.t, 'YYYY-MM-DD"T"HH24:MI') AS t,
           count(b.lt) FILTER (WHERE b.outcome = 'POINTS_AND_CASH')::int AS with_passengers,
           count(b.lt) FILTER (WHERE b.outcome = 'POINTS')::int AS alone
         FROM g LEFT JOIN base b ON date_trunc('${bucket}', b.lt) = g.t GROUP BY g.t ORDER BY g.t`, w.params)
      : Promise.resolve([]),
    many(pool,
      `WITH base AS (${base}) SELECT h.h AS hour,
         count(b.lt) FILTER (WHERE b.outcome = 'POINTS_AND_CASH')::int AS with_passengers, count(b.lt) FILTER (WHERE b.outcome = 'POINTS')::int AS alone
       FROM generate_series(0, 23) h(h) LEFT JOIN base b ON EXTRACT(HOUR FROM b.lt) = h.h GROUP BY h.h ORDER BY h.h`, own),
    // 0 = Saturday … 6 = Friday (the Egyptian week).
    many(pool,
      `WITH base AS (${base}) SELECT d.d AS day,
         count(b.lt) FILTER (WHERE b.outcome = 'POINTS_AND_CASH')::int AS with_passengers, count(b.lt) FILTER (WHERE b.outcome = 'POINTS')::int AS alone
       FROM generate_series(0, 6) d(d) LEFT JOIN base b ON (EXTRACT(DOW FROM b.lt)::int + 1) % 7 = d.d GROUP BY d.d ORDER BY d.d`, own),
    many(pool,
      `WITH base AS (${base}) SELECT b.driver_id, u.name AS driver_name, dp.plate, count(*)::int AS total, ${wp},
         to_char(max(b.lt), 'YYYY-MM-DD"T"HH24:MI') AS last_at
       FROM base b JOIN users u ON u.id = b.driver_id JOIN driver_profiles dp ON dp.user_id = b.driver_id
       GROUP BY b.driver_id, u.name, dp.plate ORDER BY total DESC, with_passengers DESC, u.name LIMIT 100`, own),
  ]);
  const selected = f.driver_ids.length
    ? await many(pool, `SELECT u.id AS driver_id, u.name AS driver_name, p.plate FROM users u JOIN driver_profiles p ON p.user_id = u.id
        WHERE u.id = ANY($1::uuid[]) ORDER BY u.name`, [f.driver_ids])
    : [];
  return { bucket, from: span?.lo ?? null, to: span?.hi ?? null, totals, series, by_hour: byHour, by_weekday: byWeekday, by_driver: byDriver, selected };
}
