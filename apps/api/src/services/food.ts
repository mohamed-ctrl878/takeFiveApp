import { DomainError } from '@tf/domain';
import { CommitThenThrow, many, one, type Db } from '../db.js';
import { audit, type AuditActor } from './audit.js';
import { notifyUser, type RealtimeEvent } from './notify.js';
import { getRest, restFor } from './settings.js';
import { assertReason } from './reasons.js';
import { branchSet } from '../ledger/ledger.js';

/**
 * Food wallet (migration 012). A visit gives units per kind (sandwich, water, hot drink...) from the visit's vehicle or
 * companion type. They live in lots that end after `foodValidHours`; the kitchen hands them out from the lot that ends first.
 * Every change is a row in food_entries, so for every lot: remaining = sum of its entries (checked by reconcile).
 * A place worker (migration 018) has no visits: each work day gives the allowance of the worker row instead (ensureWorkerDay).
 */

export interface FoodGrant { kind_id: string; name_ar: string; qty: number }

/** What one visit with this vehicle or companion row gives (active kinds only). */
/** The visit meal of a vehicle or companion type in a branch: the branch's own list where it set one, else the shared one. */
export async function allowanceFor(c: Db, vehicleClassId: string, at: string | null = null): Promise<FoodGrant[]> {
  const own = at ? await one(c, `SELECT items FROM branch_meals WHERE branch_id = $1 AND vehicle_class_id = $2`, [at, vehicleClassId]) : null;
  if (own) {
    return many(c,
      `SELECT k.id AS kind_id, k.name_ar, (x->>'qty')::int AS qty FROM jsonb_array_elements($1::jsonb) x JOIN food_kinds k ON k.id = (x->>'food_kind_id')::uuid
       WHERE k.active ORDER BY k.sort, k.name_ar`, [JSON.stringify(own.items)]);
  }
  return many(c,
    `SELECT k.id AS kind_id, k.name_ar, a.qty FROM vehicle_food_allowances a JOIN food_kinds k ON k.id = a.food_kind_id
     WHERE a.vehicle_class_id = $1 AND k.active ORDER BY k.sort, k.name_ar`, [vehicleClassId]);
}

export const foodText = (g: { name_ar: string; qty: number }[]) => g.map((x) => `${x.name_ar} ${x.qty}`).join('، ');

/** Called by grantReward inside its transaction, after the visit row exists. */
/** `branchId`: the visit's branch; the meal is received there only. */
export async function grantFood(c: Db, a: { driverId: string; visitId: string; occurredAt: Date; grants: FoodGrant[]; actor: AuditActor; deviceId: string | null; branchId: string }) {
  if (!a.grants.length) return;
  const { settings } = await getRest(c, a.branchId);
  const expiresAt = new Date(a.occurredAt.getTime() + settings.foodValidHours * 3600_000);
  const over = expiresAt <= new Date(); // synced after its time: recorded, then closed at once
  for (const g of a.grants) {
    const lot = await one(c,
      `INSERT INTO food_lots (user_id, kind_id, visit_id, qty, remaining, expires_at, closed_at, branches) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::uuid[]) RETURNING id`,
      [a.driverId, g.kind_id, a.visitId, g.qty, over ? 0 : g.qty, expiresAt, over ? new Date() : null, branchSet([a.branchId])]);
    await entry(c, { userId: a.driverId, kindId: g.kind_id, lotId: lot.id, qty: g.qty, reason: 'grant', visitId: a.visitId, actorId: a.actor.userId, deviceId: a.deviceId });
    if (over) await entry(c, { userId: a.driverId, kindId: g.kind_id, lotId: lot.id, qty: -g.qty, reason: 'expire', visitId: a.visitId });
  }
  await c.query(`UPDATE visits SET food_units = $2, food = $3 WHERE id = $1`,
    [a.visitId, a.grants.reduce((s, g) => s + g.qty, 0), JSON.stringify(a.grants)]);
}

/**
 * Place worker: gives today's allowance once per work day, on first use (the counter's scan, the app's food card).
 * The day starts at settings.workerDayStartHour, rest's time, and the lots end when the next one starts.
 * Nothing for anyone else, or for an account that is not approved and active. Safe to call twice: one lot per kind and day.
 */
export async function ensureWorkerDay(c: Db, userId: string): Promise<void> {
  const p = await one(c,
    `SELECT p.member_type, p.vehicle_class_id FROM driver_profiles p JOIN users u ON u.id = p.user_id
     WHERE p.user_id = $1 AND p.member_type = 'worker' AND p.verification_status = 'approved' AND u.status = 'active'`, [userId]);
  if (!p) return;
  const { settings, timezone } = await getRest(c);
  const made = await many(c,
    `WITH d AS (SELECT ((now() AT TIME ZONE $3) - make_interval(hours => $4))::date AS day)
     INSERT INTO food_lots (user_id, kind_id, qty, remaining, expires_at, work_day)
     SELECT $1, a.food_kind_id, a.qty, a.qty, ((d.day + 1) + make_interval(hours => $4)) AT TIME ZONE $3, d.day
     FROM vehicle_food_allowances a JOIN food_kinds k ON k.id = a.food_kind_id AND k.active CROSS JOIN d
     WHERE a.vehicle_class_id = $2
     ON CONFLICT (user_id, kind_id, work_day) WHERE work_day IS NOT NULL DO NOTHING
     RETURNING id, kind_id, qty`, [userId, p.vehicle_class_id, timezone, settings.workerDayStartHour]);
  for (const l of made) await entry(c, { userId, kindId: l.kind_id, lotId: l.id, qty: l.qty, reason: 'grant', note: 'daily' });
}

async function entry(c: Db, e: {
  userId: string; kindId: string; lotId?: string | null; qty: number; reason: 'grant' | 'redeem' | 'extra' | 'expire' | 'adjust' | 'bonus';
  visitId?: string; orderId?: string; requestId?: string; note?: string; actorId?: string; deviceId?: string | null;
}) {
  await c.query(
    `INSERT INTO food_entries (user_id, kind_id, lot_id, qty, reason, visit_id, order_id, request_id, note, actor_id, device_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [e.userId, e.kindId, e.lotId ?? null, e.qty, e.reason, e.visitId ?? null, e.orderId ?? null, e.requestId ?? null,
     e.note ?? null, e.actorId ?? null, e.deviceId ?? null]);
}

/** The visit whose food is still valid (the latest one, at branch `at` when given), if any. */
async function currentVisit(c: Db, userId: string, at?: string | null) {
  return one(c,
    `SELECT v.id, v.occurred_at, max(l.expires_at) AS valid_until FROM food_lots l JOIN visits v ON v.id = l.visit_id
     WHERE l.user_id = $1 AND l.expires_at > now() AND ($2::uuid IS NULL OR v.branch_id = $2)
     GROUP BY v.id, v.occurred_at ORDER BY v.occurred_at DESC LIMIT 1`, [userId, at ?? null]);
}

/** Lots (alias l) that can be received at branch $n (null = anywhere). */
const LOT_AT = (n: number) => `(l.branches = '{}' OR $${n}::uuid IS NULL OR $${n}::uuid = ANY(l.branches))`;

export interface FoodKindView {
  id: string; code: string; name_ar: string; station: 'food' | 'drinks'; available: number; expires_at: string | null; extra_max: number; extra_used: number;
  items: { id: string; name_ar: string }[];
}
export interface FoodWallet { visit_at: string | null; valid_until: string | null; kinds: FoodKindView[] }

/**
 * Balance per kind (only units not yet ended), and the extras already given on the current visit.
 * With a counter ('food' or 'drinks'): only the kinds that counter hands out. With `at`: only what can be received in that branch.
 */
export async function foodWallet(c: Db, userId: string, station?: 'food' | 'drinks', at?: string | null): Promise<FoodWallet> {
  const visit = await currentVisit(c, userId, at);
  const rows = await many(c,
    `SELECT k.id, k.code, k.name_ar, k.extra_max, k.station,
       COALESCE((SELECT sum(remaining) FROM food_lots l WHERE l.user_id = $1 AND l.kind_id = k.id AND l.closed_at IS NULL AND l.expires_at > now() AND ${LOT_AT(4)}), 0)::int AS available,
       (SELECT NULLIF(min(expires_at), 'infinity') FROM food_lots l WHERE l.user_id = $1 AND l.kind_id = k.id AND l.remaining > 0 AND l.closed_at IS NULL AND l.expires_at > now() AND ${LOT_AT(4)}) AS expires_at,
       COALESCE((SELECT -sum(e.qty) FROM food_entries e WHERE e.user_id = $1 AND e.kind_id = k.id AND e.reason = 'extra' AND e.created_at >= $2), 0)::int AS extra_used,
       COALESCE((SELECT json_agg(json_build_object('id', i.id, 'name_ar', i.name_ar) ORDER BY i.name_ar) FROM catalog_items i WHERE i.food_kind_id = k.id AND i.active
         AND ($4::uuid IS NULL OR i.branch_ids = '{}' OR $4::uuid = ANY(i.branch_ids))), '[]') AS items
     FROM food_kinds k WHERE k.active AND ($3::text IS NULL OR k.station = $3) ORDER BY k.sort, k.name_ar`,
    [userId, visit?.occurred_at ?? new Date(), station ?? null, at ?? null]);
  // A place worker has no visit: the day's lots end together.
  const ends = rows.filter((k) => k.expires_at).map((k) => new Date(k.expires_at).getTime());
  const dayEnd = ends.length ? new Date(Math.max(...ends)) : null;
  return { visit_at: visit?.occurred_at ?? null, valid_until: visit?.valid_until ?? dayEnd, kinds: rows as FoodKindView[] };
}

/** Units of extra this kitchen cashier still may give today (rest's day). */
export async function cashierExtraLeft(c: Db, scannerId: string): Promise<number> {
  const { settings, timezone } = await restFor(c, scannerId);
  const r = await one(c,
    `SELECT COALESCE(-sum(e.qty), 0)::int AS n FROM food_entries e
     WHERE e.reason = 'extra' AND e.request_id IS NULL AND e.actor_id = $1 AND (e.created_at AT TIME ZONE $2)::date = (now() AT TIME ZONE $2)::date`,
    [scannerId, timezone]);
  return Math.max(0, settings.kitchenDailyExtraCap - r.n);
}

export interface FoodLineInput { itemId: string; qty: number }

interface Planned {
  kinds: Map<string, { name_ar: string; need: number; fromBalance: number; extra: number; extraMax: number; extraUsed: number }>;
  lines: { itemId: string; name: string; kindId: string; qty: number; extra: number }[];
  extra: number;
}

/** Splits the order per kind into "from the balance" and "extra". Locks the person's open lots. A counter hands out only its own kinds. */
async function plan(c: Db, driverId: string, input: FoodLineInput[], station: 'food' | 'drinks' | undefined, at: string | null): Promise<Planned> {
  const ids = [...new Set(input.map((l) => l.itemId))];
  if (ids.length !== input.length) throw new DomainError('VALIDATION_FAILED', 'Each item once', { field: 'lines' });
  const items = await many(c,
    `SELECT i.id, i.name_ar, i.active AND ($2::uuid IS NULL OR i.branch_ids = '{}' OR $2::uuid = ANY(i.branch_ids)) AS active,
       i.food_kind_id, k.name_ar AS kind_name, k.active AS kind_active, k.extra_max, k.station
     FROM catalog_items i LEFT JOIN food_kinds k ON k.id = i.food_kind_id WHERE i.id = ANY($1::uuid[])`, [ids, at]);
  await c.query(`SELECT id FROM food_lots WHERE user_id = $1 AND closed_at IS NULL AND remaining > 0 ORDER BY id FOR UPDATE`, [driverId]);
  const wallet = await foodWallet(c, driverId, undefined, at);
  const kinds: Planned['kinds'] = new Map();
  const lines: Planned['lines'] = [];
  for (const l of input) {
    const it = items.find((x) => x.id === l.itemId);
    if (!it || !it.active || !it.food_kind_id || !it.kind_active) throw new DomainError('ITEM_UNAVAILABLE', 'Item is not handed out from the food wallet', { item_id: l.itemId });
    if (station && it.station !== station) throw new DomainError('ITEM_UNAVAILABLE', 'Item is handed out at the other counter', { item_id: l.itemId, station: it.station });
    const w = wallet.kinds.find((k) => k.id === it.food_kind_id);
    const k = kinds.get(it.food_kind_id) ?? { name_ar: it.kind_name, need: 0, fromBalance: 0, extra: 0, extraMax: it.extra_max, extraUsed: w?.extra_used ?? 0 };
    // The balance covers the first units of the kind, in the order the cashier added them; the rest is extra.
    const left = Math.max(0, (w?.available ?? 0) - k.fromBalance);
    const fromBalance = Math.min(left, l.qty);
    k.need += l.qty; k.fromBalance += fromBalance; k.extra += l.qty - fromBalance;
    kinds.set(it.food_kind_id, k);
    lines.push({ itemId: it.id, name: it.name_ar, kindId: it.food_kind_id, qty: l.qty, extra: l.qty - fromBalance });
  }
  return { kinds, lines, extra: [...kinds.values()].reduce((s, k) => s + k.extra, 0) };
}

/** Hands the units over: consumes lots (ending first), records extras, writes a FOOD order with a receipt number. */
async function apply(c: Db, a: {
  driverId: string; scannerId: string; deviceId: string | null; clientEventId: string; p: Planned; reason?: string;
  requestId?: string; actor: AuditActor; source: 'online' | 'admin'; at: string | null;
}) {
  const total = a.p.lines.reduce((s, l) => s + l.qty, 0);
  const o = await one(c,
    `INSERT INTO orders (driver_id, scanner_id, device_id, pay_asset, total, status, source, client_event_id, occurred_at, confirmed_at, manual_id)
     VALUES ($1,$2,$3,'FOOD',$4,'paid',$5,$6,now(),now(),$7) RETURNING id`,
    [a.driverId, a.scannerId, a.deviceId, total, a.source, a.clientEventId, a.actor.manualId ?? null]);
  for (const l of a.p.lines) {
    await c.query(
      `INSERT INTO order_items (order_id, item_id, name_snapshot, qty, unit_price, line_total, extra_qty, food_kind_id) VALUES ($1,$2,$3,$4,0,$5,$6,$7)`,
      [o.id, l.itemId, l.name, l.qty, l.qty, l.extra, l.kindId]);
  }
  for (const [kindId, k] of a.p.kinds) {
    let need = k.fromBalance;
    const lots = await many(c,
      `SELECT id, remaining FROM food_lots l WHERE user_id = $1 AND kind_id = $2 AND closed_at IS NULL AND remaining > 0 AND expires_at > now() AND ${LOT_AT(3)}
       ORDER BY expires_at, cardinality(branches) = 0, cardinality(branches), id`, [a.driverId, kindId, a.at]);
    for (const lot of lots) {
      if (!need) break;
      const take = Math.min(need, lot.remaining);
      await c.query(`UPDATE food_lots SET remaining = remaining - $2 WHERE id = $1`, [lot.id, take]);
      await entry(c, { userId: a.driverId, kindId, lotId: lot.id, qty: -take, reason: 'redeem', orderId: o.id, requestId: a.requestId, actorId: a.actor.userId, deviceId: a.deviceId });
      need -= take;
    }
    if (need) throw new DomainError('FOOD_INSUFFICIENT', 'The food balance changed', { kind: k.name_ar }); // a lot ended in between
    if (k.extra) {
      await entry(c, { userId: a.driverId, kindId, qty: -k.extra, reason: 'extra', orderId: o.id, requestId: a.requestId, note: a.reason, actorId: a.actor.userId, deviceId: a.deviceId });
    }
  }
  await audit(c, a.actor, a.p.extra ? 'food.extra' : 'food.redeem', 'order', o.id, {
    driver_id: a.driverId, scanner_id: a.scannerId, request_id: a.requestId,
    lines: a.p.lines.map((l) => ({ item_id: l.itemId, qty: l.qty, extra: l.extra })), reason: a.reason,
  });
  const text = a.p.lines.map((l) => `${l.name} × ${l.qty}`).join('، ');
  await notifyUser(c, a.driverId, 'food', 'تم صرف وجبتك', text, { order_id: o.id });
  return o.id as string;
}

/**
 * Kitchen: hands out food after a scan. Units above the balance are "extra": they need `allowExtra`, a reason,
 * a visit whose food is still valid, and stay within the kind's extra_max for this visit and the cashier's daily cap.
 */
export async function redeemFood(c: Db, a: {
  driverId: string; scannerId: string; deviceId: string | null; lines: FoodLineInput[]; allowExtra: boolean; reason?: string;
  clientEventId: string; actor: AuditActor; station?: 'food' | 'drinks'; /** The cashier's branch. */ at: string | null;
}): Promise<{ orderId: string; replayed: boolean; realtime: RealtimeEvent[] }> {
  const ex = await one(c, `SELECT id, driver_id FROM orders WHERE client_event_id = $1`, [a.clientEventId]);
  if (ex) {
    if (ex.driver_id !== a.driverId) throw new DomainError('CONFLICT', 'This was already handed to another person');
    return { orderId: ex.id, replayed: true, realtime: [] };
  }
  const p = await plan(c, a.driverId, a.lines, a.station, a.at);
  if (p.extra) {
    const short = [...p.kinds.values()].filter((k) => k.extra).map((k) => ({ kind: k.name_ar, extra: k.extra }));
    // A place worker's extra is never given at the counter: the cashier asks the administration (requestExtra).
    if (await isPlaceWorker(c, a.driverId)) throw new DomainError('WORKER_DAILY_DONE', 'The worker\'s allowance for today does not cover this', { short });
    if (!a.allowExtra) throw new DomainError('FOOD_INSUFFICIENT', 'Not enough food balance', { short });
    if (!a.reason?.trim()) throw new DomainError('VALIDATION_FAILED', 'A reason is required for extra food', { field: 'reason' });
    a = { ...a, reason: await assertReason(c, 'food_extra', a.reason) };
    if (!(await currentVisit(c, a.driverId, a.at))) throw new DomainError('FOOD_NO_VISIT', 'Extras need a visit whose food is still valid');
    const over = [...p.kinds.values()].filter((k) => k.extraUsed + k.extra > k.extraMax)
      .map((k) => ({ kind: k.name_ar, allowed: Math.max(0, k.extraMax - k.extraUsed), asked: k.extra }));
    if (over.length) throw new DomainError('FOOD_EXTRA_LIMIT', 'Above the extra allowed for this visit', { over });
    const left = await cashierExtraLeft(c, a.scannerId);
    if (p.extra > left) throw new DomainError('FOOD_EXTRA_LIMIT', 'Above the cashier daily extra limit', { cashier_left: left, asked: p.extra });
  }
  const orderId = await apply(c, { ...a, p, reason: a.reason?.trim(), source: 'online' });
  return { orderId, replayed: false, realtime: [] };
}

const isPlaceWorker = async (c: Db, userId: string) =>
  !!(await one(c, `SELECT 1 FROM driver_profiles WHERE user_id = $1 AND member_type = 'worker'`, [userId]));

/** Above the limits: the cashier asks the administration; approval hands it out as an order in the cashier's name. */
export async function requestExtra(c: Db, a: {
  clientKey: string; driverId: string; scannerId: string; deviceId: string | null; lines: FoodLineInput[]; reason: string; actor: AuditActor;
  station?: 'food' | 'drinks'; at: string | null;
}) {
  const ex = await one(c, `SELECT * FROM food_extra_requests WHERE client_key = $1`, [a.clientKey]);
  if (ex) return ex;
  const p = await plan(c, a.driverId, a.lines, a.station, a.at);
  if (!p.extra) throw new DomainError('VALIDATION_FAILED', 'The balance covers this order: hand it out directly');
  a = { ...a, reason: await assertReason(c, 'food_extra', a.reason) };
  const { settings } = await restFor(c, a.scannerId);
  const r = await one(c,
    `INSERT INTO food_extra_requests (client_key, driver_id, scanner_id, device_id, lines, reason, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6, now() + make_interval(hours => $7)) RETURNING *`,
    [a.clientKey, a.driverId, a.scannerId, a.deviceId, JSON.stringify(a.lines.map((l) => ({ item_id: l.itemId, qty: l.qty }))), a.reason.trim(), settings.foodValidHours]);
  await audit(c, a.actor, 'food_extra.request', 'food_extra_request', r.id, { driver_id: a.driverId, lines: r.lines, reason: r.reason });
  const who = await one(c, `SELECT (SELECT name FROM users WHERE id = $1) AS driver, (SELECT name FROM users WHERE id = $2) AS cashier`, [a.driverId, a.scannerId]);
  const text = p.lines.map((l) => `${l.name} × ${l.qty}`).join('، ');
  const { rows: admins } = await c.query(`SELECT id FROM users WHERE role IN ('owner','admin') AND status = 'active'`);
  for (const ad of admins) {
    await notifyUser(c, ad.id, 'food_extra.pending', 'طلب طعام إضافي', `${who.cashier} لـ ${who.driver}: ${text}. السبب: ${r.reason}`, { food_extra_request_id: r.id });
  }
  return r;
}

export async function decideExtra(c: Db, a: { id: string; approve: boolean; reason?: string; actor: AuditActor }) {
  const r = await one(c, `SELECT * FROM food_extra_requests WHERE id = $1 FOR UPDATE`, [a.id]);
  if (!r) throw new DomainError('NOT_FOUND');
  if (r.status !== 'pending') throw new DomainError('INVALID_STATE', `Request is ${r.status}`);
  if (new Date(r.expires_at) <= new Date()) {
    await c.query(`UPDATE food_extra_requests SET status = 'expired' WHERE id = $1`, [r.id]);
    throw new CommitThenThrow(new DomainError('INVALID_STATE', 'Request expired')); // keep the mark: the worker may not have passed yet
  }
  const lines: FoodLineInput[] = r.lines.map((l: any) => ({ itemId: l.item_id, qty: l.qty }));
  let orderId: string | null = null;
  if (a.approve) {
    const p = await plan(c, r.driver_id, lines, undefined, r.branch_id);
    orderId = await apply(c, {
      driverId: r.driver_id, scannerId: r.scanner_id, deviceId: r.device_id, clientEventId: r.client_key, p, reason: r.reason,
      requestId: r.id, actor: a.actor, source: 'admin', at: r.branch_id,
    });
  }
  const after = await one(c,
    `UPDATE food_extra_requests SET status = $2, decided_by = $3, decided_at = now(), reject_reason = $4, order_id = $5 WHERE id = $1 RETURNING *`,
    [r.id, a.approve ? 'approved' : 'rejected', a.actor.userId, a.approve ? null : a.reason?.trim() || null, orderId]);
  await audit(c, a.actor, a.approve ? 'food_extra.approve' : 'food_extra.reject', 'food_extra_request', r.id, { order_id: orderId, reason: a.reason });
  const who = await one(c, `SELECT name FROM users WHERE id = $1`, [r.driver_id]);
  const items = await many(c, `SELECT id, name_ar FROM catalog_items WHERE id = ANY($1::uuid[])`, [lines.map((l) => l.itemId)]);
  const text = lines.map((l) => `${items.find((i) => i.id === l.itemId)?.name_ar ?? '—'} × ${l.qty}`).join('، ');
  await notifyUser(c, r.scanner_id, `food_extra.${a.approve ? 'approved' : 'rejected'}`,
    a.approve ? `وافقت الإدارة: سلّم ${who.name}` : 'رفضت الإدارة طلب الطعام الإضافي',
    `${text}${a.approve ? '' : a.reason ? `. السبب: ${a.reason}` : ''}`, { food_extra_request_id: r.id, order_id: orderId });
  return after;
}

/** A bonus of food: a lot of its own that never ends, received at the counter like the visit meal. */
export async function giveFoodBonus(c: Db, a: { userId: string; kindId: string; qty: number; note: string; actorId?: string; branches?: string[] }): Promise<{ lotId: string }> {
  const lot = await one(c,
    `INSERT INTO food_lots (user_id, kind_id, qty, remaining, expires_at, branches) VALUES ($1,$2,$3,$3, 'infinity', $4::uuid[]) RETURNING id`,
    [a.userId, a.kindId, a.qty, branchSet(a.branches)]);
  await entry(c, { userId: a.userId, kindId: a.kindId, lotId: lot.id, qty: a.qty, reason: 'bonus', note: a.note, actorId: a.actorId });
  return { lotId: lot.id };
}

/** Owner/admin correction: + adds a lot valid for foodValidHours in `branches` (none = every branch), − takes from open lots. */
export async function adjustFood(c: Db, a: { driverId: string; kindId: string; qty: number; reason: string; actor: AuditActor; branches?: string[] }) {
  const k = await one(c, `SELECT id, name_ar FROM food_kinds WHERE id = $1`, [a.kindId]);
  if (!k) throw new DomainError('NOT_FOUND');
  await c.query(`SELECT id FROM food_lots WHERE user_id = $1 AND closed_at IS NULL ORDER BY id FOR UPDATE`, [a.driverId]);
  if (a.qty > 0) {
    const { settings } = await getRest(c, a.branches?.length === 1 ? a.branches[0] : null);
    const lot = await one(c,
      `INSERT INTO food_lots (user_id, kind_id, qty, remaining, expires_at, branches) VALUES ($1,$2,$3,$3, now() + make_interval(hours => $4), $5::uuid[]) RETURNING id`,
      [a.driverId, a.kindId, a.qty, settings.foodValidHours, branchSet(a.branches)]);
    await entry(c, { userId: a.driverId, kindId: a.kindId, lotId: lot.id, qty: a.qty, reason: 'adjust', note: a.reason, actorId: a.actor.userId });
  } else {
    let need = -a.qty;
    const lots = await many(c, `SELECT id, remaining FROM food_lots WHERE user_id = $1 AND kind_id = $2 AND closed_at IS NULL AND remaining > 0 AND expires_at > now() ORDER BY expires_at, id`, [a.driverId, a.kindId]);
    if (lots.reduce((s, l) => s + l.remaining, 0) < need) throw new DomainError('FOOD_INSUFFICIENT', 'Not that much to remove');
    for (const lot of lots) {
      if (!need) break;
      const take = Math.min(need, lot.remaining);
      await c.query(`UPDATE food_lots SET remaining = remaining - $2 WHERE id = $1`, [lot.id, take]);
      await entry(c, { userId: a.driverId, kindId: a.kindId, lotId: lot.id, qty: -take, reason: 'adjust', note: a.reason, actorId: a.actor.userId });
      need -= take;
    }
  }
  await audit(c, a.actor, 'food.adjust', 'user', a.driverId, { kind_id: a.kindId, qty: a.qty, reason: a.reason, ...(a.qty > 0 && a.branches?.length ? { branch_ids: branchSet(a.branches) } : {}) });
  await notifyUser(c, a.driverId, 'food', a.qty > 0 ? 'أضافت الإدارة إلى وجبتك' : 'عدّلت الإدارة وجبتك', `${k.name_ar} ${a.qty > 0 ? '+' : ''}${a.qty}. ${a.reason}`, {});
}

/** Worker: closes ended lots (recording what was not eaten) and ends pending extra requests. */
export async function expireFood(c: Db): Promise<number> {
  const ended = await many(c,
    `UPDATE food_lots l SET remaining = 0, closed_at = now()
     FROM (SELECT id, remaining FROM food_lots WHERE closed_at IS NULL AND expires_at <= now() ORDER BY id LIMIT 500 FOR UPDATE SKIP LOCKED) o
     WHERE l.id = o.id RETURNING l.id, l.user_id, l.kind_id, l.visit_id, o.remaining AS was`);
  for (const l of ended) {
    if (l.was > 0) await entry(c, { userId: l.user_id, kindId: l.kind_id, lotId: l.id, qty: -l.was, reason: 'expire', visitId: l.visit_id ?? undefined });
  }
  await c.query(`UPDATE food_extra_requests SET status = 'expired' WHERE status = 'pending' AND expires_at <= now()`);
  return ended.length;
}

/** Movements for the driver app and the admin's driver page. */
export async function foodHistory(c: Db, userId: string, limit = 50) {
  return many(c,
    `SELECT e.id, e.qty, e.reason, e.note, e.created_at, k.name_ar AS kind, o.receipt_no
     FROM food_entries e JOIN food_kinds k ON k.id = e.kind_id LEFT JOIN orders o ON o.id = e.order_id
     WHERE e.user_id = $1 ORDER BY e.id DESC LIMIT $2`, [userId, limit]);
}
