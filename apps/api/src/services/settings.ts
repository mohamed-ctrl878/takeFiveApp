import { mergeSettings, withBranch, type RestSettings } from '@tf/domain';
import type pg from 'pg';
import { one, type Db } from '../db.js';

export interface RestInfo { name: string; timezone: string; settings: RestSettings }

/**
 * The rest's settings. With a branch: the shared settings with that branch's own values on top
 * (the wait between visits, cashier limits, food validity...: whatever the branch set for itself).
 */
export async function getRest(c: Db | pg.Pool, branchId?: string | null): Promise<RestInfo> {
  const r = await one(c,
    `SELECT s.name, s.timezone, s.settings, b.settings AS own FROM rest_settings s LEFT JOIN branches b ON b.id = $1::uuid WHERE s.id = 1`,
    [branchId ?? null]);
  const shared = mergeSettings(r.settings);
  return { name: r.name, timezone: r.timezone, settings: r.own ? withBranch(shared, r.own) : shared };
}

/** Every branch (stopped ones too: their tablets may still upload) with its settings: shared values with its own on top. */
export async function branchesSettings(c: Db | pg.Pool): Promise<{ id: string; settings: RestSettings }[]> {
  const r = await one(c, `SELECT settings FROM rest_settings WHERE id = 1`);
  const shared = mergeSettings(r.settings);
  const rows = (await (c as Db).query(`SELECT id, settings FROM branches ORDER BY created_at, id`)).rows;
  return rows.map((b) => ({ id: b.id as string, settings: withBranch(shared, b.settings) }));
}

/** Settings of the branch a cashier works in (shared ones for anyone without a branch). */
export async function restFor(c: Db | pg.Pool, userId: string | null | undefined): Promise<RestInfo> {
  if (!userId) return getRest(c);
  const u = await one(c, `SELECT branch_id FROM users WHERE id = $1`, [userId]);
  return getRest(c, u?.branch_id ?? null);
}
