import { Router, type Request } from 'express';
import { DomainError } from '@tf/domain';
import { auth } from '../auth/middleware.js';
import { z } from 'zod';
import { many, one, pool, tx, type Db } from '../db.js';
import { h } from '../http/async.js';
import { actorOf, uuidParam } from '../http/ctx.js';
import { audit } from '../services/audit.js';
import { branchOf, scopeOf } from '../services/branches.js';
import { emitRealtime } from '../services/notify.js';
import { transitionWithdrawal, withdrawalView } from '../services/withdrawals.js';

/**
 * Withdrawal queue (FR-14), mounted for owner/admin and for cashiers: the parent router checks the role.
 * Every step is audited with the person and, for cashiers, the device.
 */
export const withdrawalRoutes = Router();

/**
 * The branch the caller is kept to: a cashier's own branch, a branch manager's branch, or null (all branches).
 * A request from the driver app belongs to no branch and is open to everyone here; one paid at a counter belongs to that branch.
 */
async function branchScope(c: Db, req: Request): Promise<string | null> {
  return auth(req).role === 'scanner' ? branchOf(c, auth(req).userId) : scopeOf(req);
}
async function assertWithdrawalInScope(c: Db, req: Request, id: string) {
  const mine = await branchScope(c, req);
  if (!mine) return;
  const w = await one(c, `SELECT branch_id FROM withdrawals WHERE id = $1`, [id]);
  if (w?.branch_id && w.branch_id !== mine) throw new DomainError('OTHER_BRANCH', 'Not your branch');
}

withdrawalRoutes.get('/', h(async (req, res) => {
  const q = z.object({ status: z.enum(['pending', 'approved', 'paid', 'rejected', 'cancelled']).optional() }).parse(req.query);
  // Work queues are oldest first; finished requests newest first.
  const open = q.status === 'pending' || q.status === 'approved';
  const c = await pool.connect();
  try {
    const mine = await branchScope(c, req);
    const rows = await many(c,
      `SELECT id FROM withdrawals WHERE ($1::text IS NULL OR status = $1) AND ($2::uuid IS NULL OR branch_id IS NULL OR branch_id = $2)
       ORDER BY created_at ${open ? 'ASC' : 'DESC'} LIMIT 200`, [q.status ?? null, mine]);
    const out = [];
    for (const r of rows) out.push(await withdrawalView(c, r.id, false, true));
    res.json(out);
  } finally { c.release(); }
}));

withdrawalRoutes.get('/:id', h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(async (c) => {
    await assertWithdrawalInScope(c, req, id);
    const w = await withdrawalView(c, id, true, true);
    await audit(c, actorOf(req), 'withdrawal.pii_read', 'withdrawal', id);
    return w;
  }));
}));

for (const [path, action] of [['approve', 'approve'], ['paid', 'pay'], ['reject', 'reject']] as const) {
  withdrawalRoutes.post(`/:id/${path}`, h(async (req, res) => {
    const b = z.object({
      reason: z.string().trim().max(500).optional(),
      bank_reference: z.string().trim().max(100).optional(),
    }).parse(req.body ?? {});
    const r = await tx(async (c) => {
      await assertWithdrawalInScope(c, req, uuidParam(req));
      return transitionWithdrawal(c, { id: uuidParam(req), action, actor: actorOf(req), reason: b.reason, bankReference: b.bank_reference });
    });
    emitRealtime(r.realtime);
    res.json(r.withdrawal);
  }));
}
