import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');

/**
 * Creates the runtime role (if missing) and applies pending SQL migrations as the owner.
 * `opts.dir`: another folder of migrations (tests); `opts.upTo`: stop after this file (tests start from an older schema).
 * Returns the files applied now.
 */
export async function migrate(ownerUrl: string, appPassword: string, log: (m: string) => void = console.log,
  opts: { dir?: string; upTo?: string } = {}): Promise<string[]> {
  const dir = opts.dir ?? MIGRATIONS_DIR;
  const done: string[] = [];
  const c = new pg.Client({ connectionString: ownerUrl });
  await c.connect();
  try {
    await c.query('SELECT pg_advisory_lock(727274)');
    const role = await c.query(`SELECT 1 FROM pg_roles WHERE rolname = 'tf_app'`);
    if (role.rowCount === 0) {
      await c.query(`CREATE ROLE tf_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD '${appPassword.replace(/'/g, "''")}'`);
      log('created role tf_app');
    }
    await c.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const applied = new Set((await c.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort().filter((f) => !opts.upTo || f <= opts.upTo);
    for (const f of files) {
      if (applied.has(f)) continue;
      const sql = readFileSync(join(dir, f), 'utf8');
      await c.query('BEGIN');
      try {
        await c.query(sql);
        await c.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
        await c.query('COMMIT');
        log(`applied ${f}`);
        done.push(f);
      } catch (e) {
        await c.query('ROLLBACK');
        throw new Error(`migration ${f} failed: ${(e as Error).message}`);
      }
    }
  } finally {
    await c.query('SELECT pg_advisory_unlock(727274)').catch(() => undefined);
    await c.end();
  }
  return done;
}
