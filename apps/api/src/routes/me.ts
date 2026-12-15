import { Router } from 'express';
import { z } from 'zod';
import { DomainError } from '@tf/domain';
import { one, pool, tx } from '../db.js';
import { h } from '../http/async.js';
import { uuidParam } from '../http/ctx.js';
import { auth, requireAuth } from '../auth/middleware.js';
import { config } from '../config.js';
import { enqueue } from '../services/notify.js';

/** For every signed-in person (driver, cashier, admin): system notifications on this device, and one notification. */
export const meRouter = Router();
meRouter.use(requireAuth(['driver', 'scanner', 'admin', 'owner'], { allowPendingDriver: true }));

/** One of my notifications, to show and sound when it arrives over the socket. */
meRouter.get('/notifications/:id', h(async (req, res) => {
  const n = await one(pool, `SELECT id, kind, title, body, data, created_at FROM notifications WHERE id = $1 AND user_id = $2`, [uuidParam(req), auth(req).userId]);
  if (!n) throw new DomainError('NOT_FOUND', 'Notification not found');
  res.json(n);
}));

/** Web Push: the app subscribes with the server's VAPID public key (null when push is not configured). */
meRouter.get('/push/key', h(async (_req, res) => {
  res.json({ public_key: config.vapid.publicKey && config.vapid.privateKey ? config.vapid.publicKey : null });
}));

const pushSub = z.object({
  endpoint: z.string().url().max(1000).refine((u) => u.startsWith('https://'), 'push endpoint must be https'),
  keys: z.object({ p256dh: z.string().min(16).max(200), auth: z.string().min(8).max(100) }),
});
meRouter.post('/push/subscribe', h(async (req, res) => {
  const b = pushSub.parse(req.body);
  await pool.query(
    `INSERT INTO push_subscriptions (user_id, endpoint, keys) VALUES ($1,$2,$3)
     ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, keys = EXCLUDED.keys`,
    [auth(req).userId, b.endpoint, JSON.stringify(b.keys)]);
  res.status(204).end();
}));

meRouter.post('/push/unsubscribe', h(async (req, res) => {
  const b = z.object({ endpoint: z.string().max(1000) }).parse(req.body);
  await pool.query(`DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2`, [auth(req).userId, b.endpoint]);
  res.status(204).end();
}));

/** Sends a test notification to my own devices (at most one every 10 seconds). */
const lastTest = new Map<string, number>();
meRouter.post('/push/test', h(async (req, res) => {
  const me = auth(req).userId;
  if (Date.now() - (lastTest.get(me) ?? 0) < 10_000) throw new DomainError('RATE_LIMITED', 'Wait a few seconds');
  lastTest.set(me, Date.now());
  if (!(config.vapid.publicKey && config.vapid.privateKey)) throw new DomainError('PUSH_NOT_CONFIGURED', 'Push is not configured on the server');
  const subs = await one(pool, `SELECT count(*)::int AS n FROM push_subscriptions WHERE user_id = $1`, [me]);
  if (!subs.n) throw new DomainError('PUSH_NOT_SUBSCRIBED', 'This account has no device with notifications on');
  await tx((c) => enqueue(c, 'notify.push', { user_id: me, kind: 'test', title: 'إشعار تجريبي', body: 'الإشعارات تعمل على هذا الجهاز ✅', data: {} }));
  res.json({ devices: subs.n });
}));
