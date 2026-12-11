import type { Request } from 'express';
import { DomainError } from '@tf/domain';
import type { AuditActor } from '../services/audit.js';

export function actorOf(req: Request): AuditActor {
  return { userId: req.auth?.userId, role: req.auth?.role, deviceId: req.auth?.deviceId, ip: req.ip, requestId: String((req as any).id ?? '') };
}

export function idempotencyKey(req: Request): string {
  const k = req.header('Idempotency-Key');
  if (!k || k.length > 100 || !/^[A-Za-z0-9_\-:.]+$/.test(k)) {
    throw new DomainError('VALIDATION_FAILED', 'Idempotency-Key header required', { field: 'Idempotency-Key' });
  }
  return k;
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function uuidParam(req: Request, name = 'id'): string {
  const v = req.params[name];
  if (!v || !UUID.test(v)) throw new DomainError('NOT_FOUND', 'Not found');
  return v;
}
