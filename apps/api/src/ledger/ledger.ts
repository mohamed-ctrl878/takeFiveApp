import { DomainError, type Asset } from '@tf/domain';
import { many, one, type Db } from '../db.js';

export type TxnKind = 'GRANT' | 'PURCHASE' | 'WITHDRAW_HOLD' | 'WITHDRAW_PAID' | 'WITHDRAW_RELEASE' | 'ADJUSTMENT';

export type SystemWallet =
  | 'ISSUANCE_POINTS' | 'ISSUANCE_EGP' | 'SALES_POINTS' | 'SALES_EGP'
  | 'WITHDRAWAL_HOLD_EGP' | 'PAYOUTS_EGP' | 'ADJUSTMENTS_POINTS' | 'ADJUSTMENTS_EGP'
  | 'WRITE_OFFS_POINTS' | 'WRITE_OFFS_EGP';

export type Leg =
  | { driver: string; asset: Asset; amount: number }
  | { system: SystemWallet; asset: Asset; amount: number };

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
}

export interface PostResult { txnId: string; replayed: boolean }

const driverCode = (asset: Asset) => (asset === 'POINTS' ? 'POINTS' : 'EGP');

/** Creates the driver's POINTS and EGP wallets (idempotent). */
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
export async function lockDriverWallets(c: Db, userIds: string[]): Promise<Map<string, { id: string; balance: number }>> {
  const rows = await many(c,
    `SELECT id, user_id, code, balance FROM wallets WHERE user_id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [userIds]);
  const m = new Map<string, { id: string; balance: number }>();
  for (const r of rows) m.set(`${r.user_id}:${r.code}`, { id: r.id, balance: r.balance });
  return m;
}

/**
 * Posting algorithm (doc 03 §4.5). Must run inside a transaction.
 * Idempotent on idempotencyKey; overdraft impossible via conditional UPDATE + CHECK;
 * the deferred trigger verifies legs sum to zero per asset at COMMIT.
 */
export async function post(c: Db, input: PostInput): Promise<PostResult> {
  const legs = input.legs.filter((l) => l.amount !== 0);
  if (legs.length < 2) throw new Error('A ledger transaction needs at least two non-zero legs');
  for (const l of legs) if (!Number.isSafeInteger(l.amount)) throw new Error('Leg amount must be an integer');
  const sums = new Map<Asset, number>();
  for (const l of legs) sums.set(l.asset, (sums.get(l.asset) ?? 0) + l.amount);
  for (const [asset, s] of sums) if (s !== 0) throw new Error(`Unbalanced legs for ${asset}`);

  const ins = await one(c,
    `INSERT INTO ledger_transactions (kind, idempotency_key, actor_id, device_id, source_type, source_id, occurred_at, meta)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
    [input.kind, input.idempotencyKey, input.actorId ?? null, input.deviceId ?? null, input.sourceType ?? null,
     input.sourceId ?? null, input.occurredAt, JSON.stringify(input.meta ?? {})]);
  if (!ins) {
    const ex = await one(c, `SELECT id FROM ledger_transactions WHERE idempotency_key = $1`, [input.idempotencyKey]);
    return { txnId: ex.id, replayed: true };
  }
  const txnId: string = ins.id;

  const driverIds = [...new Set(legs.flatMap((l) => ('driver' in l ? [l.driver] : [])))];
  const locked = await lockDriverWallets(c, driverIds);
  const sys = await systemWallets(c);

  const resolved: { walletId: string; asset: Asset; amount: number }[] = [];
  // Apply driver deltas in wallet-id order.
  const driverLegs = legs
    .filter((l): l is Extract<Leg, { driver: string }> => 'driver' in l)
    .map((l) => {
      const w = locked.get(`${l.driver}:${driverCode(l.asset)}`);
      if (!w) throw new DomainError('NOT_FOUND', 'Driver wallet not found');
      return { walletId: w.id, asset: l.asset, amount: l.amount };
    })
    .sort((a, b) => (a.walletId < b.walletId ? -1 : 1));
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

export async function balances(c: Db, userId: string): Promise<{ points: number; cash_minor: number }> {
  const rows = await many(c, `SELECT code, balance FROM wallets WHERE user_id = $1`, [userId]);
  const get = (code: string) => rows.find((r) => r.code === code)?.balance ?? 0;
  return { points: get('POINTS'), cash_minor: get('EGP') };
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
