import { Router } from 'express';
import { z } from 'zod';
import { DomainError } from '@tf/domain';
import { CommitThenThrow, one, tx } from '../db.js';
import { h } from '../http/async.js';
import { actorOf } from '../http/ctx.js';
import { decryptField, encryptField, safeEqual, sha256, verifyPassword } from '../lib/crypto.js';
import { limitBy, RateLimiter } from '../lib/rate-limit.js';
import { newTotpSecret, otpauthUrl, verifyTotp } from '../lib/totp.js';
import { auth, requireAuth } from '../auth/middleware.js';
import { issueTokens, revokeRefresh, rotateRefresh, type Role } from '../auth/tokens.js';
import { audit } from '../services/audit.js';
import { normalizePhone, requestOtp, verifyOtp } from '../services/otp.js';

export const otpIpLimiter = new RateLimiter(20, 60 * 60_000);
export const loginLimiter = new RateLimiter(10, 15 * 60_000);

export const authRouter = Router();

authRouter.post('/otp/request', limitBy(otpIpLimiter, (r) => `otp:${r.ip}`), h(async (req, res) => {
  const b = z.object({ phone: z.string().min(6).max(20), purpose: z.enum(['login', 'withdrawal', 'device']).default('login') }).parse(req.body);
  const phone = normalizePhone(b.phone);
  const r = await tx((c) => requestOtp(c, phone, b.purpose));
  res.status(202).json({ sent: true, phone, ...r });
}));

/** Driver login / sign-up by OTP. A new phone creates a pending driver account (FR-1). */
authRouter.post('/otp/verify', limitBy(loginLimiter, (r) => `otpv:${r.ip}`), h(async (req, res) => {
  const b = z.object({ phone: z.string(), code: z.string().regex(/^\d{6}$/) }).parse(req.body);
  const phone = normalizePhone(b.phone);
  const out = await tx(async (c) => {
    await verifyOtp(c, phone, 'login', b.code);
    let u = await one(c, `SELECT id, role, status FROM users WHERE phone = $1`, [phone]);
    let isNew = false;
    if (!u) {
      u = await one(c, `INSERT INTO users (role, phone, name, status) VALUES ('driver', $1, '', 'pending') RETURNING id, role, status`, [phone]);
      await c.query(`INSERT INTO user_status_events (user_id, status) VALUES ($1, 'pending')`, [u.id]);
      isNew = true;
    }
    if (u.role !== 'driver') throw new DomainError('FORBIDDEN', 'Staff must use staff login');
    if (u.status === 'closed') throw new DomainError('FORBIDDEN', 'Account closed');
    const profile = await one(c, `SELECT verification_status, reject_reason FROM driver_profiles WHERE user_id = $1`, [u.id]);
    await audit(c, { userId: u.id, role: 'driver', ip: req.ip }, 'auth.otp_login', 'user', u.id, { new: isNew });
    const tokens = await issueTokens(c, { sub: u.id, role: 'driver', scope: 'full' });
    return { ...tokens, user: { id: u.id, role: u.role, status: u.status }, registration_required: !profile || profile.verification_status === 'rejected',
      verification_status: profile?.verification_status ?? null, reject_reason: profile?.reject_reason ?? null };
  });
  res.json(out);
}));

/**
 * Staff login (doc 05 §2). Scanners must log in from a registered device bound to them.
 * Owners/admins need TOTP; without enrolment they get an mfa_setup-scoped token only.
 */
authRouter.post('/staff/login', limitBy(loginLimiter, (r) => `staff:${r.ip}`), h(async (req, res) => {
  const b = z.object({
    login: z.string().min(3).max(200), password: z.string().min(1).max(200),
    device_id: z.string().uuid().optional(), device_secret: z.string().max(200).optional(), totp: z.string().optional(),
  }).parse(req.body);
  const login = b.login.includes('@') ? b.login.toLowerCase() : normalizePhone(b.login);
  const out = await tx(async (c) => {
    const u = await one(c,
      `SELECT * FROM users WHERE (email = $1 OR phone = $1) AND role IN ('owner','admin','scanner') FOR UPDATE`, [login]);
    const fail = async (msg = 'Invalid credentials', reason = 'credentials') => {
      if (u) await c.query(
        `UPDATE users SET failed_logins = failed_logins + 1,
           locked_until = CASE WHEN failed_logins + 1 >= 5 THEN now() + make_interval(mins => LEAST(60, 5 * (failed_logins - 3))) ELSE locked_until END
         WHERE id = $1`, [u.id]);
      return new CommitThenThrow(new DomainError('UNAUTHENTICATED', msg, { reason }));
    };
    if (!u) { await verifyPassword(b.password, 'scrypt$AAAA$AAAA'); throw new DomainError('UNAUTHENTICATED', 'Invalid credentials', { reason: 'credentials' }); }
    if (u.locked_until && new Date(u.locked_until) > new Date()) throw new DomainError('RATE_LIMITED', 'Account temporarily locked');
    if (!(await verifyPassword(b.password, u.password_hash))) throw await fail();
    if (u.status !== 'active') throw new DomainError('FORBIDDEN', `Account is ${u.status}`);
    const role = u.role as Role;
    let did: string | undefined;
    if (role === 'scanner') {
      if (!b.device_id || !b.device_secret) throw new DomainError('VALIDATION_FAILED', 'Scanner login requires a registered device');
      const d = await one(c,
        `SELECT d.id, d.secret_hash, d.status FROM scanner_devices d
         JOIN staff_device_bindings sb ON sb.device_id = d.id AND sb.user_id = $2 WHERE d.id = $1`, [b.device_id, u.id]);
      if (!d || !safeEqual(d.secret_hash, sha256(b.device_secret))) throw await fail('Device not authorised for this user', 'device');
      if (d.status !== 'active') throw new DomainError('DEVICE_REVOKED');
      did = d.id;
    }
    let scope: 'full' | 'mfa_setup' = 'full';
    if (role === 'owner' || role === 'admin') {
      if (u.totp_enabled) {
        // Password was right: a missing code is a prompt for step two, not a failed attempt.
        if (!b.totp) throw new DomainError('UNAUTHENTICATED', 'TOTP code required', { reason: 'totp_required' });
        if (!verifyTotp(decryptField(u.totp_secret_enc), b.totp)) throw await fail('Invalid TOTP code', 'totp_invalid');
      } else scope = 'mfa_setup';
    }
    await c.query(`UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = $1`, [u.id]);
    await audit(c, { userId: u.id, role, ip: req.ip, deviceId: did }, 'auth.staff_login', 'user', u.id, { scope });
    const tokens = await issueTokens(c, { sub: u.id, role, scope, did });
    return { ...tokens, scope, user: { id: u.id, role, name: u.name, ...(role === 'scanner' ? { station: u.station as string } : {}) } };
  });
  res.json(out);
}));

authRouter.post('/mfa/setup', requireAuth(['owner', 'admin'], { scope: 'mfa_setup' }), h(async (req, res) => {
  const a = auth(req);
  const secret = newTotpSecret();
  const u = await tx(async (c) => {
    await c.query(`UPDATE users SET totp_secret_enc = $2 WHERE id = $1`, [a.userId, encryptField(secret)]);
    return one(c, `SELECT email, phone FROM users WHERE id = $1`, [a.userId]);
  });
  res.json({ secret, otpauth_url: otpauthUrl(secret, u.email ?? u.phone ?? a.userId) });
}));

authRouter.post('/mfa/confirm', requireAuth(['owner', 'admin'], { scope: 'mfa_setup' }), h(async (req, res) => {
  const b = z.object({ code: z.string() }).parse(req.body);
  const a = auth(req);
  const out = await tx(async (c) => {
    const u = await one(c, `SELECT totp_secret_enc FROM users WHERE id = $1 FOR UPDATE`, [a.userId]);
    if (!u.totp_secret_enc || !verifyTotp(decryptField(u.totp_secret_enc), b.code)) throw new DomainError('OTP_INVALID', 'Invalid code');
    await c.query(`UPDATE users SET totp_enabled = true WHERE id = $1`, [a.userId]);
    await audit(c, actorOf(req), 'auth.mfa_enabled', 'user', a.userId);
    return issueTokens(c, { sub: a.userId, role: a.role, scope: 'full' });
  });
  res.json(out);
}));

authRouter.post('/refresh', h(async (req, res) => {
  const b = z.object({ refresh_token: z.string().min(10) }).parse(req.body);
  res.json(await tx((c) => rotateRefresh(c, b.refresh_token)));
}));

authRouter.post('/logout', h(async (req, res) => {
  const b = z.object({ refresh_token: z.string().min(10) }).parse(req.body);
  await tx((c) => revokeRefresh(c, b.refresh_token));
  res.status(204).end();
}));
