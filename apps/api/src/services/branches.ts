import type { Request, RequestHandler } from 'express';
import { DomainError } from '@tf/domain';
import { many, one, type Db } from '../db.js';
import { auth } from '../auth/middleware.js';

/**
 * Branches of the rest. Cashiers work in one branch; whatever they record belongs to it (stamped by the database).
 * An admin tied to a branch (a branch manager) sees and decides only that branch's records; the owner and untied
 * admins see all branches and may filter by one.
 */

/** The admin's own branch, or null when they see all branches. */
export const scopeOf = (req: Request): string | null => (auth(req).role === 'owner' ? null : auth(req).branchId ?? null);

/** The branch a list shows: a branch manager's own branch, otherwise the branch asked for (or all). */
export function listBranch(req: Request, asked?: string | null): string | null {
  const mine = scopeOf(req);
  if (mine && asked && asked !== mine) throw new DomainError('OTHER_BRANCH', 'Not your branch');
  return mine ?? asked ?? null;
}

/** Throws unless the record (by id in `table`) belongs to the admin's branch. Unknown ids are NOT_FOUND. */
export async function assertInScope(c: Db, req: Request, table: string, id: string): Promise<string> {
  const r = await one(c, `SELECT branch_id FROM ${table} WHERE id = $1`, [id]);
  if (!r) throw new DomainError('NOT_FOUND');
  const mine = scopeOf(req);
  if (mine && r.branch_id !== mine) throw new DomainError('OTHER_BRANCH', 'Not your branch');
  return r.branch_id;
}

/** The branch a cashier works in (the main branch for anyone without one): where what they record belongs. */
export async function branchOf(c: Db, userId: string): Promise<string> {
  return (await one(c, `SELECT COALESCE((SELECT branch_id FROM users WHERE id = $1), main_branch()) AS id`, [userId])).id;
}

/** Checks branch ids from a form (where a bonus or an addition may be used); returns them sorted. */
export async function assertBranches(c: Db, ids: string[]): Promise<string[]> {
  const set = [...new Set(ids.map((x) => x.toLowerCase()))].sort();
  if (!set.length) return set;
  const n = (await one(c, `SELECT count(*)::int AS n FROM branches WHERE id = ANY($1::uuid[])`, [set])).n;
  if (n !== set.length) throw new DomainError('VALIDATION_FAILED', 'Unknown branch', { field: 'branch_ids' });
  return set;
}

/** For settings shared by every branch (prices, rewards, kinds, reasons...): not for a branch manager. */
export const allBranches: RequestHandler = (req, _res, next) => {
  next(scopeOf(req) ? new DomainError('FORBIDDEN', 'Branch managers cannot change what all branches share') : undefined);
};

export async function listBranches(c: Db) {
  return many(c,
    `SELECT b.id, b.name_ar, b.address, b.phone, b.active, b.sort, b.created_at, b.id = main_branch() AS main,
       (SELECT count(*) FROM users u WHERE u.branch_id = b.id AND u.role = 'scanner' AND u.status = 'active')::int AS cashiers,
       (SELECT count(*) FROM users u WHERE u.branch_id = b.id AND u.role = 'admin' AND u.status = 'active')::int AS admins,
       (SELECT count(*) FROM scanner_devices d WHERE d.branch_id = b.id AND d.status = 'active')::int AS devices
     FROM branches b ORDER BY b.active DESC, b.sort, b.name_ar`);
}

/** The branch a new cashier or tablet goes to: the one asked for, else the admin's own, else the main branch. */
export async function branchFor(c: Db, req: Request, asked?: string | null): Promise<string> {
  const id = listBranch(req, asked) ?? (await one(c, `SELECT main_branch() AS id`)).id;
  const b = await one(c, `SELECT id, active FROM branches WHERE id = $1`, [id]);
  if (!b) throw new DomainError('VALIDATION_FAILED', 'Unknown branch', { field: 'branch_id' });
  if (!b.active) throw new DomainError('BRANCH_INACTIVE', 'This branch is stopped');
  return b.id;
}
