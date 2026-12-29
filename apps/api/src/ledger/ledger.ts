import { DomainError, type Asset } from '@tf/domain';
import { many, one, type Db } from '../db.js';

export type TxnKind = 'GRANT' | 'PURCHASE' | 'WITHDRAW_HOLD' | 'WITHDRAW_PAID' | 'WITHDRAW_RELEASE' | 'ADJUSTMENT';

export type SystemWallet =
  | 'ISSUANCE_POINTS' | 'ISSUANCE_EGP' | 'SALES_POINTS' | 'SALES_EGP'
  | 'WITHDRAWAL_HOLD_EGP' | 'PAYOUTS_EGP' | 'ADJUSTMENTS_POINTS' | 'ADJUSTMENTS_EGP'
  | 'WRITE_OFFS_POINTS' | 'WRITE_OFFS_EGP';

/**
 * A driver's balance is kept in pockets, each usable in some branches (migration 024).
 *  • amount > 0 goes to the pocket of `branches` (missing or empty = every branch), or with `undo` back to exactly
 *    the pockets transaction `undo` took it from (a released hold).
 *  • amount < 0 is taken from the pockets usable at branch `at` (missing or null = any pocket): that branch's own
 *    pocket first, then the narrowest wider ones, the every-branch pocket last.
 */
export interface DriverLeg { driver: string; asset: Asset; amount: number; branches?: string[]; at?: string | null; undo?: string }
export type Leg = DriverLeg | { system: SystemWallet; asset: Asset; amount: number };

/** Sorted, without repeats: how a pocket's branches are stored. */
export const branchSet = (ids?: (string | null | undefined)[] | null): string[] =>
  [...new Set((ids ?? []).filter((x): x is string => !!x).map((x) => x.toLowerCase()))].sort();

export interface PostInput {
  kind: TxnKind;
  idempotencyKey: string;
  actorId?: string | null;
  deviceId?: string | null;
  sourceType?: string;
  sourceId?: string | null;
  occurredAt: Date;
  meta?: Record<string, unknown>;
  legs: Leg[];
  /** Where it happened. Missing: the branch it is spent in or given for (one branch only), else the actor's branch, else none. */
  branchId?: string | null;
}

export interface PostResult { txnId: string; replayed: boolean }

const driverCode = (asset: Asset) => (asset === 'POINTS' ? 'POINTS' : 'EGP');

/** Creates the driver's every-branch POINTS and EGP pockets (idempotent): there is always a row to lock. */
export async function ensureDriverWallets(c: Db, userId: string): Promise<void> {
  await c.query(
    `INSERT INTO wallets (user_id, kind, code, asset, balance) VALUES
       ($1,'driver','POINTS','POINTS',0), ($1,'driver','EGP','EGP',0)
     ON CONFLICT DO NOTHING`, [userId]);
}

/**
 * Locks the driver's wallets FOR UPDATE in id order (consistent order avoids deadlocks).
 * Also used by services to serialise per-driver checks such as cooldown.
 */
interface Pocket { id: string; user_id: string; code: string; branches: string[]; balance: number }
export async function lockDriverWallets(c: Db, userIds: string[]): Promise<Pocket[]> {
  const rows = await many<Pocket>(c,
    `SELECT id, user_id, code, branches::text[] AS branches, balance FROM wallets WHERE user_id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [userIds]);
  return rows.map((r) => ({ ...r, balance: Number(r.balance) }));
}

/** Pockets usable at `at` (null = all), in the order they are spent from. */
function spendable(pockets: Pocket[], user: string, code: string, at: string | null | undefined): Pocket[] {
  const a = at?.toLowerCase() ?? null;
  return pockets
    .filter((p) => p.user_id === user && p.code === code && (a === null || p.branches.length === 0 || p.branches.includes(a)))
    .sort((x, y) => {
      const rx = x.branches.length === 0 ? Infinity : x.branches.length, ry = y.branches.length === 0 ? Infinity : y.branches.length;
      return rx - ry || (x.id < y.id ? -1 : 1);
    });
}

/**
 * Posting algorithm (doc 03 §4.5). Must run inside a transaction.
 * Idempotent on idempotencyKey; overdraft impossible via conditional UPDATE + CHECK;
 * the deferred trigger verifies legs sum to zero per asset at COMMIT.
 */
/** The one branch a transaction's driver legs point at: where it is spent, or the single branch it is given for. */
function branchOfLegs(legs: Leg[]): string | null {
  const d = legs.filter((l): l is DriverLeg => 'driver' in l);
  const at = d.find((l) => l.amount < 0 && l.at)?.at;
  if (at) return at;
  const given = new Set(d.filter((l) => l.amount > 0 && !l.undo).map((l) => branchSet(l.branches).join(',')));
  const [only] = [...given];
  return given.size === 1 && only && !only.includes(',') ? only : null;
}

export async function post(c: Db, input: PostInput): Promise<PostResult> {
  const legs = input.legs.filter((l) => l.amount !== 0);
  if (legs.length < 2) throw new Error('A ledger transaction needs at least two non-zero legs');
  for (const l of legs) if (!Number.isSafeInteger(l.amount)) throw new Error('Leg amount must be an integer');
  const sums = new Map<Asset, number>();
  for (const l of legs) sums.set(l.asset, (sums.get(l.asset) ?? 0) + l.amount);
  for (const [asset, s] of sums) if (s !== 0) throw new Error(`Unbalanced legs for ${asset}`);

  const ins = await one(c,
    `INSERT INTO ledger_transactions (kind, idempotency_key, actor_id, device_id, source_type, source_id, occurred_at, meta, branch_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
    [input.kind, input.idempotencyKey, input.actorId ?? null, input.deviceId ?? null, input.sourceType ?? null,
     input.sourceId ?? null, input.occurredAt, JSON.stringify(input.meta ?? {}), input.branchId ?? branchOfLegs(legs)]);
  if (!ins) {
    const ex = await one(c, `SELECT id FROM ledger_transactions WHERE idempotency_key = $1`, [input.idempotencyKey]);
    return { txnId: ex.id, replayed: true };
  }
  const txnId: string = ins.id;

  const dLegs = legs.filter((l): l is DriverLeg => 'driver' in l);
  const driverIds = [...new Set(dLegs.map((l) => l.driver))];
  // The pockets money goes to must exist before the lock (rows are always locked in id order).
  for (const l of dLegs) {
    if (l.amount > 0 && !l.undo) {
      await c.query(`INSERT INTO wallets (user_id, kind, code, asset, balance, branches) VALUES ($1,'driver',$2,$3,0,$4::uuid[]) ON CONFLICT DO NOTHING`,
        [l.driver, driverCode(l.asset), l.asset, branchSet(l.branches)]);
    }
  }
  const locked = await lockDriverWallets(c, driverIds);
  const sys = await systemWallets(c);

  const resolved: { walletId: string; asset: Asset; amount: number }[] = [];
  const parts: { walletId: string; asset: Asset; amount: number }[] = [];
  for (const l of dLegs) {
    const code = driverCode(l.asset);
    if (l.amount > 0 && l.undo) {
      // Back to the pockets the earlier transaction took it from.
      const from = await many(c,
        `SELECT e.wallet_id, -SUM(e.amount)::bigint AS n FROM ledger_entries e JOIN wallets w ON w.id = e.wallet_id
         WHERE e.txn_id = $1 AND w.user_id = $2 AND w.code = $3 GROUP BY e.wallet_id HAVING SUM(e.amount) < 0 ORDER BY e.wallet_id`, [l.undo, l.driver, code]);
      if (from.reduce((s, r) => s + Number(r.n), 0) !== l.amount) throw new Error('Undo amount does not match the original transaction');
      for (const r of from) parts.push({ walletId: r.wallet_id, asset: l.asset, amount: Number(r.n) });
    } else if (l.amount > 0) {
      const key = branchSet(l.branches).join(',');
      const w = locked.find((p) => p.user_id === l.driver && p.code === code && p.branches.join(',') === key);
      if (!w) throw new DomainError('NOT_FOUND', 'Driver wallet not found');
      parts.push({ walletId: w.id, asset: l.asset, amount: l.amount });
    } else {
      let need = -l.amount;
      for (const p of spendable(locked, l.driver, code, l.at)) {
        if (need === 0) break;
        const take = Math.min(need, p.balance);
        if (take <= 0) continue;
        p.balance -= take; need -= take;
        parts.push({ walletId: p.id, asset: l.asset, amount: -take });
      }
      if (need > 0) throw new DomainError('INSUFFICIENT_FUNDS', 'Balance too low', { asset: l.asset });
    }
  }
  // Apply driver deltas in wallet-id order.
  const driverLegs = parts.sort((a, b) => (a.walletId < b.walletId ? -1 : 1));
  for (const l of driverLegs) {
    const r = await c.query(
      `UPDATE wallets SET balance = balance + $2, version = version + 1 WHERE id = $1 AND balance + $2 >= 0`,
      [l.walletId, l.amount]);
    if (r.rowCount === 0) throw new DomainError('INSUFFICIENT_FUNDS', 'Balance too low', { asset: l.asset });
    resolved.push(l);
  }
  for (const l of legs) {
    if ('system' in l) {
      const id = sys.get(l.system);
      if (!id) throw new Error(`System wallet ${l.system} missing`);
      resolved.push({ walletId: id, asset: l.asset, amount: l.amount });
    }
  }
  const vals: unknown[] = [];
  const tuples = resolved.map((l, i) => {
    vals.push(txnId, l.walletId, l.asset, l.amount);
    return `($${i * 4 + 1},$${i * 4 + 2},$${i * 4 + 3},$${i * 4 + 4})`;
  });
  await c.query(`INSERT INTO ledger_entries (txn_id, wallet_id, asset, amount) VALUES ${tuples.join(',')}`, vals);
  return { txnId, replayed: false };
}

let sysCache: Map<string, string> | null = null;
async function systemWallets(c: Db): Promise<Map<string, string>> {
  if (!sysCache) {
    const rows = await many(c, `SELECT id, code FROM wallets WHERE kind = 'system'`);
    sysCache = new Map(rows.map((r) => [r.code, r.id]));
  }
  return sysCache;
}
export function clearLedgerCaches() { sysCache = null; }

/** What the driver holds: everything, or (with `at`) what can be used at that branch. */
export async function balances(c: Db, userId: string, at?: string | null): Promise<{ points: number; cash_minor: number }> {
  const r = await one(c,
    `SELECT COALESCE(SUM(balance) FILTER (WHERE code = 'POINTS'), 0)::bigint AS points, COALESCE(SUM(balance) FILTER (WHERE code = 'EGP'), 0)::bigint AS cash
     FROM wallets WHERE user_id = $1 AND ($2::uuid IS NULL OR branches = '{}' OR $2::uuid = ANY(branches))`, [userId, at ?? null]);
  return { points: Number(r.points), cash_minor: Number(r.cash) };
}

/** What can be used in each open branch (a pocket for several branches counts in each of them). */
export async function branchBalances(c: Db, userId: string) {
  const rows = await many(c,
    `SELECT b.id, b.name_ar,
       COALESCE(SUM(w.balance) FILTER (WHERE w.code = 'POINTS'), 0)::bigint AS points, COALESCE(SUM(w.balance) FILTER (WHERE w.code = 'EGP'), 0)::bigint AS cash
     FROM branches b LEFT JOIN wallets w ON w.user_id = $1 AND (w.branches = '{}' OR b.id = ANY(w.branches))
     WHERE b.active GROUP BY b.id ORDER BY b.sort, b.created_at`, [userId]);
  return rows.map((r) => ({ id: r.id as string, name: r.name_ar as string, points: Number(r.points), cash_minor: Number(r.cash) }));
}

/** The pockets themselves, with where each may be used (for the administration). */
export async function pockets(c: Db, userId: string) {
  const rows = await many(c,
    `SELECT w.code, w.balance, w.branches::text[] AS branches,
       ARRAY(SELECT b.name_ar FROM branches b WHERE b.id = ANY(w.branches) ORDER BY b.sort, b.created_at) AS names
     FROM wallets w WHERE w.user_id = $1 AND w.balance > 0 ORDER BY cardinality(w.branches) = 0, w.branches, w.code`, [userId]);
  return rows.map((r) => ({ asset: r.code === 'POINTS' ? 'POINTS' : 'EGP', amount: Number(r.balance), branch_ids: r.branches as string[], branch_names: r.names as string[] }));
}

/** Nightly invariants (doc 03 §4.6). Returns a list of violations (empty = OK). */
export async function reconcile(c: Db): Promise<{ check: string; detail: unknown }[]> {
  const v: { check: string; detail: unknown }[] = [];
  const unbalanced = await many(c,
    `SELECT txn_id, asset, SUM(amount) s FROM ledger_entries GROUP BY txn_id, asset HAVING SUM(amount) <> 0 LIMIT 50`);
  if (unbalanced.length) v.push({ check: 'txn_balanced', detail: unbalanced });
  const drift = await many(c,
    `SELECT w.id, w.balance, COALESCE(SUM(e.amount),0) AS sum FROM wallets w
     LEFT JOIN ledger_entries e ON e.wallet_id = w.id WHERE w.kind = 'driver'
     GROUP BY w.id HAVING w.balance <> COALESCE(SUM(e.amount),0) LIMIT 50`);
  if (drift.length) v.push({ check: 'wallet_cache_matches_entries', detail: drift });
  const totals = await many(c, `SELECT asset, SUM(amount) s FROM ledger_entries GROUP BY asset HAVING SUM(amount) <> 0`);
  if (totals.length) v.push({ check: 'global_zero_sum', detail: totals });
  const neg = await many(c, `SELECT id, balance FROM wallets WHERE kind = 'driver' AND balance < 0`);
  if (neg.length) v.push({ check: 'no_negative_wallets', detail: neg });
  const food = await many(c,
    `SELECT l.id, l.remaining, COALESCE(SUM(e.qty),0) AS sum FROM food_lots l LEFT JOIN food_entries e ON e.lot_id = l.id
     GROUP BY l.id HAVING l.remaining <> COALESCE(SUM(e.qty),0) LIMIT 50`);
  if (food.length) v.push({ check: 'food_lots_match_entries', detail: food });
  return v;
}
