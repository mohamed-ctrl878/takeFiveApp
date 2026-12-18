import { Router } from 'express';
import { z } from 'zod';
import { tx } from '../db.js';
import { h } from '../http/async.js';
import { actorOf } from '../http/ctx.js';
import { auth, requireAuth } from '../auth/middleware.js';
import { emitRealtime } from '../services/notify.js';
import { bootstrap, processEvents, type SyncEvent } from '../services/sync.js';

export const syncRouter = Router();

syncRouter.get('/bootstrap', requireAuth(['scanner']), h(async (req, res) => {
  const q = z.object({ cursor: z.string().datetime().optional() }).parse(req.query);
  const a = auth(req);
  const data = await tx((c) => bootstrap(c, a.deviceId!, q.cursor ? new Date(q.cursor) : null));
  // Who is signed in now: the app follows a new name or station set by the administration without signing in again.
  res.json({ ...data, me: { id: a.userId, name: a.name, station: a.station ?? 'gate' } });
}));

const eventSchema = z.object({
  client_event_id: z.string().uuid(),
  type: z.enum(['REWARD', 'PURCHASE']),
  device_id: z.string().uuid(),
  scanner_member_id: z.string().uuid(),
  occurred_at: z.string().datetime(),
  rules_version: z.number().int().optional(),
  driver_proof: z.object({ qr: z.string().max(1024) }),
  payload: z.object({
    outcome: z.enum(['NONE', 'POINTS', 'POINTS_AND_CASH']).optional(),
    vehicle_class_id: z.string().uuid().optional(),
    nationality_id: z.string().uuid().optional(),
    items: z.array(z.object({ item_id: z.string().uuid(), qty: z.number().int().min(1).max(100) })).max(50).optional(),
    pay_asset: z.enum(['POINTS', 'EGP']).optional(),
    evidence_key: z.string().max(200).optional(),
  }),
});

/** Revoked devices may still upload: events after the revocation time are flagged DEVICE_REVOKED. */
syncRouter.post('/events', requireAuth(['scanner'], { allowRevokedDevice: true }), h(async (req, res) => {
  const b = z.object({ events: z.array(eventSchema).min(1).max(200) }).parse(req.body);
  const a = auth(req);
  const r = await tx((c) => processEvents(c, {
    userId: a.userId, deviceId: a.deviceId!, deviceRevokedAt: a.deviceRevoked ? a.deviceRevokedAt ?? new Date(0) : null, station: a.station, actor: actorOf(req),
  }, b.events as SyncEvent[]));
  emitRealtime(r.realtime);
  const summary = { accepted: 0, flagged: 0, retry: 0 };
  for (const x of r.results) summary[x.status]++;
  res.json({ results: r.results, summary, server_time: new Date().toISOString() });
}));
