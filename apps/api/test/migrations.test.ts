import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../src/cli/migrate-lib.js';

/**
 * Migrations on a database that already has data (T0-03..T0-05). The fixture (test/fixtures/realistic.json) is loaded at the
 * schema it was made with, then every newer migration runs on top. A migration that breaks old rows fails here, in CI,
 * instead of on deploy (as 029 once did).
 */
const SERVER = 'postgres://tf_owner:tf_owner_dev@localhost:5434';
const NAME = `takefive_mig_${process.env.VITEST_POOL_ID ?? '0'}`;
const URL = `${SERVER}/${NAME}`;
const MIGRATIONS = join(import.meta.dirname, '..', 'migrations');
const fixture = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'realistic.json'), 'utf8')) as {
  base: string; tables: Record<string, Record<string, unknown>[]>;
};

async function freshDb() {
  const admin = new pg.Client({ connectionString: `${SERVER}/takefive` });
  await admin.connect();
  await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [NAME]);
  await admin.query(`DROP DATABASE IF EXISTS ${NAME}`);
  await admin.query(`CREATE DATABASE ${NAME}`);
  await admin.end();
}
async function withDb<T>(f: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: URL });
  await c.connect();
  try { return await f(c); } finally { await c.end(); }
}

/** Loads the fixture rows as they are (triggers and foreign keys off while loading, as a restore does). */
async function loadFixture(c: pg.Client, tables = fixture.tables) {
  await c.query('BEGIN');
  await c.query(`SET LOCAL session_replication_role = replica`);
  // The rows made by the migrations themselves (settings, main branch, system wallets...) are replaced by the fixture's.
  for (const t of Object.keys(tables)) await c.query(`DELETE FROM ${t}`);
  for (const [t, rows] of Object.entries(tables)) {
    const generated = (await c.query(`SELECT column_name FROM information_schema.columns WHERE table_name = $1 AND is_generated = 'ALWAYS'`, [t])).rows.map((r) => r.column_name);
    const cols = (await c.query(`SELECT column_name FROM information_schema.columns WHERE table_name = $1 AND is_generated <> 'ALWAYS' ORDER BY ordinal_position`, [t])).rows
      .map((r) => r.column_name as string).filter((x) => !generated.includes(x));
    const list = cols.map((x) => `"${x}"`).join(', ');
    await c.query(`INSERT INTO ${t} (${list}) OVERRIDING SYSTEM VALUE SELECT ${list} FROM json_populate_recordset(NULL::${t}, $1::json)`, [JSON.stringify(rows)]);
  }
  // Identity counters continue after the loaded rows.
  const ids = (await c.query(`SELECT table_name, column_name FROM information_schema.columns WHERE is_identity = 'YES' AND table_schema = 'public'`)).rows;
  for (const r of ids) {
    await c.query(`SELECT setval(pg_get_serial_sequence($1, $2), GREATEST((SELECT max("${r.column_name}") FROM ${r.table_name}), 1))`, [r.table_name, r.column_name]);
  }
  await c.query('COMMIT');
}

/** What must stay true after any migration on real data. */
async function assertSound(c: pg.Client) {
  const unbalanced = await c.query(`SELECT txn_id, asset, sum(amount) FROM ledger_entries GROUP BY txn_id, asset HAVING sum(amount) <> 0`);
  expect(unbalanced.rows, 'every transaction balances').toEqual([]);
  const wrong = await c.query(`SELECT w.id, w.balance, COALESCE(sum(e.amount), 0) AS s FROM wallets w LEFT JOIN ledger_entries e ON e.wallet_id = w.id
                               WHERE w.kind = 'driver' GROUP BY w.id HAVING w.balance <> COALESCE(sum(e.amount), 0)`);
  expect(wrong.rows, 'every balance is the sum of its entries').toEqual([]);
  for (const [t, rows] of Object.entries(fixture.tables)) {
    const n = Number((await c.query(`SELECT count(*) FROM ${t}`)).rows[0].count);
    expect(n, `${t}: no row lost`).toBeGreaterThanOrEqual(rows.length);
  }
}

describe('migrations on a database with real data', () => {
  const temp: string[] = [];
  const dirWith = (extra: Record<string, string>, drop: string[] = []) => {
    const d = mkdtempSync(join(tmpdir(), 'tf-mig-'));
    temp.push(d);
    for (const f of readdirSync(MIGRATIONS)) if (f.endsWith('.sql') && !drop.includes(f)) copyFileSync(join(MIGRATIONS, f), join(d, f));
    for (const [f, sql] of Object.entries(extra)) writeFileSync(join(d, f), sql);
    return d;
  };
  afterAll(() => { for (const d of temp) rmSync(d, { recursive: true, force: true }); });
  beforeEach(freshDb);

  it(`the fixture (made at ${fixture.base}) takes every newer migration, loses nothing, and the books balance`, async () => {
    await migrate(URL, 'tf_app_dev', () => undefined, { upTo: fixture.base });
    await withDb(loadFixture);
    await withDb(assertSound);
    const applied = await migrate(URL, 'tf_app_dev', () => undefined);
    expect(applied.every((f) => f > fixture.base)).toBe(true);
    await withDb(assertSound);
  });

  it('running the migrations again changes nothing', async () => {
    await migrate(URL, 'tf_app_dev', () => undefined, { upTo: fixture.base });
    await withDb(loadFixture);
    await migrate(URL, 'tf_app_dev', () => undefined);
    expect(await migrate(URL, 'tf_app_dev', () => undefined)).toEqual([]);
    await withDb(assertSound);
  });

  it('a new migration that breaks the old rows is caught here, and leaves the database as it was', async () => {
    // Example: a rule the fixture's gifts do not meet.
    const dir = dirWith({ '999_bad.sql': `ALTER TABLE bonuses ADD CONSTRAINT bonuses_huge CHECK (amount > 1000000000);` });
    await migrate(URL, 'tf_app_dev', () => undefined, { upTo: fixture.base });
    await withDb(loadFixture);
    await expect(migrate(URL, 'tf_app_dev', () => undefined, { dir })).rejects.toThrow(/999_bad\.sql failed/);
    await withDb(async (c) => {
      expect((await c.query(`SELECT 1 FROM schema_migrations WHERE name = '999_bad.sql'`)).rowCount).toBe(0);
      expect((await c.query(`SELECT 1 FROM pg_constraint WHERE conname = 'bonuses_huge'`)).rowCount).toBe(0);
    });
    await withDb(assertSound);
  });

  it('replay of the 029 mistake: the new rule before clearing old food gifts fails; the fixed order passes', async () => {
    const before029 = '028_reduce_and_direct_id.sql';
    const oldGift = async (c: pg.Client) => {
      await c.query('BEGIN');
      await c.query(`SET LOCAL session_replication_role = replica`);
      await c.query(`INSERT INTO bonuses (title, asset, amount, target, driver_ids, starts_at, status, created_by, food_kind_id, food_valid_hours)
                     VALUES ('هدية قديمة', 'FOOD', 3, 'list', ARRAY[gen_random_uuid()], now(), 'ended', gen_random_uuid(), gen_random_uuid(), 168)`);
      await c.query('COMMIT');
    };
    const wrong = dirWith({ '029_bonus_food_no_expiry.sql': `ALTER TABLE bonuses DROP CONSTRAINT bonuses_food;
ALTER TABLE bonuses ADD CONSTRAINT bonuses_food CHECK ((asset = 'FOOD') = (food_kind_id IS NOT NULL) AND food_valid_hours IS NULL);
UPDATE bonuses SET food_valid_hours = NULL WHERE food_valid_hours IS NOT NULL;` });
    await migrate(URL, 'tf_app_dev', () => undefined, { upTo: before029 });
    await withDb(oldGift);
    await expect(migrate(URL, 'tf_app_dev', () => undefined, { dir: wrong, upTo: '029_bonus_food_no_expiry.sql' })).rejects.toThrow(/bonuses_food/);
    // The real 029 (fixed) passes on the same data, and the old gift no longer ends.
    expect(await migrate(URL, 'tf_app_dev', () => undefined, { upTo: '029_bonus_food_no_expiry.sql' })).toEqual(['029_bonus_food_no_expiry.sql']);
    await withDb(async (c) => {
      expect((await c.query(`SELECT food_valid_hours FROM bonuses`)).rows).toEqual([{ food_valid_hours: null }]);
    });
  });

  it('the fixture is not stale: it was made at a migration that still exists', () => {
    expect(readdirSync(MIGRATIONS)).toContain(fixture.base);
  });
});
