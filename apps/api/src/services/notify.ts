import { EventEmitter } from 'node:events';
import type { Db } from '../db.js';
import { driverView, maskNotice, MASKED_KINDS } from './driver-view.js';

/**
 * In-app notification + outbox row in the same DB transaction (transactional outbox).
 * The worker delivers outbox rows to push/SMS; the API emits realtime events after commit.
 */
export async function notifyUser(
  c: Db, userId: string, kind: string, title: string, body: string, data: Record<string, unknown> = {},
): Promise<void> {
  // A driver is not told amounts the administration hides from the app (the push carries the same text).
  if (MASKED_KINDS.has(kind)) ({ body, data } = maskNotice(await driverView(c), { kind, title, body, data }));
  await c.query(`INSERT INTO notifications (user_id, kind, title, body, data) VALUES ($1,$2,$3,$4,$5)`,
    [userId, kind, title, body, JSON.stringify(data)]);
  await c.query(`INSERT INTO outbox_events (topic, payload) VALUES ('notify.push', $1)`,
    [JSON.stringify({ user_id: userId, kind, title, body, data })]);
}

export async function enqueue(c: Db, topic: string, payload: Record<string, unknown>): Promise<void> {
  await c.query(`INSERT INTO outbox_events (topic, payload) VALUES ($1, $2)`, [topic, JSON.stringify(payload)]);
}

/** Process-local bus for realtime pushes; wired to Socket.io in realtime.ts. Emit only after COMMIT. */
export const bus = new EventEmitter();
bus.setMaxListeners(100);

export interface RealtimeEvent { userId: string; event: string; data: unknown }
export function emitRealtime(e: RealtimeEvent | RealtimeEvent[]): void {
  for (const x of Array.isArray(e) ? e : [e]) bus.emit('realtime', x);
}
