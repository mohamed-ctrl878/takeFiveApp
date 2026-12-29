import { Router } from 'express';
import { z } from 'zod';
import { COMPANION_TYPES, DomainError, enabledWithdrawalMethods, isCompanion } from '@tf/domain';
import { many, one, pool, tx } from '../db.js';
import { h } from '../http/async.js';
import { actorOf, idempotencyKey, uuidParam } from '../http/ctx.js';
import { auth, requireAuth } from '../auth/middleware.js';
import { balances, branchBalances } from '../ledger/ledger.js';
import { newObjectKey, signedUrl } from '../lib/storage.js';
import { emitRealtime } from '../services/notify.js';
import { registerDevice, registerDriver, hasAnyDevice, memberTypeOf } from '../services/drivers.js';
import { cancelOrder, confirmOrder, orderView } from '../services/orders.js';
import { verifyOtp } from '../services/otp.js';
import { assertMethodOn, transitionWithdrawal, requestWithdrawal, withdrawalView } from '../services/withdrawals.js';
import { getRest } from '../services/settings.js';
import { cancelCard, cardOf, linkOwnCard } from '../services/cards.js';
import { config } from '../config.js';
import { ensureWorkerDay, foodHistory, foodWallet } from '../services/food.js';
import { pinState, setPin } from '../services/manual-id.js';
import { myGroupRank } from '../services/reports.js';
import { readLicensePhoto } from '../services/license-reads.js';
import { assetShown, driverView, maskBalance, maskNotice } from '../services/driver-view.js';

export const driverRouter = Router();
const onboarding = requireAuth(['driver'], { allowPendingDriver: true });
const active = requireAuth(['driver']);

driverRouter.get('/server-time', (_req, res) => { res.json({ server_time: new Date().toISOString() }); });

/** Apps installed before companions existed send no member_type: they register drivers. */
const registerBody = z.preprocess(
  (v) => (v && typeof v === 'object' && !('member_type' in v) ? { ...v, member_type: 'driver' } : v),
  z.union([
    z.object({
      member_type: z.literal('driver'),
      name: z.string().trim().min(2).max(100),
      license_no: z.string().trim().min(4).max(40),
      national_id: z.string().trim().min(6).max(30).optional(),
      plate: z.string().trim().min(2).max(20),
      license_image_key: z.string().max(200).optional(),
    }),
    z.object({
      member_type: z.enum(COMPANION_TYPES), // a place worker is registered by the administration only
      name: z.string().trim().min(2).max(100),
      id_image_key: z.string().max(200),
    }),
  ]));

driverRouter.post('/register', onboarding, h(async (req, res) => {
  const b = registerBody.parse(req.body);
  await tx((c) => registerDriver(c, auth(req).userId, b.member_type === 'driver' ? {
    memberType: 'driver', name: b.name, licenseNo: b.license_no, nationalId: b.national_id, plate: b.plate,
    licenseImageKey: b.license_image_key,
  } : { memberType: b.member_type, name: b.name, idImageKey: b.id_image_key }, actorOf(req)));
  res.status(201).json({ verification_status: 'pending' });
}));

driverRouter.post('/uploads/license', onboarding, h(async (req, res) => {
  const b = z.object({ content_type: z.enum(['image/jpeg', 'image/png', 'image/webp']) }).parse(req.body);
  const key = newObjectKey('license', b.content_type.split('/')[1]!.replace('jpeg', 'jpg'));
  res.json({ key, upload_url: signedUrl('put', key, 600), method: 'PUT' });
}));

/** The license photo just uploaded is read, and its fields come back for the registration form (when turned on). */
driverRouter.post('/license/read', onboarding, h(async (req, res) => {
  const b = z.object({ key: z.string().max(200).regex(/^license\/\d{4}-\d{2}-\d{2}\/[A-Za-z0-9_-]+\.(jpg|png|webp)$/) }).parse(req.body);
  res.json(await readLicensePhoto(auth(req).userId, b.key));
}));

driverRouter.post('/uploads/id-card', onboarding, h(async (req, res) => {
  const b = z.object({ content_type: z.enum(['image/jpeg', 'image/png', 'image/webp']) }).parse(req.body);
  const key = newObjectKey('id-card', b.content_type.split('/')[1]!.replace('jpeg', 'jpg'));
  res.json({ key, upload_url: signedUrl('put', key, 600), method: 'PUT' });
}));

/** Registers the phone's public key. After approval a new phone requires OTP (purpose=device) + admin approval. */
driverRouter.post('/devices', onboarding, h(async (req, res) => {
  const b = z.object({
    kid: z.string().min(8).max(64).regex(/^[A-Za-z0-9_-]+$/),
    public_jwk: z.object({ kty: z.literal('EC'), crv: z.literal('P-256'), x: z.string(), y: z.string() }).passthrough(),
    otp: z.string().optional(),
  }).parse(req.body);
  const a = auth(req);
  const row = await tx(async (c) => {
    const p = await one(c, `SELECT p.verification_status, u.phone FROM users u LEFT JOIN driver_profiles p ON p.user_id = u.id WHERE u.id = $1`, [a.userId]);
    if (p?.verification_status === 'approved' && (await hasAnyDevice(c, a.userId))) {
      if (!b.otp) throw new DomainError('VALIDATION_FAILED', 'OTP required to add a new device', { field: 'otp' });
      await verifyOtp(c, p.phone, 'device', b.otp);
    }
    return registerDevice(c, a.userId, b.kid, b.public_jwk as JsonWebKey, actorOf(req));
  });
  res.status(201).json(row);
}));

driverRouter.get('/me', onboarding, h(async (req, res) => {
  const a = auth(req);
  const me = await one(pool,
    `SELECT u.id, u.name, u.phone, u.status, p.member_type, p.plate, p.verification_status, p.reject_reason
     FROM users u LEFT JOIN driver_profiles p ON p.user_id = u.id
     WHERE u.id = $1`, [a.userId]);
  const devices = await many(pool, `SELECT id, kid, status, registered_at FROM driver_devices WHERE user_id = $1 ORDER BY registered_at DESC`, [a.userId]);
  const { name, settings } = await tx((c) => getRest(c));
  res.json({ ...me, devices, rest_name: name, qr_window_sec: settings.qrWindowSec, view: settings.driverView });
}));

/** Backup for the `qr.used` event: was the code on this phone's screen scanned? */
driverRouter.get('/qr/:nonce', active, h(async (req, res) => {
  const n = z.string().max(32).parse(req.params.nonce);
  res.json({ used: !!(await one(pool, `SELECT 1 FROM qr_scans WHERE driver_id = $1 AND nonce = $2`, [auth(req).userId, n])) });
}));

driverRouter.get('/wallet', active, h(async (req, res) => {
  const c = await pool.connect();
  try {
    const v = await driverView(c);
    // The total, and what can be used in each branch (balances are kept per branch).
    const branches = (await branchBalances(c, auth(req).userId)).map((b) => ({ ...b, ...maskBalance(v, b) }));
    res.json({ ...maskBalance(v, await balances(c, auth(req).userId)), branches });
  } finally { c.release(); }
}));

/** «وجبتك»: what the last visit gives at the kitchen, and whether points can buy anything now. */
driverRouter.get('/food', active, h(async (req, res) => {
  // A place worker sees today's allowance before reaching the counter.
  res.json(await tx(async (c) => {
    await ensureWorkerDay(c, auth(req).userId);
    const { settings } = await getRest(c);
    // Hidden by the administration: the food is still given at the counter, only not shown in the app.
    if (!settings.driverView.food) return { wallet: { valid_until: null, kinds: [] }, points_spending: settings.pointsSpendingEnabled, hidden: true };
    const uid = auth(req).userId;
    // With several branches: what can be received in each (a meal is received in the branch of its visit).
    const open = await many(c, `SELECT id, name_ar FROM branches WHERE active ORDER BY sort, created_at`);
    const byBranch = open.length > 1 ? (await Promise.all(open.map(async (b) => ({
      id: b.id as string, name: b.name_ar as string,
      kinds: (await foodWallet(c, uid, undefined, b.id)).kinds.filter((k) => k.available > 0).map((k) => ({ id: k.id, name_ar: k.name_ar, available: k.available })),
    })))).filter((b) => b.kinds.length) : [];
    return { wallet: await foodWallet(c, uid), by_branch: byBranch, points_spending: settings.pointsSpendingEnabled };
  }));
}));
driverRouter.get('/food/history', active, h(async (req, res) => {
  const c = await pool.connect();
  try { res.json((await driverView(c)).food ? await foodHistory(c, auth(req).userId) : []); } finally { c.release(); }
}));

/** This month's ranking by arrivals with passengers, in every branch or in one. Drivers only: companions are not ranked. */
driverRouter.get('/rank', active, h(async (req, res) => {
  const a = auth(req);
  const branch = z.object({ branch_id: z.string().uuid().optional() }).parse(req.query).branch_id ?? null;
  const t = await one(pool, `SELECT member_type FROM driver_profiles WHERE user_id = $1`, [a.userId]);
  if (isCompanion(t?.member_type ?? 'driver')) throw new DomainError('FORBIDDEN', 'Companions are not ranked');
  const v = await driverView(pool);
  const show = { me: v.rank, list: v.rankList };
  if (!show.me && !show.list) { res.json({ month: null, drivers: 0, top: [], me: null, show }); return; }
  const r = await myGroupRank(show.me ? a.userId : null, branch);
  const open = await many(pool, `SELECT id, name_ar AS name FROM branches WHERE active ORDER BY id = main_branch() DESC, sort, created_at`);
  res.json({ ...r, top: show.list ? r.top : [], show, branch_id: branch, branches: open.length > 1 ? open : [] });
}));

/** The PIN the driver types at the cashier when they come without phone or card. Never returned, only whether it is set. */
driverRouter.get('/pin', active, h(async (req, res) => {
  res.json(await tx((c) => pinState(c, auth(req).userId)));
}));
driverRouter.put('/pin', active, h(async (req, res) => {
  const b = z.object({ pin: z.string().max(10), old_pin: z.string().max(10).optional() }).parse(req.body);
  const r = await tx((c) => setPin(c, { userId: auth(req).userId, pin: b.pin, oldPin: b.old_pin, actor: actorOf(req) }));
  if (r.error) throw r.error; // after the commit: a wrong old PIN is counted
  res.json(await tx((c) => pinState(c, auth(req).userId)));
}));

/** The printed card of this account, if any. */
driverRouter.get('/card', active, h(async (req, res) => {
  res.json(await tx(async (c) => (await cardOf(c, auth(req).userId)) ?? null));
}));
driverRouter.post('/card', active, h(async (req, res) => {
  const b = z.object({ code: z.string().max(200), kid: z.string().max(64), signature: z.string().max(200) }).parse(req.body);
  res.status(201).json(await tx((c) => linkOwnCard(c, { ...b, userId: auth(req).userId, actor: actorOf(req) })));
}));
/** Stolen or damaged: works from any logged-in phone, because stopping a card is always safe. */
driverRouter.post('/card/:id/cancel', active, h(async (req, res) => {
  await tx((c) => cancelCard(c, { id: uuidParam(req), ownerId: auth(req).userId, actor: actorOf(req) }));
  res.json({ ok: true });
}));

driverRouter.get('/transactions', active, h(async (req, res) => {
  const q = z.object({ cursor: z.coerce.number().int().optional(), limit: z.coerce.number().int().min(1).max(100).default(30) }).parse(req.query);
  // One line per operation and asset, even when it took from several branches' pockets; with the branches it concerns.
  const rows = await many(pool,
    `WITH g AS (
       SELECT max(e.id) AS id, e.asset, SUM(e.amount)::bigint AS amount, e.txn_id, array_agg(e.wallet_id) AS ws
       FROM ledger_entries e JOIN wallets w ON w.id = e.wallet_id
       WHERE w.user_id = $1 GROUP BY e.txn_id, e.asset HAVING ($2::bigint IS NULL OR max(e.id) < $2) ORDER BY max(e.id) DESC LIMIT $3)
     SELECT g.id, g.asset, g.amount, t.kind, t.source_type, t.source_id, t.occurred_at, t.recorded_at,
       ARRAY(SELECT DISTINCT b.name_ar FROM wallets w JOIN branches b ON b.id = ANY(w.branches) WHERE w.id = ANY(g.ws)) AS branch_names,
       EXISTS (SELECT 1 FROM wallets w WHERE w.id = ANY(g.ws) AND w.branches = '{}') AS every_branch
     FROM g JOIN ledger_transactions t ON t.id = g.txn_id ORDER BY g.id DESC`,
    [auth(req).userId, q.cursor ?? null, q.limit]);
  // A hidden balance: the entry stays (what happened and when) without its amount.
  const v = await driverView(pool);
  // With one branch only, where a line belongs says nothing.
  const several = (await one(pool, `SELECT count(*) > 1 AS m FROM branches`)).m as boolean;
  const items = rows.map((r) => (several ? r : { ...r, branch_names: [], every_branch: false }))
    .map((r) => (assetShown(v, r.asset) ? r : { ...r, amount: null, direction: Number(r.amount) > 0 ? 'in' : 'out' }));
  res.json({ items, next_cursor: rows.length === q.limit ? rows[rows.length - 1].id : null });
}));

driverRouter.get('/orders/pending', active, h(async (req, res) => {
  const rows = await many(pool,
    `SELECT id FROM orders WHERE driver_id = $1 AND status = 'pending_confirmation' AND expires_at > now() ORDER BY created_at DESC`, [auth(req).userId]);
  const c = await pool.connect();
  try { res.json(await Promise.all(rows.map((r) => orderView(c, r.id)))); } finally { c.release(); }
}));

driverRouter.get('/orders/:id', active, h(async (req, res) => {
  const c = await pool.connect();
  try {
    const o = await orderView(c, uuidParam(req));
    if (o.driver_id !== auth(req).userId) throw new DomainError('NOT_FOUND');
    res.json(o);
  } finally { c.release(); }
}));

driverRouter.post('/orders/:id/confirm', active, h(async (req, res) => {
  const b = z.object({ kid: z.string(), signature: z.string() }).parse(req.body);
  const r = await tx((c) => confirmOrder(c, { driverId: auth(req).userId, orderId: uuidParam(req), kid: b.kid, signature: b.signature, actor: actorOf(req) }));
  emitRealtime(r.realtime);
  res.json(r.order);
}));

driverRouter.post('/orders/:id/decline', active, h(async (req, res) => {
  const r = await tx((c) => cancelOrder(c, { orderId: uuidParam(req), userId: auth(req).userId, byDriver: true, actor: actorOf(req) }));
  emitRealtime(r.realtime);
  res.json(r.order);
}));

/** What the withdrawal form offers: the methods the administration has turned on, and the minimum amount. */
driverRouter.get('/withdrawal-options', requireAuth(['driver']), h(async (_req, res) => {
  const c = await pool.connect();
  try {
    const { settings } = await getRest(c);
    res.json({ methods: enabledWithdrawalMethods(settings), min_withdrawal_minor: settings.minWithdrawalMinor });
  } finally { c.release(); }
}));

driverRouter.get('/withdrawals', active, h(async (req, res) => {
  const rows = await many(pool, `SELECT id FROM withdrawals WHERE driver_id = $1 ORDER BY created_at DESC LIMIT 50`, [auth(req).userId]);
  const c = await pool.connect();
  try { res.json(await Promise.all(rows.map((r) => withdrawalView(c, r.id, false)))); } finally { c.release(); }
}));

/** FR-13 with OTP re-verification (T14). Withdrawals stay allowed regardless of other state (money is never trapped). */
driverRouter.post('/withdrawals', requireAuth(['driver']), h(async (req, res) => {
  const b = z.object({
    amount_minor: z.number().int().positive(),
    method: z.enum(['instapay', 'wallet', 'bank', 'cash']),
    destination: z.string().trim().min(3).max(100),
    otp: z.string().regex(/^\d{6}$/),
  }).parse(req.body);
  const a = auth(req);
  const key = idempotencyKey(req);
  const w = await tx(async (c) => {
    if (isCompanion(await memberTypeOf(c, a.userId))) throw new DomainError('FORBIDDEN', 'Companions have no cash balance');
    assertMethodOn((await getRest(c)).settings, b.method); // before the code is used up
    const u = await one(c, `SELECT phone FROM users WHERE id = $1`, [a.userId]);
    await verifyOtp(c, u.phone, 'withdrawal', b.otp);
    return requestWithdrawal(c, { driverId: a.userId, amountMinor: b.amount_minor, method: b.method, destination: b.destination, idempotencyKey: key, actor: actorOf(req) });
  });
  res.status(201).json(w);
}));

driverRouter.post('/withdrawals/:id/cancel', active, h(async (req, res) => {
  const r = await tx((c) => transitionWithdrawal(c, { id: uuidParam(req), action: 'cancel', driverId: auth(req).userId, actor: actorOf(req) }));
  emitRealtime(r.realtime);
  res.json(r.withdrawal);
}));

driverRouter.get('/notifications', onboarding, h(async (req, res) => {
  const rows = await many(pool, `SELECT id, kind, title, body, data, read_at, created_at FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`, [auth(req).userId]);
  const v = await driverView(pool); // also hides what older notifications said before the administration hid it
  res.json(rows.map((n) => maskNotice(v, n)));
}));

driverRouter.post('/notifications/read', onboarding, h(async (req, res) => {
  await pool.query(`UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL`, [auth(req).userId]);
  res.status(204).end();
}));

/** Web Push: the PWA subscribes with the server's VAPID public key (null when push is not configured). */
driverRouter.get('/push/key', onboarding, h(async (_req, res) => {
  res.json({ public_key: config.vapid.publicKey && config.vapid.privateKey ? config.vapid.publicKey : null });
}));

const pushSub = z.object({
  endpoint: z.string().url().max(1000).refine((u) => u.startsWith('https://'), 'push endpoint must be https'),
  keys: z.object({ p256dh: z.string().min(16).max(200), auth: z.string().min(8).max(100) }),
});
driverRouter.post('/push/subscribe', onboarding, h(async (req, res) => {
  const b = pushSub.parse(req.body);
  await pool.query(
    `INSERT INTO push_subscriptions (user_id, endpoint, keys) VALUES ($1,$2,$3)
     ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, keys = EXCLUDED.keys`,
    [auth(req).userId, b.endpoint, JSON.stringify(b.keys)]);
  res.status(204).end();
}));

driverRouter.post('/push/unsubscribe', onboarding, h(async (req, res) => {
  const b = z.object({ endpoint: z.string().max(1000) }).parse(req.body);
  await pool.query(`DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2`, [auth(req).userId, b.endpoint]);
  res.status(204).end();
}));
