import pg from 'pg';
import { config } from './config.js';

// bigint (int8) -> number. All money/points values stay far below 2^53.
pg.types.setTypeParser(20, (v) => Number(v));

export type Db = pg.PoolClient;

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 20 });

/**
 * Throw this inside tx() to COMMIT the work done so far and then raise `inner`.
 * Used for security bookkeeping that must persist even though the request fails
 * (failed OTP attempts, failed logins, refresh-token family revocation).
 */
export class CommitThenThrow extends Error {
  constructor(public readonly inner: unknown) { super('commit-then-throw'); }
}

/** Runs fn in a transaction. Retries on serialization failure / deadlock. */
export async function tx<T>(fn: (c: Db) => Promise<T>, retries = 3): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const r = await fn(c);
      await c.query('COMMIT');
      return r;
    } catch (e) {
      if (e instanceof CommitThenThrow) {
        await c.query('COMMIT');
        throw e.inner;
      }
      await c.query('ROLLBACK').catch(() => undefined);
      const code = (e as { code?: string }).code;
      if ((code === '40001' || code === '40P01') && attempt < retries) continue;
      throw e;
    } finally {
      c.release();
    }
  }
}

/** Runs fn inside a savepoint of an open transaction; rolls back only that part on error. */
export async function savepoint<T>(c: Db, name: string, fn: () => Promise<T>): Promise<T> {
  await c.query(`SAVEPOINT ${name}`);
  try {
    const r = await fn();
    await c.query(`RELEASE SAVEPOINT ${name}`);
    return r;
  } catch (e) {
    await c.query(`ROLLBACK TO SAVEPOINT ${name}`);
    throw e;
  }
}

export async function one<T = any>(c: Db | pg.Pool, sql: string, params: unknown[] = []): Promise<T | undefined> {
  const r = await c.query(sql, params);
  return r.rows[0] as T | undefined;
}

export async function many<T = any>(c: Db | pg.Pool, sql: string, params: unknown[] = []): Promise<T[]> {
  const r = await c.query(sql, params);
  return r.rows as T[];
}
