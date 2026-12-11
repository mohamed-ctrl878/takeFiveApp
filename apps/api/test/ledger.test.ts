import { beforeEach, describe, expect, it } from 'vitest';
import { pool, tx } from '../src/db.js';
import { ensureDriverWallets, post, reconcile, balances } from '../src/ledger/ledger.js';
import { owner, resetDb, uuid } from './helpers.js';

async function driver() {
  const r = await owner.query(`INSERT INTO users (role, phone, name) VALUES ('driver', $1, 'd') RETURNING id`, [`+2010${Math.floor(Math.random() * 1e8)}`]);
  const id = r.rows[0].id as string;
  await tx((c) => ensureDriverWallets(c, id));
  return id;
}
const grant = (d: string, points: number, key = uuid()) => tx((c) => post(c, {
  kind: 'GRANT', idempotencyKey: key, occurredAt: new Date(),
  legs: [{ system: 'ISSUANCE_POINTS', asset: 'POINTS', amount: -points }, { driver: d, asset: 'POINTS', amount: points }],
}));
const spend = (d: string, points: number) => tx((c) => post(c, {
  kind: 'PURCHASE', idempotencyKey: uuid(), occurredAt: new Date(),
  legs: [{ driver: d, asset: 'POINTS', amount: -points }, { system: 'SALES_POINTS', asset: 'POINTS', amount: points }],
}));

describe('ledger', () => {
  beforeEach(() => resetDb());

  it('is idempotent on the idempotency key', async () => {
    const d = await driver();
    const k = uuid();
    const a = await grant(d, 100, k);
    const b = await grant(d, 100, k);
    expect(b.replayed).toBe(true);
    expect(b.txnId).toBe(a.txnId);
    const c = await pool.connect();
    try { expect((await balances(c, d)).points).toBe(100); } finally { c.release(); }
  });

  it('never overdraws under concurrency', async () => {
    const d = await driver();
    await grant(d, 100);
    const results = await Promise.allSettled(Array.from({ length: 20 }, () => spend(d, 10)));
    const ok = results.filter((r) => r.status === 'fulfilled').length;
    expect(ok).toBe(10);
    for (const r of results) if (r.status === 'rejected') expect((r.reason as { code: string }).code).toBe('INSUFFICIENT_FUNDS');
    const c = await pool.connect();
    try {
      expect((await balances(c, d)).points).toBe(0);
      expect(await reconcile(c)).toEqual([]);
    } finally { c.release(); }
  });

  it('rejects unbalanced entries at commit (deferred trigger)', async () => {
    const d = await driver();
    await expect(tx(async (c) => {
      const t = await c.query(`INSERT INTO ledger_transactions (kind, idempotency_key, occurred_at) VALUES ('ADJUSTMENT', $1, now()) RETURNING id`, [uuid()]);
      const w = await c.query(`SELECT id FROM wallets WHERE user_id = $1 AND code = 'POINTS'`, [d]);
      await c.query(`INSERT INTO ledger_entries (txn_id, wallet_id, asset, amount) VALUES ($1, $2, 'POINTS', 50)`, [t.rows[0].id, w.rows[0].id]);
    })).rejects.toThrow(/unbalanced/);
  });

  it('rejects entries whose asset does not match the wallet', async () => {
    const d = await driver();
    await expect(tx(async (c) => {
      const t = await c.query(`INSERT INTO ledger_transactions (kind, idempotency_key, occurred_at) VALUES ('ADJUSTMENT', $1, now()) RETURNING id`, [uuid()]);
      const w = await c.query(`SELECT id FROM wallets WHERE user_id = $1 AND code = 'POINTS'`, [d]);
      await c.query(`INSERT INTO ledger_entries (txn_id, wallet_id, asset, amount) VALUES ($1, $2, 'EGP', 50)`, [t.rows[0].id, w.rows[0].id]);
    })).rejects.toThrow(/does not match/);
  });

  it('is append-only for the runtime role', async () => {
    const d = await driver();
    await grant(d, 10);
    await expect(pool.query(`UPDATE ledger_entries SET amount = 999`)).rejects.toThrow(/permission denied|append-only/);
    await expect(pool.query(`DELETE FROM ledger_entries`)).rejects.toThrow(/permission denied|append-only/);
    await expect(pool.query(`DELETE FROM audit_logs`)).rejects.toThrow(/permission denied|append-only/);
    // even the owner role is stopped by the trigger
    await expect(owner.query(`UPDATE ledger_transactions SET meta = '{}'`)).rejects.toThrow(/append-only/);
  });

  it('runtime role cannot bypass the wallet non-negative check', async () => {
    const d = await driver();
    await expect(pool.query(`UPDATE wallets SET balance = -1 WHERE user_id = $1`, [d])).rejects.toThrow(/check/i);
  });
});
