import type { Db } from '../db.js';

export interface AuditActor { userId?: string; role?: string; deviceId?: string; ip?: string; requestId?: string }

/** Doc 05 §7: every state-changing action writes an append-only audit row. */
export async function audit(
  c: Db, actor: AuditActor, action: string, entityType: string, entityId: string | null, diff: object = {},
): Promise<void> {
  await c.query(
    `INSERT INTO audit_logs (actor_id, actor_role, action, entity_type, entity_id, diff, ip, device_id, request_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [actor.userId ?? null, actor.role ?? null, action, entityType, entityId, JSON.stringify(diff), actor.ip ?? null, actor.deviceId ?? null, actor.requestId ?? null],
  );
}
