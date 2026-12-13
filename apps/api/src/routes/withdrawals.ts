import { Router } from 'express';
import { z } from 'zod';
import { many, pool, tx } from '../db.js';
import { h } from '../http/async.js';
import { actorOf, uuidParam } from '../http/ctx.js';
import { audit } from '../services/audit.js';
import { emitRealtime } from '../services/notify.js';
import { transitionWithdrawal, withdrawalView } from '../services/withdrawals.js';

/**
 * Withdrawal queue (FR-14), mounted for owner/admin and for cashiers: the parent router checks the role.
 * Every step is audited with the person and, for cashiers, the device.
 */
export const withdrawalRoutes = Router();

withdrawalRoutes.get('/', h(async (req, res) => {
  const q = z.object({ status: z.enum(['pending', 'approved', 'paid', 'rejected', 'cancelled']).optional() }).parse(req.query);
  // Work queues are oldest first; finished requests newest first.
  const open = q.status === 'pending' || q.status === 'approved';
  const rows = await many(pool,
    `SELECT id FROM withdrawals WHERE ($1::text IS NULL OR status = $1) ORDER BY created_at ${open ? 'ASC' : 'DESC'} LIMIT 200`, [q.status ?? null]);
  const c = await pool.connect();
  try {
    const out = [];
    for (const r of rows) out.push(await withdrawalView(c, r.id, false, true));
    res.json(out);
  } finally { c.release(); }
}));

withdrawalRoutes.get('/:id', h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(async (c) => {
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
    const r = await tx((c) => transitionWithdrawal(c, {
      id: uuidParam(req), action, actor: actorOf(req), reason: b.reason, bankReference: b.bank_reference,
    }));
    emitRealtime(r.realtime);
    res.json(r.withdrawal);
  }));
}
