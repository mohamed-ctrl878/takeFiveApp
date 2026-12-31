import fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import { pool, tx } from '../src/db.js';
import { balances, ensureDriverWallets, post, reconcile } from '../src/ledger/ledger.js';
import { owner, resetDb, uuid } from './helpers.js';

/**
 * Phase 1 (T1-01, T1-02, T1-03, T1-06): random sequences of ledger operations, checked against a simple model.
 * A driver's balance is kept in pockets: every branch ('all') or one branch. Spending at a branch takes that branch's
 * pocket first, then the every-branch one; another branch's pocket is never touched.
 * Runs: TF_PROP_RUNS (default 40) sequences of up to 250 operations (about 10,000 operations).
 */
const RUNS = Number(process.env.TF_PROP_RUNS ?? 40);
type Asset = 'POINTS' | 'EGP';
type Op =
  | { t: 'grant'; d: number; asset: Asset; amount: number; to: 'all' | 0 | 1 }
  | { t: 'spend'; d: number; asset: Asset; amount: number; at: 0 | 1 }
  | { t: 'replay'; pick: number };

const SYS = { POINTS: { issue: 'ISSUANCE_POINTS', sale: 'SALES_POINTS' }, EGP: { issue: 'ISSUANCE_EGP', sale: 'SALES_EGP' } } as const;
const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ t: fc.constant('grant' as const), d: fc.nat(2), asset: fc.constantFrom<Asset>('POINTS', 'EGP'), amount: fc.integer({ min: 1, max: 5000 }), to: fc.constantFrom<'all' | 0 | 1>('all', 0, 1) }) },
  { weight: 5, arbitrary: fc.record({ t: fc.constant('spend' as const), d: fc.nat(2), asset: fc.constantFrom<Asset>('POINTS', 'EGP'), amount: fc.integer({ min: 1, max: 8000 }), at: fc.constantFrom<0 | 1>(0, 1) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('replay' as const), pick: fc.nat() }) },
);

describe('phase 1: the books under random operations', () => {
  let branches: [string, string];
  beforeAll(async () => {
    await resetDb();
    const main = (await owner.query(`SELECT main_branch() AS id`)).rows[0].id as string;
    const other = (await owner.query(`INSERT INTO branches (name_ar) VALUES ('فرع الاختبار') RETURNING id`)).rows[0].id as string;
    branches = [main, other];
  });

  it(`${RUNS} random sequences: every result matches the model, nothing goes negative, every pocket stays in its branch`, async () => {
    let ops = 0;
    await fc.assert(fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 250 }), async (seq) => {
      const drivers: string[] = [];
      for (let i = 0; i < 3; i++) {
        const id = (await owner.query(`INSERT INTO users (role, phone, name) VALUES ('driver', $1, 'p') RETURNING id`, [`+2011${String(Date.now()).slice(-6)}${uuid().replace(/\D/g, '').slice(0, 3)}`])).rows[0].id as string;
        await tx((c) => ensureDriverWallets(c, id));
        drivers.push(id);
      }
      // The model: pockets[driver][asset] = { all, 0, 1 }.
      const model = drivers.map(() => ({ POINTS: { all: 0, 0: 0, 1: 0 }, EGP: { all: 0, 0: 0, 1: 0 } }));
      const done: { key: string; d: number; asset: Asset; amount: number; to: 'all' | 0 | 1 }[] = [];

      for (const o of seq) {
        ops += 1;
        if (o.t === 'grant' || o.t === 'replay') {
          const g = o.t === 'grant' ? { key: uuid(), d: o.d, asset: o.asset, amount: o.amount, to: o.to } : done[o.pick % Math.max(done.length, 1)];
          if (!g) continue;
          const r = await tx((c) => post(c, {
            kind: 'GRANT', idempotencyKey: g.key, occurredAt: new Date(),
            legs: [
              { system: SYS[g.asset].issue, asset: g.asset, amount: -g.amount },
              { driver: drivers[g.d]!, asset: g.asset, amount: g.amount, branches: g.to === 'all' ? [] : [branches[g.to]] },
            ],
          }));
          // A repeated key pays once.
          expect(r.replayed).toBe(o.t === 'replay');
          if (o.t === 'grant') { model[g.d]![g.asset][g.to] += g.amount; done.push(g); }
        } else {
          const p = model[o.d]![o.asset];
          const usable = p[o.at] + p.all;
          let failed: unknown = null;
          await tx((c) => post(c, {
            kind: 'PURCHASE', idempotencyKey: uuid(), occurredAt: new Date(),
            legs: [{ driver: drivers[o.d]!, asset: o.asset, amount: -o.amount, at: branches[o.at] }, { system: SYS[o.asset].sale, asset: o.asset, amount: o.amount }],
          })).catch((e) => { failed = e; });
          if (o.amount > usable) {
            // Refused whole: nothing taken from any pocket.
            expect((failed as { code?: string })?.code, 'refused when the branch has too little').toBe('INSUFFICIENT_FUNDS');
          } else {
            expect(failed, 'paid when the branch has enough').toBeNull();
            const own = Math.min(p[o.at], o.amount);
            p[o.at] -= own;
            p.all -= o.amount - own;
          }
        }
      }
      // Each driver, at each branch and in total, has exactly what the model says.
      const c = await pool.connect();
      try {
        for (const [i, d] of drivers.entries()) {
          const m = model[i]!;
          for (const b of [0, 1] as const) {
            expect(await balances(c, d, branches[b])).toEqual({ points: m.POINTS.all + m.POINTS[b], cash_minor: m.EGP.all + m.EGP[b] });
          }
          expect(await balances(c, d)).toEqual({
            points: m.POINTS.all + m.POINTS[0] + m.POINTS[1], cash_minor: m.EGP.all + m.EGP[0] + m.EGP[1],
          });
        }
      } finally { c.release(); }
    }), { numRuns: RUNS });

    // The whole database after all of it: every transaction balances, every balance is the sum of its entries, none negative.
    const c = await pool.connect();
    try { expect(await reconcile(c)).toEqual([]); } finally { c.release(); }
    const negative = await owner.query(`SELECT count(*) FROM wallets WHERE kind = 'driver' AND balance < 0`);
    expect(Number(negative.rows[0].count)).toBe(0);
    expect(ops).toBeGreaterThan(RUNS); // the sequences really ran
  }, 600_000);

  it('an unbalanced or broken transaction is refused before anything is written', async () => {
    const before = Number((await owner.query(`SELECT count(*) FROM ledger_transactions`)).rows[0].count);
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1_000_000 }), fc.integer({ min: 1, max: 1_000_000 }), async (a, b) => {
      fc.pre(a !== b);
      await expect(tx((c) => post(c, {
        kind: 'GRANT', idempotencyKey: uuid(), occurredAt: new Date(),
        legs: [{ system: 'ISSUANCE_POINTS', asset: 'POINTS', amount: -a }, { system: 'SALES_POINTS', asset: 'POINTS', amount: b }],
      }))).rejects.toThrow(/Unbalanced/);
    }), { numRuns: 50 });
    // Mixed assets cannot balance each other, and fractions are refused.
    await expect(tx((c) => post(c, { kind: 'GRANT', idempotencyKey: uuid(), occurredAt: new Date(),
      legs: [{ system: 'ISSUANCE_POINTS', asset: 'POINTS', amount: -5 }, { system: 'SALES_EGP', asset: 'EGP', amount: 5 }] }))).rejects.toThrow(/Unbalanced/);
    await expect(tx((c) => post(c, { kind: 'GRANT', idempotencyKey: uuid(), occurredAt: new Date(),
      legs: [{ system: 'ISSUANCE_POINTS', asset: 'POINTS', amount: -1.5 }, { system: 'SALES_POINTS', asset: 'POINTS', amount: 1.5 }] }))).rejects.toThrow(/integer/);
    expect(Number((await owner.query(`SELECT count(*) FROM ledger_transactions`)).rows[0].count)).toBe(before);
  });
});
