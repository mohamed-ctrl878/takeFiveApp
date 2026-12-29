import { z } from 'zod';
import { many, one, pool } from '../db.js';
import { period, pickBucket, timezone, Where } from './reports.js';

/**
 * What left the kitchen and the cafe: finished items (a bottle of water, a cup of coffee), not raw materials.
 * Every paid order line counts, however it was paid: from the meal (food wallet), extra above the meal, points or cash.
 * A line belongs to the counter of its item's food kind; an item with no food kind to the counter of the cashier who
 * gave it. Lines given at the gate (no food kind) are not part of it. Times are the rest's local time.
 */
export const consumptionFilter = z.object({
  ...period,
  station: z.enum(['food', 'drinks']).optional(),
  item_id: z.string().uuid().optional(),
  scanner_id: z.string().uuid().optional(),
  driver_id: z.string().uuid().optional(),
  branch_id: z.string().uuid().optional(),
  /** meal = from the food wallet (without the extra), extra = above the meal, points / cash = sold. */
  how: z.enum(['meal', 'extra', 'points', 'cash']).optional(),
  q: z.string().trim().max(50).optional().transform((s) => s || undefined),
  bucket: z.enum(['auto', 'hour', 'day', 'week', 'month']).default('auto'),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});
export type ConsumptionFilter = z.infer<typeof consumptionFilter>;

const STATION = `COALESCE(fk.station, CASE WHEN s.station IN ('food','drinks') THEN s.station END)`;
/** Units of a line that match the «how» filter (a FOOD line can hold both meal and extra units). */
const UNITS: Record<NonNullable<ConsumptionFilter['how']> | 'all', string> = {
  all: 'i.qty',
  meal: `CASE WHEN o.pay_asset = 'FOOD' THEN i.qty - i.extra_qty ELSE 0 END`,
  extra: `CASE WHEN o.pay_asset = 'FOOD' THEN i.extra_qty ELSE 0 END`,
  points: `CASE WHEN o.pay_asset = 'POINTS' THEN i.qty ELSE 0 END`,
  cash: `CASE WHEN o.pay_asset = 'EGP' THEN i.qty ELSE 0 END`,
};

export async function consumption(f: ConsumptionFilter) {
  const tz = await timezone();
  const w = new Where();
  const t = w.p(tz);
  w.add(`o.status = 'paid'`);
  w.add(`${STATION} IS NOT NULL`);
  w.period('o.occurred_at', tz, f);
  if (f.station) w.add(`${STATION} = ${w.p(f.station)}`);
  if (f.item_id) w.add(`i.item_id = ${w.p(f.item_id)}`);
  if (f.scanner_id) w.add(`o.scanner_id = ${w.p(f.scanner_id)}`);
  if (f.driver_id) w.add(`o.driver_id = ${w.p(f.driver_id)}`);
  if (f.branch_id) w.add(`o.branch_id = ${w.p(f.branch_id)}`);
  if (f.how) w.add(`(${UNITS[f.how]}) > 0`);
  if (f.q) {
    const q = w.p(f.q);
    w.add(`(d.name ILIKE '%' || ${q} || '%' OR dp.plate ILIKE '%' || ${q} || '%' OR d.phone LIKE '%' || ${q} || '%' OR o.receipt_no::text = ${q})`);
  }
  const units = UNITS[f.how ?? 'all'];
  const base = `SELECT o.id AS order_id, o.occurred_at, (o.occurred_at AT TIME ZONE ${t}) AS lt, o.receipt_no, o.pay_asset,
      o.driver_id, d.name AS person, dp.member_type, dp.plate, o.scanner_id, s.name AS cashier,
      i.item_id, COALESCE(c.name_ar, i.name_snapshot) AS item, ${STATION} AS station,
      (${units})::int AS units,
      (${UNITS.meal})::int AS meal, (${UNITS.extra})::int AS extra, (${UNITS.points})::int AS points, (${UNITS.cash})::int AS cash
    FROM orders o JOIN order_items i ON i.order_id = o.id
      JOIN users d ON d.id = o.driver_id LEFT JOIN driver_profiles dp ON dp.user_id = o.driver_id
      JOIN users s ON s.id = o.scanner_id
      LEFT JOIN catalog_items c ON c.id = i.item_id
      LEFT JOIN food_kinds fk ON fk.id = COALESCE(i.food_kind_id, c.food_kind_id)
    ${w.sql}`;
  // With a «how» filter, the split columns keep only that kind.
  const split = f.how
    ? (['meal', 'extra', 'points', 'cash'] as const).map((k) => `${k === f.how ? `COALESCE(SUM(b.${k}), 0)` : '0'}::int AS ${k}`).join(', ')
    : `COALESCE(SUM(b.meal), 0)::int AS meal, COALESCE(SUM(b.extra), 0)::int AS extra, COALESCE(SUM(b.points), 0)::int AS points, COALESCE(SUM(b.cash), 0)::int AS cash`;
  const own = [...w.params];

  const nowLocal = `(now() AT TIME ZONE ${t})`;
  const lo = f.from ? `${w.p(f.from)}::timestamp` : `(SELECT min(lt) FROM base)`;
  const hi = f.to
    ? `LEAST(${w.p(f.to.length === 10 ? new Date(Date.parse(`${f.to}T00:00:00Z`) + 86400_000).toISOString().slice(0, 10) : f.to)}::timestamp - interval '1 second', ${nowLocal})`
    : f.from ? nowLocal : `(SELECT max(lt) FROM base)`;
  const span = await one(pool,
    `WITH base AS (${base}) SELECT to_char(${lo}, 'YYYY-MM-DD"T"HH24:MI') AS lo, to_char(${hi}, 'YYYY-MM-DD"T"HH24:MI') AS hi,
       EXTRACT(EPOCH FROM (${hi}) - (${lo})) / 3600 AS hours`, w.params);
  const bucket = pickBucket(f.bucket, Math.max(0, Number(span?.hours ?? 0)));

  const [totals, series, byHour, items, cashiers, people, lines] = await Promise.all([
    one(pool,
      `WITH base AS (${base}) SELECT COALESCE(SUM(b.units), 0)::int AS units, count(DISTINCT b.order_id)::int AS orders,
         count(DISTINCT b.driver_id)::int AS people, count(DISTINCT b.item_id)::int AS items, count(DISTINCT b.scanner_id)::int AS cashiers,
         COALESCE(SUM(b.units) FILTER (WHERE b.station = 'food'), 0)::int AS food, COALESCE(SUM(b.units) FILTER (WHERE b.station = 'drinks'), 0)::int AS drinks,
         ${split} FROM base b`, own),
    span?.lo && span?.hi && Number(span.hours) >= 0
      ? many(pool,
        `WITH base AS (${base}),
           g AS (SELECT generate_series(date_trunc('${bucket}', ${lo}), date_trunc('${bucket}', ${hi}), interval '1 ${bucket}') AS t)
         SELECT to_char(g.t, 'YYYY-MM-DD"T"HH24:MI') AS t,
           COALESCE(SUM(b.units) FILTER (WHERE b.station = 'food'), 0)::int AS food,
           COALESCE(SUM(b.units) FILTER (WHERE b.station = 'drinks'), 0)::int AS drinks
         FROM g LEFT JOIN base b ON date_trunc('${bucket}', b.lt) = g.t GROUP BY g.t ORDER BY g.t`, w.params)
      : Promise.resolve([]),
    many(pool,
      `WITH base AS (${base}) SELECT h.h AS hour,
         COALESCE(SUM(b.units) FILTER (WHERE b.station = 'food'), 0)::int AS food, COALESCE(SUM(b.units) FILTER (WHERE b.station = 'drinks'), 0)::int AS drinks
       FROM generate_series(0, 23) h(h) LEFT JOIN base b ON EXTRACT(HOUR FROM b.lt) = h.h GROUP BY h.h ORDER BY h.h`, own),
    many(pool,
      `WITH base AS (${base}) SELECT b.item_id, max(b.item) AS name, b.station, SUM(b.units)::int AS units, ${split},
         count(DISTINCT b.driver_id)::int AS people, count(DISTINCT b.order_id)::int AS orders, to_char(max(b.lt), 'YYYY-MM-DD"T"HH24:MI') AS last_at
       FROM base b GROUP BY b.item_id, b.station HAVING SUM(b.units) > 0 ORDER BY units DESC, name`, own),
    many(pool,
      `WITH base AS (${base}) SELECT b.scanner_id, max(b.cashier) AS name, SUM(b.units)::int AS units, ${split},
         COALESCE(SUM(b.units) FILTER (WHERE b.station = 'food'), 0)::int AS food, COALESCE(SUM(b.units) FILTER (WHERE b.station = 'drinks'), 0)::int AS drinks,
         count(DISTINCT b.order_id)::int AS orders, count(DISTINCT b.driver_id)::int AS people, to_char(max(b.lt), 'YYYY-MM-DD"T"HH24:MI') AS last_at
       FROM base b GROUP BY b.scanner_id HAVING SUM(b.units) > 0 ORDER BY units DESC, name`, own),
    many(pool,
      `WITH base AS (${base}), per AS (
         SELECT b.driver_id, b.item, SUM(b.units)::int AS n FROM base b GROUP BY b.driver_id, b.item HAVING SUM(b.units) > 0)
       SELECT b.driver_id, max(b.person) AS name, max(b.member_type) AS member_type, max(b.plate) AS plate, SUM(b.units)::int AS units,
         count(DISTINCT b.order_id)::int AS orders, COALESCE(SUM(b.extra), 0)::int AS extra, to_char(max(b.lt), 'YYYY-MM-DD"T"HH24:MI') AS last_at,
         (SELECT string_agg(p.item || ' × ' || p.n, '، ' ORDER BY p.n DESC, p.item) FROM per p WHERE p.driver_id = b.driver_id) AS items
       FROM base b GROUP BY b.driver_id HAVING SUM(b.units) > 0 ORDER BY units DESC, name LIMIT 100`, own),
    many(pool,
      `WITH base AS (${base}) SELECT b.order_id, b.occurred_at AS at, b.receipt_no, b.item_id, b.item, b.station, b.units,
         b.meal, b.extra, b.points, b.cash, b.driver_id, b.person, b.member_type, b.plate, b.scanner_id, b.cashier
       FROM base b WHERE b.units > 0 ORDER BY b.occurred_at DESC, b.item LIMIT ${Number(f.limit)}`, own),
  ]);
  return { bucket, from: span?.lo ?? null, to: span?.hi ?? null, totals, series, by_hour: byHour, items, cashiers, people, lines };
}
