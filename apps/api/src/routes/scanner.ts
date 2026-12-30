import { Router } from 'express';
import { z } from 'zod';
import { DomainError, REASON_CONTEXTS } from '@tf/domain';
import { many, one, pool, tx } from '../db.js';
import { h } from '../http/async.js';
import { actorOf, uuidParam } from '../http/ctx.js';
import { auth, isKitchen, requireAuth, requireStation } from '../auth/middleware.js';
import { newObjectKey, signedUrl } from '../lib/storage.js';
import { emitRealtime } from '../services/notify.js';
import { driverCard, scanDriverQr, useDriverQr, useKitchenQr } from '../services/drivers.js';
import { cancelOrder, createOnlineOrder, orderReceipt, orderView, sellByQr } from '../services/orders.js';
import { grantReward } from '../services/rewards.js';
import { gateDeductLeft, gateExtraLeft, listGrantRequests, requestGrant } from '../services/grant-requests.js';
import { reasonChoices } from '../services/reasons.js';
import { identificationStatus, identifyByPin, identifyDirect, lookupByPhone, requestIdentify } from '../services/manual-id.js';
import { counterWithdrawal } from '../services/withdrawals.js';
import { balances } from '../ledger/ledger.js';
import { cashierExtraLeft, ensureWorkerDay, foodWallet, redeemFood, requestExtra } from '../services/food.js';
import { withdrawalRoutes } from './withdrawals.js';
import { cashBalance, cashMovements, createReport, myReports, openHandover, reportInput, stationMaterials, type Station } from '../services/staff-reports.js';

export const scannerRouter = Router();
const counter = (req: Parameters<typeof auth>[0]) => { const s = auth(req).station; return isKitchen(s) ? (s as 'food' | 'drinks') : undefined; };
scannerRouter.use(requireAuth(['scanner']));

// ───────── Kitchen / cafe: menu → scan → points deducted → receipt ─────────
/** The signed, single-use QR is the driver's consent, so there is no second confirmation. Idempotent on client_event_id. */
scannerRouter.post('/kitchen/sales', requireStation('kitchen'), h(async (req, res) => {
  const b = z.object({
    client_event_id: z.string().uuid(),
    qr: z.string().max(1024),
    items: z.array(z.object({ item_id: z.string().uuid(), qty: z.number().int().min(1).max(100) })).min(1).max(50),
    expected_total: z.number().int().positive(),
  }).parse(req.body);
  const a = auth(req);
  const r = await tx(async (c) => {
    const p = await useDriverQr(c, b.qr, { scannerId: a.userId, purpose: 'PURCHASE', clientEventId: b.client_event_id });
    const sale = await sellByQr(c, {
      driverId: p.mid, kid: p.kid, scannerId: a.userId, deviceId: a.deviceId ?? null, expectedTotal: b.expected_total,
      items: b.items.map((i) => ({ itemId: i.item_id, qty: i.qty })), clientEventId: b.client_event_id, actor: { ...actorOf(req), cardSerial: p.cardSerial, manualId: p.manualId },
    });
    return { ...sale, realtime: [...sale.realtime, ...p.realtime] };
  });
  emitRealtime(r.realtime);
  res.status(r.replayed ? 200 : 201).json(r.receipt);
}));
// ───────── Kitchen: scan → food wallet → hand out (extras inside the administration's limits) ─────────
const foodLines = z.array(z.object({ item_id: z.string().uuid(), qty: z.number().int().min(1).max(20) })).min(1).max(20);
/** The scan ends the code for everyone else; the same cashier then hands out with it for QR_FINISH_SEC. Online only. */
scannerRouter.post('/kitchen/scan', requireStation('kitchen'), h(async (req, res) => {
  const b = z.object({ qr: z.string().max(1024) }).parse(req.body);
  const a = auth(req);
  const r = await tx(async (c) => {
    // The same cashier may scan the same code again while finishing (the app re-reads the wallet after a refused hand-out).
    const p = await useKitchenQr(c, b.qr, a.userId);
    const person = await one(c,
      `SELECT u.id AS driver_id, u.name, p.member_type, p.plate FROM users u JOIN driver_profiles p ON p.user_id = u.id
       WHERE u.id = $1 AND u.status = 'active' AND p.verification_status = 'approved'`, [p.mid]);
    if (!person) throw new DomainError('DRIVER_NOT_ACTIVE', 'Account is not active');
    await ensureWorkerDay(c, p.mid);
    return { body: { person, card_serial: p.cardSerial ?? null, manual: !!p.manualId, wallet: await foodWallet(c, p.mid, counter(req), a.branchId ?? null), cashier_extra_left: await cashierExtraLeft(c, a.userId) }, used: p.realtime };
  });
  emitRealtime(r.used);
  res.json(r.body);
}));
scannerRouter.post('/kitchen/redeem', requireStation('kitchen'), h(async (req, res) => {
  const b = z.object({
    client_event_id: z.string().uuid(), qr: z.string().max(1024), lines: foodLines,
    allow_extra: z.boolean().default(false), reason: z.string().trim().max(300).optional(),
  }).parse(req.body);
  const a = auth(req);
  const r = await tx(async (c) => {
    const p = await useKitchenQr(c, b.qr, a.userId);
    await ensureWorkerDay(c, p.mid);
    const x = await redeemFood(c, {
      driverId: p.mid, scannerId: a.userId, deviceId: a.deviceId ?? null, lines: b.lines.map((l) => ({ itemId: l.item_id, qty: l.qty })),
      allowExtra: b.allow_extra, reason: b.reason, clientEventId: b.client_event_id, actor: { ...actorOf(req), cardSerial: p.cardSerial, manualId: p.manualId },
      station: counter(req), at: a.branchId ?? null,
    });
    return { ...x, receipt: await orderReceipt(c, x.orderId, a.userId), used: p.realtime };
  });
  emitRealtime(r.used);
  res.status(r.replayed ? 200 : 201).json(r.receipt);
}));
/** Above the limits: ask the administration (the code was scanned by this cashier just before). */
scannerRouter.post('/kitchen/extra-requests', requireStation('kitchen'), h(async (req, res) => {
  const b = z.object({ client_key: z.string().uuid(), qr: z.string().max(1024), lines: foodLines, reason: z.string().trim().min(2).max(300) }).parse(req.body);
  const a = auth(req);
  const r = await tx(async (c) => {
    const ex = await one(c, `SELECT * FROM food_extra_requests WHERE client_key = $1 AND scanner_id = $2`, [b.client_key, a.userId]);
    if (ex) return { row: ex, replayed: true };
    const p = await useKitchenQr(c, b.qr, a.userId);
    await ensureWorkerDay(c, p.mid);
    const row = await requestExtra(c, {
      clientKey: b.client_key, driverId: p.mid, scannerId: a.userId, deviceId: a.deviceId ?? null,
      lines: b.lines.map((l) => ({ itemId: l.item_id, qty: l.qty })), reason: b.reason, actor: { ...actorOf(req), cardSerial: p.cardSerial, manualId: p.manualId },
      station: counter(req), at: a.branchId ?? null,
    });
    return { row, replayed: false };
  });
  res.status(r.replayed ? 200 : 201).json(r.row);
}));
scannerRouter.get('/kitchen/extra-requests', requireStation('kitchen'), h(async (req, res) => {
  res.json(await many(pool,
    `SELECT r.id, r.status, r.reason, r.reject_reason, r.created_at, r.order_id, o.receipt_no, d.name AS driver_name,
       (SELECT string_agg(COALESCE(i.name_ar, '—') || ' × ' || (l->>'qty'), '، ') FROM jsonb_array_elements(r.lines) l
         LEFT JOIN catalog_items i ON i.id = (l->>'item_id')::uuid) AS lines_text
     FROM food_extra_requests r JOIN users d ON d.id = r.driver_id LEFT JOIN orders o ON o.id = r.order_id
     WHERE r.scanner_id = $1 AND r.created_at > now() - interval '24 hours' ORDER BY r.created_at DESC LIMIT 50`, [auth(req).userId]));
}));

/** Reprint: own paid sales only. */
scannerRouter.get('/orders/:id/receipt', h(async (req, res) => {
  res.json(await tx((c) => orderReceipt(c, uuidParam(req), auth(req).userId)));
}));
scannerRouter.get('/kitchen/sales', requireStation('kitchen'), h(async (req, res) => {
  res.json(await many(pool,
    `SELECT o.id, o.receipt_no, o.occurred_at, o.pay_asset, o.total, o.source, u.name AS driver_name,
       (SELECT COALESCE(sum(i.extra_qty), 0)::int FROM order_items i WHERE i.order_id = o.id) AS extra_units,
       (SELECT string_agg(i.name_snapshot || ' × ' || i.qty, '، ' ORDER BY i.name_snapshot) FROM order_items i WHERE i.order_id = o.id) AS items
     FROM orders o JOIN users u ON u.id = o.driver_id WHERE o.scanner_id = $1 AND o.status = 'paid' ORDER BY o.occurred_at DESC LIMIT 100`, [auth(req).userId]));
}));

// ───────── Reports of what the cashier receives (every station, its own kinds) ─────────
/** What the report screen needs: the gate's cash in hand, or the counter's materials with their last approved count. */
scannerRouter.get('/reports/form', h(async (req, res) => {
  const a = auth(req);
  const c = await pool.connect();
  try {
    if (a.station === 'gate') res.json({ station: 'gate', cash: await cashBalance(c, a.userId), movements: await cashMovements(c, a.userId, {}, 30) });
    else {
      res.json({
        station: a.station,
        materials: (await stationMaterials(c, a.station as 'food' | 'drinks', a.branchId!)).map((m) => ({ ...m, last_count: m.last_count && { ...m.last_count, qty: Number(m.last_count.qty) } })),
        handover: await openHandover(c, a.station as Station, a.userId),
      });
    }
  } finally { c.release(); }
}));
/** The shift handover waiting for this cashier, if any (the counter screen reminds them to receive it). */
scannerRouter.get('/reports/handover', h(async (req, res) => {
  const a = auth(req);
  const c = await pool.connect();
  try { res.json({ handover: await openHandover(c, (a.station ?? 'gate') as Station, a.userId) }); } finally { c.release(); }
}));
scannerRouter.get('/reports', h(async (req, res) => {
  const c = await pool.connect();
  try { res.json(await myReports(c, auth(req).userId)); } finally { c.release(); }
}));
/** Online only. Idempotent on client_key: a report sent twice (lost answer) is recorded once. */
scannerRouter.post('/reports', h(async (req, res) => {
  const b = reportInput.parse(req.body);
  const a = auth(req);
  const r = await tx((c) => createReport(c, { input: b, scannerId: a.userId, deviceId: a.deviceId ?? null, station: a.station ?? 'gate', actor: actorOf(req) }));
  res.status(r.replayed ? 200 : 201).json(r.report);
}));

// Everything below (rewards, withdrawals, additions, confirmed orders) is for gate cashiers.
/** The administration's reasons for one place, and whether «أخرى» (a typed reason) is allowed there. */
scannerRouter.get('/reasons/:context', h(async (req, res) => {
  const context = z.enum(REASON_CONTEXTS).parse(req.params.context);
  res.json(await tx((c) => reasonChoices(c, context)));
}));

// ───────── A driver without phone or card (gate and kitchen): phone number → their PIN → a token used like a scan ─────────
scannerRouter.post('/manual/lookup', h(async (req, res) => {
  const b = z.object({ phone: z.string().min(6).max(20) }).parse(req.body);
  res.json(await tx((c) => lookupByPhone(c, { phone: b.phone, actor: actorOf(req) })));
}));
scannerRouter.post('/manual/identify', h(async (req, res) => {
  const b = z.object({ driver_id: z.string().uuid(), pin: z.string().max(10) }).parse(req.body);
  const a = auth(req);
  const r = await tx((c) => identifyByPin(c, { driverId: b.driver_id, pin: b.pin, scannerId: a.userId, deviceId: a.deviceId ?? null, actor: actorOf(req) }));
  if (r.error) throw r.error; // after the commit: the wrong try is counted
  const { error: _e, ...body } = r;
  res.status(201).json(body);
}));
/** The cashier found the person and compared the license photo: served at once, within the day's count. */
scannerRouter.post('/manual/direct', h(async (req, res) => {
  const b = z.object({ driver_id: z.string().uuid() }).parse(req.body);
  const a = auth(req);
  res.status(201).json(await tx((c) => identifyDirect(c, { driverId: b.driver_id, scannerId: a.userId, deviceId: a.deviceId ?? null, actor: actorOf(req) })));
}));
/** Forgotten PIN (or over the daily count): the administration approves; then the same token works. */
scannerRouter.post('/manual/requests', h(async (req, res) => {
  const b = z.object({ client_key: z.string().uuid(), token: z.string().max(80), driver_id: z.string().uuid(), reason: z.string().trim().min(1).max(300) }).parse(req.body);
  const a = auth(req);
  const r = await tx((c) => requestIdentify(c, {
    clientKey: b.client_key, token: b.token, driverId: b.driver_id, reason: b.reason, scannerId: a.userId, deviceId: a.deviceId ?? null, actor: actorOf(req),
  }));
  res.status(r.replayed ? 200 : 201).json(r);
}));
scannerRouter.get('/manual/:id', h(async (req, res) => {
  res.json(await tx((c) => identificationStatus(c, uuidParam(req), auth(req).userId)));
}));

scannerRouter.use(requireStation('gate'));

/** FR-5: the scan. Ends the QR for everyone else and returns the driver card with eligibility. */
scannerRouter.post('/scan', h(async (req, res) => {
  const b = z.object({ qr: z.string().max(1024) }).parse(req.body);
  const r = await tx(async (c) => {
    const p = await scanDriverQr(c, b.qr, auth(req).userId);
    // What this cashier may still give today above the table without approval (gate extra).
    return { card: { ...(await driverCard(c, p.mid, auth(req).branchId ?? null)), card_serial: p.cardSerial ?? null, manual: !!p.manualId, extra_left: await gateExtraLeft(c, auth(req).userId), deduct_left: await gateDeductLeft(c, auth(req).userId) }, used: p.realtime };
  });
  emitRealtime(r.used);
  res.json(r.card);
}));

scannerRouter.post('/uploads/evidence', h(async (_req, res) => {
  const key = newObjectKey('evidence', 'jpg');
  res.json({ key, upload_url: signedUrl('put', key, 600), method: 'PUT' });
}));

/** FR-6..FR-8: grant (idempotent on client_event_id). */
scannerRouter.post('/rewards', h(async (req, res) => {
  const b = z.object({
    client_event_id: z.string().uuid(),
    qr: z.string().max(1024),
    outcome: z.enum(['NONE', 'POINTS', 'POINTS_AND_CASH']),
    vehicle_class_id: z.string().uuid().optional(),
    nationality_id: z.string().uuid().optional(),
    override: z.object({ points: z.number().int().nonnegative().optional(), cash_minor: z.number().int().nonnegative().optional() }).optional(),
    extra: z.object({
      points: z.number().int().min(0).max(1_000_000).default(0),
      cash_minor: z.number().int().min(0).max(10_000_000).default(0),
      reason: z.string().trim().max(300).optional(),
    }).optional(),
    /** Taken off this visit's reward by the cashier (not off the driver's balance). */
    reduce: z.object({
      points: z.number().int().min(0).max(1_000_000).default(0),
      cash_minor: z.number().int().min(0).max(10_000_000).default(0),
    }).optional(),
    /** The branch's «يدوي» gate mode: with passengers, what the cashier typed. */
    manual: z.object({
      points: z.number().int().min(0).max(10_000_000).default(0),
      cash_minor: z.number().int().min(0).max(100_000_000).default(0),
    }).optional(),
    evidence_key: z.string().max(200).optional(),
    /** «إضافة رصيد وسحبه»: the cash of this reward is handed to the driver at once, in the same transaction. */
    cash_out: z.boolean().optional(),
  }).parse(req.body);
  const a = auth(req);
  const r = await tx(async (c) => {
    const p = await useDriverQr(c, b.qr, { scannerId: a.userId, purpose: 'REWARD', clientEventId: b.client_event_id });
    if (b.cash_out && b.outcome !== 'POINTS_AND_CASH') throw new DomainError('VALIDATION_FAILED', 'Only a reward with cash can be paid out', { field: 'cash_out' });
    if (b.cash_out && p.manualId) throw new DomainError('VALIDATION_FAILED', 'A driver served without phone cannot withdraw', { field: 'cash_out' });
    const g = await grantReward(c, {
      driverId: p.mid, scannerId: a.userId, deviceId: a.deviceId ?? null, outcome: b.outcome, vehicleClassId: b.vehicle_class_id, nationalityId: b.nationality_id,
      override: b.override ? { points: b.override.points, cashMinor: b.override.cash_minor } : undefined,
      extra: b.extra ? { points: b.extra.points, cashMinor: b.extra.cash_minor, reason: b.extra.reason } : undefined,
      manual: b.manual ? { points: b.manual.points, cashMinor: b.manual.cash_minor } : undefined,
      reduce: b.reduce ? { points: b.reduce.points, cashMinor: b.reduce.cash_minor } : undefined,
      occurredAt: new Date(), clientEventId: b.client_event_id, source: 'online', evidenceKey: b.evidence_key, actor: { ...actorOf(req), cardSerial: p.cardSerial, manualId: p.manualId },
    });
    if (!b.cash_out) return g;
    // A retry of a reward that was saved without paying out does not pay it out now: the cashier did not hand money over then.
    const paidBefore = g.replayed && await one(c, `SELECT 1 FROM ledger_transactions WHERE idempotency_key = $1`, [`wd-counter:${p.mid}:${b.client_event_id}`]);
    if (g.granted.cash_minor <= 0 || (g.replayed && !paidBefore)) return { ...g, cash_out: null };
    const w = await counterWithdrawal(c, {
      driverId: p.mid, amountMinor: g.granted.cash_minor, method: 'cash', clientEventId: b.client_event_id, rewardVisitId: g.visit_id,
      actor: { ...actorOf(req), cardSerial: p.cardSerial, manualId: p.manualId },
    });
    return {
      ...g, realtime: [...g.realtime, ...w.realtime], driver_balance: await balances(c, p.mid, a.branchId ?? null),
      cash_out: { id: w.withdrawal.id, amount_minor: w.withdrawal.amount_minor, reference: w.withdrawal.reference },
    };
  });
  emitRealtime(r.realtime);
  const { realtime: _rt, ...body } = r;
  res.status(r.replayed ? 200 : 201).json(body);
}));

/** The driver is at the counter: scan → amount and method → the balance is charged and the withdrawal is paid in one step. */
scannerRouter.post('/cash-outs', h(async (req, res) => {
  const b = z.object({
    client_event_id: z.string().uuid(),
    qr: z.string().max(1024),
    amount_minor: z.number().int().positive(),
    method: z.enum(['cash', 'instapay', 'wallet', 'bank']),
    bank_reference: z.string().trim().max(100).optional(),
  }).parse(req.body);
  const r = await tx(async (c) => {
    const p = await useDriverQr(c, b.qr, { scannerId: auth(req).userId, purpose: 'WITHDRAW', clientEventId: b.client_event_id });
    const w = await counterWithdrawal(c, {
      driverId: p.mid, amountMinor: b.amount_minor, method: b.method, bankReference: b.bank_reference, clientEventId: b.client_event_id, actor: { ...actorOf(req), cardSerial: p.cardSerial, manualId: p.manualId },
    });
    return { ...w, realtime: [...w.realtime, ...p.realtime] };
  });
  emitRealtime(r.realtime);
  res.status(r.replayed ? 200 : 201).json(r.withdrawal);
}));

/** Cashiers approve, pay and reject withdrawals like admins do; the audit log names the cashier and device. */
scannerRouter.use('/withdrawals', withdrawalRoutes);
scannerRouter.get('/pending', h(async (_req, res) => {
  const [r] = await many(pool, `SELECT count(*)::int AS withdrawals FROM withdrawals WHERE status IN ('pending','approved')`);
  res.json(r);
}));

/**
 * Manual addition: a request an owner/admin approves, except small ones within the limits.
 * `direction: 'deduct'` takes the amount off instead, at once within the cashier's daily limit.
 */
scannerRouter.post('/grant-requests', h(async (req, res) => {
  const b = z.object({
    client_key: z.string().uuid(),
    direction: z.enum(['add', 'deduct']).default('add'),
    driver_id: z.string().uuid(),
    asset: z.enum(['POINTS', 'EGP']),
    amount: z.number().int().min(1).max(10_000_000), // points, or piastres (100,000 EGP)
    reason: z.string().trim().min(1).max(500),
  }).parse(req.body);
  const a = auth(req);
  const r = await tx((c) => requestGrant(c, {
    clientKey: b.client_key, driverId: b.driver_id, scannerId: a.userId, deviceId: a.deviceId ?? null,
    asset: b.asset, amount: b.amount, reason: b.reason, actor: actorOf(req), direction: b.direction,
  }));
  emitRealtime(r.realtime);
  res.status(r.replayed ? 200 : 201).json(r.request);
}));


scannerRouter.get('/catalog', h(async (req, res) => {
  // Only what is sold in the cashier's branch.
  res.json(await many(pool, `SELECT id, name_ar, name_en, category, price_points, price_cash_minor FROM catalog_items
    WHERE active AND (price_points IS NOT NULL OR price_cash_minor IS NOT NULL) AND ($1::uuid IS NULL OR branch_ids = '{}' OR $1::uuid = ANY(branch_ids))
    ORDER BY category, name_ar`, [auth(req).branchId ?? null]));
}));

/** FR-10: create an order; the driver confirms on their phone. A printed card pays at once: its owner may have no phone. */
scannerRouter.post('/orders', h(async (req, res) => {
  const b = z.object({
    client_event_id: z.string().uuid(),
    qr: z.string().max(1024),
    pay_asset: z.enum(['POINTS', 'EGP']),
    items: z.array(z.object({ item_id: z.string().uuid(), qty: z.number().int().min(1).max(100) })).min(1).max(50),
  }).parse(req.body);
  const a = auth(req);
  const r = await tx(async (c) => {
    const p = await useDriverQr(c, b.qr, { scannerId: a.userId, purpose: 'PURCHASE', clientEventId: b.client_event_id });
    return createOnlineOrder(c, {
      card: p.cardSerial ? p.kid : undefined, driverId: p.mid, scannerId: a.userId, deviceId: a.deviceId ?? null, payAsset: b.pay_asset,
      items: b.items.map((i) => ({ itemId: i.item_id, qty: i.qty })), clientEventId: b.client_event_id, actor: { ...actorOf(req), cardSerial: p.cardSerial, manualId: p.manualId },
    });
  });
  emitRealtime(r.realtime);
  res.status(r.replayed ? 200 : 201).json(r.order);
}));

scannerRouter.get('/orders/:id', h(async (req, res) => {
  const c = await pool.connect();
  try {
    const o = await orderView(c, uuidParam(req));
    if (o.scanner_id !== auth(req).userId) throw new DomainError('NOT_FOUND');
    res.json(o);
  } finally { c.release(); }
}));

scannerRouter.post('/orders/:id/cancel', h(async (req, res) => {
  const r = await tx((c) => cancelOrder(c, { orderId: uuidParam(req), userId: auth(req).userId, byDriver: false, actor: actorOf(req) }));
  emitRealtime(r.realtime);
  res.json(r.order);
}));

scannerRouter.get('/activity', h(async (req, res) => {
  const a = auth(req);
  const visits = await many(pool,
    `SELECT v.id, v.occurred_at, v.outcome, v.points, v.cash_minor, v.source, u.name AS driver_name, vc.name_ar AS vehicle, n.name_ar AS nationality
     FROM visits v JOIN users u ON u.id = v.driver_id LEFT JOIN vehicle_classes vc ON vc.id = v.vehicle_class_id AND vc.member_type = 'driver'
     LEFT JOIN nationalities n ON n.id = v.nationality_id WHERE v.scanner_id = $1 ORDER BY v.occurred_at DESC LIMIT 50`, [a.userId]);
  const orders = await many(pool,
    `SELECT o.id, o.created_at, o.status, o.pay_asset, o.total, o.source, u.name AS driver_name
     FROM orders o JOIN users u ON u.id = o.driver_id WHERE o.scanner_id = $1 ORDER BY o.created_at DESC LIMIT 50`, [a.userId]);
  const grants = await tx((c) => listGrantRequests(c, { requestedBy: a.userId, limit: 30 }));
  res.json({ visits, orders, grants });
}));
