import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { DomainError } from '@tf/domain';
import { one, pool } from '../db.js';
import { verifyAccessToken, type Role, type Scope } from './tokens.js';

export interface AuthContext {
  userId: string;
  role: Role;
  scope: Scope;
  /** Cashiers only: 'gate' scans arrivals and pays; 'food' and 'drinks' are the two kitchen counters. */
  station?: 'gate' | 'food' | 'drinks';
  /** Cashiers: the branch they work in. Admins: their branch when tied to one (a branch manager); null = all branches. */
  branchId?: string | null;
  deviceId?: string;
  /** true when the scanner device has been revoked (only sync uploads are allowed then) */
  deviceRevoked?: boolean;
  deviceRevokedAt?: Date;
  name: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express { interface Request { auth?: AuthContext } }
}

export function auth(req: Request): AuthContext {
  if (!req.auth) throw new DomainError('UNAUTHENTICATED');
  return req.auth;
}

interface Opts { scope?: Scope; allowRevokedDevice?: boolean; allowPendingDriver?: boolean }

/**
 * Verifies the bearer token and re-reads the user (and scanner device) on every request,
 * so suspensions and device revocations take effect immediately. Fails closed.
 */
export function requireAuth(roles: Role[], opts: Opts = {}): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    (async () => {
      const header = req.headers.authorization;
      if (!header?.startsWith('Bearer ')) throw new DomainError('UNAUTHENTICATED', 'Missing bearer token');
      const claims = await verifyAccessToken(header.slice(7));
      if ((opts.scope ?? 'full') !== claims.scope) throw new DomainError('FORBIDDEN', claims.scope === 'mfa_setup' ? 'MFA setup required' : 'Wrong token scope');
      if (!roles.includes(claims.role)) throw new DomainError('FORBIDDEN', 'Role not allowed');
      const u = await one(pool,
        `SELECT u.id, u.role, u.status, u.name, u.station, u.branch_id, b.active AS branch_active
         FROM users u LEFT JOIN branches b ON b.id = u.branch_id WHERE u.id = $1`, [claims.sub]);
      if (!u || u.role !== claims.role) throw new DomainError('UNAUTHENTICATED');
      const okStatus = u.status === 'active' || (opts.allowPendingDriver && u.status === 'pending');
      if (!okStatus) throw new DomainError('FORBIDDEN', `Account is ${u.status}`);
      if (u.branch_id && u.branch_active === false) throw new DomainError('BRANCH_INACTIVE', 'This branch is stopped');
      const ctx: AuthContext = { userId: u.id, role: u.role, scope: claims.scope, name: u.name, branchId: u.branch_id ?? null };
      if (claims.role === 'scanner') {
        ctx.station = u.station;
        if (!claims.did) throw new DomainError('UNAUTHENTICATED', 'Scanner session without device');
        const d = await one(pool,
          `SELECT d.status, d.revoked_at, b.user_id IS NOT NULL AS bound FROM scanner_devices d
           LEFT JOIN staff_device_bindings b ON b.device_id = d.id AND b.user_id = $2 WHERE d.id = $1`, [claims.did, u.id]);
        if (!d || !d.bound) throw new DomainError('FORBIDDEN', 'Device not bound to this staff member');
        if (d.status !== 'active') {
          if (!opts.allowRevokedDevice) throw new DomainError('DEVICE_REVOKED');
          ctx.deviceRevoked = true;
          ctx.deviceRevokedAt = d.revoked_at;
        }
        ctx.deviceId = claims.did;
        pool.query(`UPDATE scanner_devices SET last_seen_at = now() WHERE id = $1`, [claims.did]).catch(() => undefined);
      }
      req.auth = ctx;
    })().then(() => next(), next);
  };
}

export const isKitchen = (s?: string | null) => s === 'food' || s === 'drinks';

/** Use after requireAuth(['scanner']): keeps each kind of cashier to its own endpoints. 'kitchen' = food or drinks. */
export function requireStation(station: 'gate' | 'kitchen'): RequestHandler {
  return (req, _res, next) => {
    const s = auth(req).station;
    next((station === 'kitchen' ? isKitchen(s) : s === station) ? undefined : new DomainError('FORBIDDEN', `Only ${station} cashiers can do this`));
  };
}
