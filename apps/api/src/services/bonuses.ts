import { COMPANION_TYPES, DomainError } from '@tf/domain';
import { many, one, type Db } from '../db.js';
import { post } from '../ledger/ledger.js';
import { audit, type AuditActor } from './audit.js';
import { giveFoodBonus } from './food.js';
import { notifyUser } from './notify.js';
import { getRest } from './settings.js';
import { assertBranches } from './branches.js';

/**
 * Bonuses from the administration: points, cash or food (N of a food kind, never ending) to one person or a group, once or every N days / weeks / months.
 * The worker pays what is due (runDueBonuses); a bonus that starts now is paid at once when it is created.
 * Each run pays each person once (ledger key per run and person), so a retried run never pays twice.
 * When the worker was down over several due times, it pays once and moves on to the next future time.
 */

/** FOOD: `amount` is the number of the food kind per person. */
type Asset = 'POINTS' | 'EGP' | 'FOOD';
export type BonusTarget = 'drivers' | 'types' | 'list' | 'top';
export type BonusUnit = 'day' | 'week' | 'month';

export interface BonusInput {
  title: string; asset: Asset; amount: number; target: BonusTarget;
  member_types?: string[]; driver_ids?: string[]; top_n?: number | null;
  only_visited?: boolean; every_n?: number | null; every_unit?: BonusUnit | null;
  starts_at?: Date | null; ends_at?: Date | null;
  /** FOOD only: which kind. Food from a bonus never ends (`food_valid_hours` is accepted from older screens and ignored). */
  food_kind_id?: string | null; food_valid_hours?: number | null;
  /** Where it can be used (none = every branch). */
  branch_ids?: string[];
}

const amountText = (asset: Asset, n: number) => (asset === 'POINTS' ? `${n} نقطة` : `${(n / 100).toFixed(2)} ج.م`);
const COMPANIONS = new Set<string>(COMPANION_TYPES);

/** The time `n` units after `t`, in the rest's calendar (a month later is the same day of the month). */
async function shift(c: Db, t: Date, n: number, unit: BonusUnit, tz: string): Promise<Date> {
  const r = await one(c, `SELECT (($1::timestamptz AT TIME ZONE $4) + make_interval(days => $2, weeks => $3, months => $5)) AT TIME ZONE $4 AS t`,
    [t, unit === 'day' ? n : 0, unit === 'week' ? n : 0, tz, unit === 'month' ? n : 0]);
  return r.t;
}

/**
 * The first due time after `after`, counted from the bonus's first time (`anchor`): anchor + k periods.
 * Counting from the anchor, not from the last run, keeps a monthly bonus on its day: the 31st is paid on the last day
 * of a shorter month and goes back to the 31st after it (counting from the last run it would stay on the 28th forever).
 */
async function nextDue(c: Db, anchor: Date, n: number, unit: BonusUnit, tz: string, after: Date): Promise<Date | null> {
  const r = await one(c,
    `SELECT t FROM (SELECT (($1::timestamptz AT TIME ZONE $2) + make_interval(days => k * $3, weeks => k * $4, months => k * $5)) AT TIME ZONE $2 AS t
                    FROM generate_series(1, 50000) k) x
     WHERE t > $6 ORDER BY t LIMIT 1`,
    [anchor, tz, unit === 'day' ? n : 0, unit === 'week' ? n : 0, unit === 'month' ? n : 0, after]);
  return r?.t ?? null;
}

/** The period a run looks at: the last cycle for a repeating bonus, the month so far for a one-time one. */
async function periodOf(c: Db, b: { every_n: number | null; every_unit: BonusUnit | null }, due: Date, tz: string): Promise<{ from: Date; to: Date }> {
  if (b.every_n && b.every_unit) return { from: await shift(c, due, -b.every_n, b.every_unit, tz), to: due };
  const r = await one(c, `SELECT date_trunc('month', $1::timestamptz AT TIME ZONE $2) AT TIME ZONE $2 AS t`, [due, tz]);
  return { from: r.t, to: due };
}

/** Who a run pays. Approved, active accounts only; cash only to drivers (companions hold points); place workers get food only. */
async function recipients(c: Db, b: {
  asset: Asset; target: BonusTarget; member_types: string[]; driver_ids: string[]; top_n: number | null; only_visited: boolean;
}, from: Date, to: Date): Promise<string[]> {
  const rows = await many<{ id: string }>(c,
    `WITH base AS (
       SELECT u.id FROM users u JOIN driver_profiles p ON p.user_id = u.id
       WHERE u.role = 'driver' AND u.status = 'active' AND p.verification_status = 'approved'
         AND ($1 = 'FOOD' OR p.member_type <> 'worker') AND ($1 <> 'EGP' OR p.member_type = 'driver')
         AND CASE $2 WHEN 'drivers' THEN p.member_type = 'driver' WHEN 'top' THEN p.member_type = 'driver'
                     WHEN 'types' THEN p.member_type = ANY($3::text[]) ELSE u.id = ANY($4::uuid[]) END
         AND (NOT $5 OR EXISTS (SELECT 1 FROM visits v WHERE v.driver_id = u.id AND v.occurred_at >= $6 AND v.occurred_at < $7)))
     SELECT b.id FROM base b
     LEFT JOIN LATERAL (
       SELECT count(*)::int AS n, max(v.occurred_at) AS last_at FROM visits v
       WHERE v.driver_id = b.id AND v.txn_id IS NOT NULL AND v.outcome = 'POINTS_AND_CASH' AND v.occurred_at >= $6 AND v.occurred_at < $7) g ON $2 = 'top'
     WHERE $2 <> 'top' OR g.n > 0
     ORDER BY g.n DESC NULLS LAST, g.last_at ASC NULLS LAST, b.id
     LIMIT CASE WHEN $2 = 'top' THEN $8::int END`,
    [b.asset, b.target, b.member_types, b.driver_ids, b.only_visited, from, to, b.top_n]);
  return rows.map((r) => r.id);
}

function check(input: BonusInput): void {
  const bad = (field: string, msg: string) => { throw new DomainError('VALIDATION_FAILED', msg, { field }); };
  const repeat = !!input.every_n;
  if (repeat !== !!input.every_unit) bad('every_unit', 'Repeat needs a number and a unit');
  if (input.only_visited && !repeat) bad('only_visited', 'Only a repeating bonus can depend on visits');
  if (input.target === 'types') {
    if (!input.member_types?.length) bad('member_types', 'Pick at least one account type');
    if (input.member_types!.includes('worker') && input.asset !== 'FOOD') bad('member_types', 'Place workers hold no points or cash');
    if (input.asset === 'EGP' && input.member_types!.some((t) => COMPANIONS.has(t))) bad('member_types', 'Companions have no cash balance');
  }
  if (input.asset === 'FOOD') {
    if (!input.food_kind_id) bad('food_kind_id', 'Pick the food or drink');
    if (input.amount > 100) bad('amount', 'At most 100 per person');
  } else if (input.food_kind_id) bad('food_kind_id', 'Only a food bonus has a food kind');
  if (input.target === 'list' && !input.driver_ids?.length) bad('driver_ids', 'Pick at least one person');
  if (input.target === 'top' && !input.top_n) bad('top_n', 'How many from the top');
  if (input.starts_at && input.ends_at && input.ends_at <= input.starts_at) bad('ends_at', 'The end is before the start');
  if (!repeat && input.ends_at) bad('ends_at', 'A one-time bonus has no end');
}

const SELECT = `SELECT b.*, b.branch_ids::text[] AS branch_ids, cu.name AS created_by_name, fk.name_ar AS food_kind_name,
    ARRAY(SELECT br.name_ar FROM branches br WHERE br.id = ANY(b.branch_ids) ORDER BY br.sort, br.created_at) AS branch_names,
    (SELECT count(*)::int FROM bonus_runs r WHERE r.bonus_id = b.id) AS runs,
    (SELECT COALESCE(sum(r.total), 0)::bigint FROM bonus_runs r WHERE r.bonus_id = b.id) AS paid_total,
    (SELECT row_to_json(x) FROM (SELECT r.created_at, r.recipients, r.total FROM bonus_runs r WHERE r.bonus_id = b.id ORDER BY r.due_at DESC LIMIT 1) x) AS last_run,
    CASE WHEN b.target = 'list' THEN (SELECT array_agg(u.name ORDER BY u.name) FROM users u WHERE u.id = ANY(b.driver_ids)) END AS driver_names
  FROM bonuses b JOIN users cu ON cu.id = b.created_by LEFT JOIN food_kinds fk ON fk.id = b.food_kind_id`;

export const listBonuses = (c: Db, status?: string) =>
  many(c, `${SELECT} WHERE ($1::text IS NULL OR b.status = $1) ORDER BY b.status = 'ended', b.created_at DESC LIMIT 200`, [status ?? null]);

export async function bonusView(c: Db, id: string) {
  const b = await one(c, `${SELECT} WHERE b.id = $1`, [id]);
  if (!b) throw new DomainError('NOT_FOUND', 'Bonus not found');
  return b;
}

/** Who would get it if it ran now, and the total. */
export async function previewBonus(c: Db, input: BonusInput): Promise<{ recipients: number; total: number; names: string[] }> {
  check(input);
  await checkList(c, input);
  const { timezone } = await getRest(c);
  const now = new Date();
  const b = { asset: input.asset, target: input.target, member_types: input.member_types ?? [], driver_ids: input.driver_ids ?? [], top_n: input.top_n ?? null, only_visited: !!input.only_visited };
  const p = await periodOf(c, { every_n: input.every_n ?? null, every_unit: input.every_unit ?? null }, now, timezone);
  const ids = await recipients(c, b, p.from, p.to);
  const names = ids.length ? (await many(c, `SELECT name FROM users WHERE id = ANY($1::uuid[]) ORDER BY name LIMIT 20`, [ids])).map((r) => r.name as string) : [];
  return { recipients: ids.length, total: ids.length * input.amount, names };
}

/** A list of people: all known, and each able to hold what is given. The preview says the same as saving. */
async function checkList(c: Db, input: BonusInput): Promise<void> {
  if (input.target !== 'list') return;
  const ok = await many(c, `SELECT u.id, p.member_type FROM users u JOIN driver_profiles p ON p.user_id = u.id WHERE u.id = ANY($1::uuid[])`, [input.driver_ids]);
  if (ok.length !== new Set(input.driver_ids).size) throw new DomainError('VALIDATION_FAILED', 'Unknown person in the list', { field: 'driver_ids' });
  if (input.asset !== 'FOOD' && ok.some((r) => r.member_type === 'worker')) throw new DomainError('VALIDATION_FAILED', 'Place workers hold no points or cash', { field: 'driver_ids' });
  if (input.asset === 'EGP' && ok.some((r) => COMPANIONS.has(r.member_type))) throw new DomainError('VALIDATION_FAILED', 'Companions have no cash balance', { field: 'driver_ids' });
}

export async function createBonus(c: Db, input: BonusInput, actor: AuditActor): Promise<any> {
  check(input);
  await checkList(c, input);
  if (input.asset === 'FOOD' && !(await one(c, `SELECT 1 FROM food_kinds WHERE id = $1 AND active`, [input.food_kind_id]))) {
    throw new DomainError('VALIDATION_FAILED', 'Unknown or stopped food kind', { field: 'food_kind_id' });
  }
  const starts = input.starts_at ?? new Date();
  const food = input.asset === 'FOOD';
  const where = await assertBranches(c, input.branch_ids ?? []);
  const b = await one(c,
    `INSERT INTO bonuses (title, asset, amount, target, member_types, driver_ids, top_n, only_visited, every_n, every_unit, starts_at, ends_at, next_run_at, created_by, food_kind_id, food_valid_hours, branch_ids)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$11,$13,$14,$15,$16::uuid[]) RETURNING *, branch_ids::text[] AS branch_ids`,
    [input.title.trim(), input.asset, input.amount, input.target, input.target === 'types' ? input.member_types : [], input.target === 'list' ? [...new Set(input.driver_ids)] : [],
     input.target === 'top' ? input.top_n : null, !!input.only_visited, input.every_n ?? null, input.every_unit ?? null, starts, input.ends_at ?? null, actor.userId,
     food ? input.food_kind_id : null, null, where]);
  await audit(c, actor, 'bonus.create', 'bonus', b.id, {
    title: b.title, asset: b.asset, amount: Number(b.amount), target: b.target, member_types: b.member_types, driver_ids: b.driver_ids, top_n: b.top_n,
    only_visited: b.only_visited, every_n: b.every_n, every_unit: b.every_unit, starts_at: b.starts_at, ends_at: b.ends_at,
    ...(food ? { food_kind_id: b.food_kind_id } : {}),
    ...(where.length ? { branch_ids: where } : {}),
  });
  if (starts <= new Date()) await runBonus(c, b); // starts now: paid at once
  return bonusView(c, b.id);
}

/** Pays one due bonus (the row locked by the caller) and moves it to its next time. */
async function runBonus(c: Db, b: any): Promise<void> {
  const { timezone } = await getRest(c);
  const due: Date = b.next_run_at;
  const amount = Number(b.amount);
  const p = await periodOf(c, b, due, timezone);
  const run = await one(c,
    `INSERT INTO bonus_runs (bonus_id, due_at, period_from, period_to) VALUES ($1,$2,$3,$4) ON CONFLICT (bonus_id, due_at) DO NOTHING RETURNING id`,
    [b.id, due, p.from, p.to]);
  if (run) {
    const ids = await recipients(c, b, p.from, p.to);
    // Usable only in some branches: the person is told where.
    const names: string[] = b.branch_ids?.length
      ? (await many(c, `SELECT name_ar FROM branches WHERE id = ANY($1::uuid[]) ORDER BY sort, created_at`, [b.branch_ids])).map((r) => r.name_ar)
      : [];
    const where = names.length ? ` · تُصرف في: ${names.join('، ')}` : '';
    if (b.asset === 'FOOD') {
      // Food: a lot per person, never ending, received at the counter.
      const kind = (await one(c, `SELECT name_ar FROM food_kinds WHERE id = $1`, [b.food_kind_id])).name_ar as string;
      for (const driverId of ids) {
        const lot = await giveFoodBonus(c, { userId: driverId, kindId: b.food_kind_id, qty: amount, note: b.title, actorId: b.created_by, branches: b.branch_ids ?? [] });
        await c.query(`INSERT INTO bonus_payouts (run_id, driver_id, amount, food_lot_id) VALUES ($1,$2,$3,$4)`, [run.id, driverId, amount, lot.lotId]);
        await notifyUser(c, driverId, 'food', `مكافأة: ${b.title}`, `${kind} × ${amount}. تستلمها بمسح رمزك عند كاشير الطعام أو المشروبات${where}`, { bonus_id: b.id });
      }
    }
    for (const driverId of b.asset === 'FOOD' ? [] : ids) {
      const r = await post(c, {
        kind: 'ADJUSTMENT', idempotencyKey: `bonus:${run.id}:${driverId}`, actorId: b.created_by, sourceType: 'bonus', sourceId: b.id,
        occurredAt: new Date(), meta: { run_id: run.id, title: b.title },
        legs: [{ system: b.asset === 'POINTS' ? 'ADJUSTMENTS_POINTS' : 'ADJUSTMENTS_EGP', asset: b.asset, amount: -amount }, { driver: driverId, asset: b.asset, amount, branches: b.branch_ids ?? [] }],
      });
      await c.query(`INSERT INTO bonus_payouts (run_id, driver_id, amount, txn_id) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [run.id, driverId, amount, r.txnId]);
      if (!r.replayed) await notifyUser(c, driverId, 'grant', `مكافأة: ${b.title}`, `تمت إضافة ${amountText(b.asset, amount)} إلى رصيدك${where}`, { asset: b.asset, amount, bonus_id: b.id });
    }
    await c.query(`UPDATE bonus_runs SET recipients = $2, total = $3 WHERE id = $1`, [run.id, ids.length, ids.length * amount]);
    await audit(c, { role: 'system' }, 'bonus.run', 'bonus', b.id, { title: b.title, asset: b.asset, amount, recipients: ids.length, total: ids.length * amount, due_at: due });
  }
  // Next time: the first due time after now (times missed while the worker was down are not paid again).
  let next: Date | null = null;
  if (b.every_n && b.every_unit) {
    const now = new Date();
    next = await nextDue(c, b.starts_at ?? due, b.every_n, b.every_unit, timezone, due > now ? due : now);
    if (next && b.ends_at && next > b.ends_at) next = null;
  }
  await c.query(`UPDATE bonuses SET next_run_at = $2, status = CASE WHEN $2::timestamptz IS NULL THEN 'ended' ELSE status END WHERE id = $1`, [b.id, next]);
}

/** Worker: pays every active bonus whose time has come. */
export async function runDueBonuses(c: Db): Promise<number> {
  const due = await many(c, `SELECT *, branch_ids::text[] AS branch_ids FROM bonuses WHERE status = 'active' AND next_run_at <= now() ORDER BY next_run_at LIMIT 20 FOR UPDATE SKIP LOCKED`);
  for (const b of due) await runBonus(c, b);
  return due.length;
}

/** Pause, resume or end. Resuming a repeating bonus continues from its next future time (no payment for the paused time). */
export async function setBonusState(c: Db, id: string, action: 'pause' | 'resume' | 'end', actor: AuditActor): Promise<any> {
  const b = await one(c, `SELECT * FROM bonuses WHERE id = $1 FOR UPDATE`, [id]);
  if (!b) throw new DomainError('NOT_FOUND', 'Bonus not found');
  const from = b.status;
  if (b.status === 'ended') throw new DomainError('INVALID_STATE', 'Bonus has ended');
  if (action === 'pause') {
    if (b.status !== 'active') throw new DomainError('INVALID_STATE', 'Bonus is not active');
    await c.query(`UPDATE bonuses SET status = 'paused' WHERE id = $1`, [id]);
  } else if (action === 'resume') {
    if (b.status !== 'paused') throw new DomainError('INVALID_STATE', 'Bonus is not paused');
    let next: Date = b.next_run_at;
    if (b.every_n && next <= new Date()) {
      const { timezone } = await getRest(c);
      next = (await nextDue(c, b.starts_at ?? next, b.every_n, b.every_unit, timezone, new Date())) ?? next;
    }
    const over = b.ends_at && next > b.ends_at;
    await c.query(`UPDATE bonuses SET status = $2, next_run_at = $3 WHERE id = $1`, [id, over ? 'ended' : 'active', over ? null : next]);
  } else {
    await c.query(`UPDATE bonuses SET status = 'ended', next_run_at = NULL, ended_by = $2 WHERE id = $1`, [id, actor.userId]);
  }
  await audit(c, actor, `bonus.${action}`, 'bonus', id, { title: b.title, from, action });
  return bonusView(c, id);
}

/** What each run paid, newest first, with the names. */
export const bonusRuns = (c: Db, id: string) => many(c,
  `SELECT r.id, r.due_at, r.period_from, r.period_to, r.recipients, r.total, r.created_at,
     (SELECT COALESCE(json_agg(json_build_object('driver_id', u.id, 'name', u.name) ORDER BY u.name), '[]') FROM bonus_payouts p JOIN users u ON u.id = p.driver_id WHERE p.run_id = r.id) AS people
   FROM bonus_runs r WHERE r.bonus_id = $1 ORDER BY r.due_at DESC LIMIT 100`, [id]);
