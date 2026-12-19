import type pg from 'pg';
import { many, type Db } from '../db.js';

export interface AuditActor { userId?: string; role?: string; deviceId?: string; ip?: string; requestId?: string; /** Printed card used for this operation. */ cardSerial?: number;
  /** Manual identification (driver without phone or card) used for this operation. */ manualId?: string }

/** Doc 05 §7: every state-changing action writes an append-only audit row. */
export async function audit(
  c: Db, actor: AuditActor, action: string, entityType: string, entityId: string | null, diff: object = {},
): Promise<void> {
  await c.query(
    `INSERT INTO audit_logs (actor_id, actor_role, action, entity_type, entity_id, diff, ip, device_id, request_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [actor.userId ?? null, actor.role ?? null, action, entityType, entityId, JSON.stringify({ ...diff, ...(actor.cardSerial ? { card_serial: actor.cardSerial } : {}), ...(actor.manualId ? { manual_id: actor.manualId } : {}) }), actor.ip ?? null, actor.deviceId ?? null, actor.requestId ?? null],
  );
}

/**
 * Audit rows with everything needed to read them: who it was about (`target`), the cashier and device involved, and the
 * amounts (`about`). Resolved from the linked record at read time, so rows written before this existed are detailed too.
 */
export function listAudit(c: Db | pg.Pool, q: { cursor?: number; entityType?: string; action?: string; limit: number }) {
  const ref = (type: string) => `CASE WHEN a.entity_type = '${type}' THEN a.entity_id::uuid END`;
  return many(c as Db,
    `WITH a AS (
       SELECT * FROM audit_logs
       WHERE ($1::bigint IS NULL OR id < $1) AND ($2::text IS NULL OR entity_type = $2) AND ($3::text IS NULL OR action = $3)
       ORDER BY id DESC LIMIT $4)
     SELECT a.*, u.name AS actor_name,
       CASE WHEN t.id IS NOT NULL THEN jsonb_build_object('id', t.id, 'name', t.name, 'role', t.role, 'type', p.member_type) END AS target,
       jsonb_strip_nulls(jsonb_build_object(
         'cashier', s.name, 'device', sd.name, 'kid', dd.kid, 'item', ci.name_ar, 'vehicle_class', vc.name_ar, 'nationality', n.name_ar,
         'staff', (SELECT jsonb_agg(x.name ORDER BY x.name) FROM users x WHERE a.diff->'staff_ids' ? x.id::text),
         'asset', COALESCE(o.pay_asset, CASE WHEN w.id IS NOT NULL THEN 'EGP' END, g.asset, al.details->>'asset'),
         'amount', COALESCE(o.total, w.amount_minor, g.amount, CASE WHEN al.details ? 'asset' THEN (al.details->>'amount')::bigint END),
         'receipt_no', o.receipt_no, 'method', w.method, 'reference', COALESCE(w.paid_reference, w.reference), 'bank_reference', w.bank_reference, 'grant_reason', g.reason,
         'items', (SELECT jsonb_agg(jsonb_build_object('name', i.name_snapshot, 'qty', i.qty)) FROM order_items i WHERE i.order_id = o.id),
         'rule', al.rule, 'flag_type', f.type, 'flag_reason', f.reason_code,
         'flag_outcome', f.payload->'payload'->>'outcome', 'flag_asset', f.payload->'payload'->>'pay_asset')) AS about
     FROM a
     LEFT JOIN users u ON u.id = a.actor_id
     LEFT JOIN withdrawals w ON w.id = ${ref('withdrawal')}
     LEFT JOIN grant_requests g ON g.id = ${ref('grant_request')}
     LEFT JOIN orders o ON o.id = ${ref('order')}
     LEFT JOIN visits v ON v.id = ${ref('visit')}
     LEFT JOIN cards k ON k.id = ${ref('card')}
     LEFT JOIN driver_devices dd ON dd.id = ${ref('driver_device')}
     LEFT JOIN flagged_events f ON f.id = ${ref('flagged_event')}
     LEFT JOIN anomaly_alerts al ON al.id = ${ref('anomaly_alert')}
     LEFT JOIN catalog_items ci ON ci.id = ${ref('catalog_item')}
     LEFT JOIN vehicle_nationality_rates vr ON vr.id = ${ref('vehicle_rate')}
     LEFT JOIN vehicle_classes vc ON vc.id = COALESCE(${ref('vehicle_class')}, vr.vehicle_class_id, v.vehicle_class_id, (f.payload->'payload'->>'vehicle_class_id')::uuid)
       AND (vc.member_type = 'driver' OR a.entity_type = 'vehicle_class')
     LEFT JOIN nationalities n ON n.id = COALESCE(${ref('nationality')}, vr.nationality_id, v.nationality_id, (f.payload->'payload'->>'nationality_id')::uuid)
     LEFT JOIN scanner_devices sd ON sd.id = COALESCE(${ref('scanner_device')}, o.device_id, v.device_id, f.device_id, g.device_id, CASE WHEN w.id IS NOT NULL THEN a.device_id END)
     LEFT JOIN users s ON s.id = COALESCE(o.scanner_id, v.scanner_id, f.scanner_id, g.requested_by)
     LEFT JOIN users t ON t.id = COALESCE(${ref('driver')}, ${ref('user')}, w.driver_id, g.driver_id, o.driver_id, v.driver_id, dd.user_id, k.user_id, f.driver_id, al.subject_id)
     LEFT JOIN driver_profiles p ON p.user_id = t.id
     ORDER BY a.id DESC`,
    [q.cursor ?? null, q.entityType ?? null, q.action ?? null, q.limit]);
}
