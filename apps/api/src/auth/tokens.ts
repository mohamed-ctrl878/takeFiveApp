import { jwtVerify, SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';
import { DomainError } from '@tf/domain';
import { config } from '../config.js';
import { CommitThenThrow, one, type Db } from '../db.js';
import { randomToken, sha256 } from '../lib/crypto.js';

export type Role = 'owner' | 'admin' | 'scanner' | 'driver';
/** 'full' normal session; 'mfa_setup' may only enrol TOTP. */
export type Scope = 'full' | 'mfa_setup';

export interface AccessClaims {
  sub: string;
  role: Role;
  scope: Scope;
  /** scanner device id, for staff sessions on a scanner device */
  did?: string;
}

export async function signAccessToken(c: AccessClaims): Promise<string> {
  return new SignJWT({ role: c.role, scope: c.scope, ...(c.did ? { did: c.did } : {}) })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(c.sub)
    .setIssuedAt()
    .setIssuer('takefive')
    .setAudience('takefive-api')
    .setExpirationTime(`${config.accessTokenTtlSec}s`)
    .sign(config.jwtSecret);
}

export async function verifyAccessToken(token: string): Promise<AccessClaims> {
  try {
    const { payload } = await jwtVerify(token, config.jwtSecret, { issuer: 'takefive', audience: 'takefive-api', algorithms: ['HS256'] });
    return { sub: String(payload.sub), role: payload.role as Role, scope: (payload.scope as Scope) ?? 'full', did: payload.did as string | undefined };
  } catch {
    throw new DomainError('UNAUTHENTICATED', 'Invalid or expired token');
  }
}

export interface TokenPair { access_token: string; refresh_token: string; expires_in: number }

export async function issueTokens(c: Db, claims: AccessClaims, familyId: string = randomUUID()): Promise<TokenPair> {
  const refresh = randomToken(32);
  await c.query(
    `INSERT INTO refresh_tokens (user_id, family_id, token_hash, device_id, expires_at)
     VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5))`,
    [claims.sub, familyId, sha256(refresh), claims.did ?? null, config.refreshTokenTtlSec],
  );
  return { access_token: await signAccessToken(claims), refresh_token: refresh, expires_in: config.accessTokenTtlSec };
}

const REUSE_GRACE_MS = 60_000;

/** Rotating refresh with reuse detection: presenting a used token revokes the whole family. */
export async function rotateRefresh(c: Db, refresh: string): Promise<TokenPair> {
  const row = await one(c,
    `SELECT rt.*, u.role, u.status, u.totp_enabled FROM refresh_tokens rt JOIN users u ON u.id = rt.user_id
     WHERE rt.token_hash = $1 FOR UPDATE OF rt`, [sha256(refresh)]);
  if (!row) throw new DomainError('UNAUTHENTICATED', 'Unknown refresh token');
  // A response lost in transit (or two tabs refreshing at once) re-presents the token just rotated:
  // within a short grace window continue the same family instead of treating it as theft.
  if (row.used_at && !row.revoked_at && Date.now() - new Date(row.used_at).getTime() < REUSE_GRACE_MS
      && row.status !== 'suspended' && row.status !== 'closed') {
    const scope: Scope = (row.role === 'owner' || row.role === 'admin') && !row.totp_enabled ? 'mfa_setup' : 'full';
    return issueTokens(c, { sub: row.user_id, role: row.role, scope, did: row.device_id ?? undefined }, row.family_id);
  }
  if (row.used_at || row.revoked_at) {
    await c.query(`UPDATE refresh_tokens SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL`, [row.family_id]);
    throw new CommitThenThrow(new DomainError('UNAUTHENTICATED', 'Refresh token reuse detected'));
  }
  if (new Date(row.expires_at) < new Date()) throw new DomainError('UNAUTHENTICATED', 'Refresh token expired');
  if (row.status === 'suspended' || row.status === 'closed') throw new DomainError('UNAUTHENTICATED', 'Account disabled');
  await c.query(`UPDATE refresh_tokens SET used_at = now() WHERE id = $1`, [row.id]);
  const scope: Scope = (row.role === 'owner' || row.role === 'admin') && !row.totp_enabled ? 'mfa_setup' : 'full';
  return issueTokens(c, { sub: row.user_id, role: row.role, scope, did: row.device_id ?? undefined }, row.family_id);
}

export async function revokeRefresh(c: Db, refresh: string): Promise<void> {
  await c.query(
    `UPDATE refresh_tokens SET revoked_at = now()
     WHERE family_id = (SELECT family_id FROM refresh_tokens WHERE token_hash = $1) AND revoked_at IS NULL`,
    [sha256(refresh)]);
}
