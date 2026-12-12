import { Router } from 'express';
import { z } from 'zod';
import { DomainError } from '@tf/domain';
import { tx } from '../db.js';
import { h } from '../http/async.js';
import { hashPassword, safeEqual } from '../lib/crypto.js';
import { RateLimiter } from '../lib/rate-limit.js';
import { clearSetupCode, getSetupCode, ownerExists, prepareSetup } from '../lib/setup.js';
import { audit } from '../services/audit.js';

export const setupRouter = Router();
export const setupLimiter = new RateLimiter(10, 15 * 60_000);

/** Public: tells the admin console whether to show the first-run owner form. */
setupRouter.get('/status', h(async (_req, res) => {
  const needs = !(await ownerExists());
  // Re-print the code each time the setup screen loads (also covers a database emptied while the API was running).
  if (needs) await prepareSetup(process.env.NODE_ENV !== 'test');
  res.json({ needs_setup: needs });
}));

const ownerBody = z.object({
  code: z.string().min(4).max(64),
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().toLowerCase().email().max(200),
  password: z.string().min(10).max(200),
});

setupRouter.post('/owner', h(async (req, res) => {
  if (!setupLimiter.hit(`setup:${req.ip}`)) throw new DomainError('RATE_LIMITED');
  const b = ownerBody.parse(req.body);
  const id = await tx(async (c) => {
    await c.query(`SELECT pg_advisory_xact_lock(hashtext('tf-owner-setup'))`);
    if (await ownerExists(c)) throw new DomainError('CONFLICT', 'An owner already exists');
    const code = getSetupCode();
    if (!code || !safeEqual(b.code.trim().toUpperCase(), code.toUpperCase())) throw new DomainError('FORBIDDEN', 'Invalid setup code', { field: 'code' });
    const r = await c.query(`INSERT INTO users (role, name, email, password_hash) VALUES ('owner',$1,$2,$3) RETURNING id`,
      [b.name, b.email, await hashPassword(b.password)]);
    const uid = r.rows[0].id as string;
    await c.query(`INSERT INTO user_status_events (user_id, status) VALUES ($1,'active')`, [uid]);
    await audit(c, { userId: uid, role: 'owner', ip: req.ip }, 'setup.owner_created', 'user', uid, { email: b.email });
    return uid;
  });
  clearSetupCode();
  res.status(201).json({ id });
}));
