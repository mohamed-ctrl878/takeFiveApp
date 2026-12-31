import { Router, type Request } from 'express';
import { z } from 'zod';
import { BRANCH_SETTING_KEYS, COMPANION_TYPES, isCompanion, MEMBER_TYPES, DomainError, mergeSettings, REASON_CONTEXTS, withBranch } from '@tf/domain';
import { many, one, pool, tx, type Db } from '../db.js';
import { h } from '../http/async.js';
import { actorOf, idempotencyKey, uuidParam } from '../http/ctx.js';
import { auth, requireAuth } from '../auth/middleware.js';
import { decryptField, hashPassword, randomToken, sha256 } from '../lib/crypto.js';
import { newObjectKey, signedUrl } from '../lib/storage.js';
import { balances, branchBalances, pockets, post, reconcile } from '../ledger/ledger.js';
import { audit, listAudit } from '../services/audit.js';
import { licenseCheck } from '../services/license-reads.js';
import { approveDevice, changeDriverStatus, memberTypeOf, registerDriver, revokeDevice } from '../services/drivers.js';
import { emitRealtime, notifyUser } from '../services/notify.js';
import { config } from '../config.js';
import { normalizePhone } from '../services/otp.js';
import { snapshotRules } from '../services/reward-table.js';
import { getRest } from '../services/settings.js';
import { bonusRuns, createBonus, listBonuses, previewBonus, setBonusState } from '../services/bonuses.js';
import { resolveFlagged } from '../services/sync.js';
import { decideGrant, listGrantRequests } from '../services/grant-requests.js';
import { driverFlow, driverRank, flowFilter, listOrders, listVisits, orderFilter, rankFilter, salesSummary, visitFilter, visitSummary } from '../services/reports.js';
import { cancelCard, cardsForPrint, createCards, linkCard } from '../services/cards.js';
import { adjustFood, decideExtra, foodHistory, foodWallet } from '../services/food.js';
import { clearPin, decideIdentify, IDENTIFY_SELECT, IDENTIFY_STATUS, pinState, setPin } from '../services/manual-id.js';
import { withdrawalRoutes } from './withdrawals.js';
import { getRecipe, recipeInput, setRecipe } from '../services/recipes.js';
import { cashFilter, cashMovements, cashSummary, decideReport, listReports, reportFilter, stockFilter, stockSummary } from '../services/staff-reports.js';
import { analysisFilter, listShifts, shiftAnalysis, shiftsFilter } from '../services/shift-analysis.js';
import { RESET_GROUPS, resetAllowed, stagingReset } from '../services/staging-reset.js';
import { timezone } from '../services/reports.js';
import { consumption, consumptionFilter } from '../services/consumption.js';
import { allBranches, assertBranches, assertInScope, branchFor, listBranch, listBranches, scopeOf } from '../services/branches.js';

/** Cashier stations. 'kitchen' is the old single kitchen counter: older screens may still send it, it means food. */
const STATION = z.enum(['gate', 'food', 'drinks', 'kitchen']).transform((s) => (s === 'kitchen' ? 'food' : s));

export const adminRouter = Router();
const ownerOnly = requireAuth(['owner']);
adminRouter.use(requireAuth(['owner', 'admin']));

const withClient = async <T>(fn: (c: Db) => Promise<T>) => {
  const c = await pool.connect();
  try { return await fn(c); } finally { c.release(); }
};

/** Vehicle and nationality of a visit `v` (a companion's reward row is not a vehicle). */
const VISIT_NAMES = `vc.name_ar AS vehicle, n.name_ar AS nationality FROM visits v
     LEFT JOIN vehicle_classes vc ON vc.id = v.vehicle_class_id AND vc.member_type = 'driver' LEFT JOIN nationalities n ON n.id = v.nationality_id`;

// ───────── Drivers (FR-3) ─────────
/**
 * Staff registers a driver at the counter (documents checked in person). The driver then signs in on their
 * own phone with the phone number + OTP; that first phone is activated without a second approval.
 */
adminRouter.post('/drivers', h(async (req, res) => {
  const common = { phone: z.string().trim().min(8).max(20), name: z.string().trim().min(2).max(100), approve: z.boolean().default(true) };
  const b = z.union([
    z.object({
      ...common,
      member_type: z.literal('driver').default('driver'),
      license_no: z.string().trim().min(4).max(40),
      national_id: z.string().trim().min(6).max(30).optional(),
      plate: z.string().trim().min(2).max(20),
    }),
    z.object({ ...common, member_type: z.enum([...COMPANION_TYPES, 'worker']), id_image_key: z.string().max(200) }),
  ]).parse(req.body);
  const phone = normalizePhone(b.phone);
  const actor = actorOf(req);
  const id = await tx(async (c) => {
    const existing = await one(c, `SELECT id FROM users WHERE phone = $1`, [phone]);
    if (existing) throw new DomainError('DUPLICATE', 'Phone already registered', { field: 'phone' });
    const u = await one(c, `INSERT INTO users (role, phone, name, status) VALUES ('driver',$1,$2,'pending') RETURNING id`, [phone, b.name]);
    await c.query(`INSERT INTO user_status_events (user_id, status, by_user_id) VALUES ($1,'pending',$2)`, [u.id, actor.userId ?? null]);
    await registerDriver(c, u.id, b.member_type === 'driver' ? {
      memberType: 'driver', name: b.name, licenseNo: b.license_no, nationalId: b.national_id, plate: b.plate,
    } : { memberType: b.member_type, name: b.name, idImageKey: b.id_image_key }, actor, { byStaff: true });
    if (b.approve) await changeDriverStatus(c, u.id, 'approve', actor);
    return u.id as string;
  });
  res.status(201).json({ id, phone });
}));

adminRouter.post('/uploads/id-card', h(async (req, res) => {
  const b = z.object({ content_type: z.enum(['image/jpeg', 'image/png', 'image/webp']) }).parse(req.body);
  const key = newObjectKey('id-card', b.content_type.split('/')[1]!.replace('jpeg', 'jpg'));
  res.json({ key, upload_url: signedUrl('put', key, 600), method: 'PUT' });
}));

adminRouter.get('/drivers', h(async (req, res) => {
  const q = z.object({
    status: z.enum(['pending', 'approved', 'rejected', 'suspended']).optional(),
    member_type: z.enum(MEMBER_TYPES).optional(),
    q: z.string().max(50).optional(),
  }).parse(req.query);
  res.json(await many(pool,
    `SELECT u.id, u.name, u.phone, u.status, p.member_type, p.plate, p.verification_status, p.created_at, p.verified_at
     FROM users u JOIN driver_profiles p ON p.user_id = u.id
     WHERE ($1::text IS NULL OR p.verification_status = $1)
       AND ($2::text IS NULL OR u.name ILIKE '%' || $2 || '%' OR p.plate ILIKE '%' || $2 || '%' OR u.phone LIKE '%' || $2 || '%')
       AND ($3::text IS NULL OR p.member_type = $3)
     ORDER BY p.created_at DESC LIMIT 200`, [q.status ?? null, q.q ?? null, q.member_type ?? null]));
}));

/** Detail with decrypted identifiers and a short-lived license image link. Reading PII is audited. */
adminRouter.get('/drivers/:id', h(async (req, res) => {
  const id = uuidParam(req);
  const out = await tx(async (c) => {
    const d = await one(c,
      `SELECT u.id, u.name, u.phone, u.status, u.created_at, p.*
       FROM users u JOIN driver_profiles p ON p.user_id = u.id
       WHERE u.id = $1`, [id]);
    if (!d) throw new DomainError('NOT_FOUND', 'Driver not found');
    await audit(c, actorOf(req), 'driver.pii_read', 'driver', id);
    const devices = await many(c,
      `SELECT id, kid, status, registered_at, approved_at, revoked_at FROM driver_devices WHERE user_id = $1 ORDER BY registered_at DESC`, [id]);
    const visits = await many(c,
      `SELECT v.id, v.occurred_at, v.outcome, v.points, v.cash_minor, v.source, ${VISIT_NAMES} WHERE v.driver_id = $1 ORDER BY v.occurred_at DESC LIMIT 20`, [id]);
    const licenseNo = d.license_no_enc ? decryptField(d.license_no_enc) : null;
    const nationalId = d.national_id_enc ? decryptField(d.national_id_enc) : null;
    return {
      id: d.id, name: d.name, phone: d.phone, status: d.status, member_type: d.member_type, plate: d.plate,
      verification_status: d.verification_status, reject_reason: d.reject_reason, verified_at: d.verified_at, created_at: d.created_at,
      license_no: licenseNo,
      national_id: nationalId,
      license_read: d.member_type === 'driver' ? await licenseCheck(c, id, d.license_image_key, { name: d.name, license_no: licenseNo, national_id: nationalId }) : null,
      license_image_url: d.license_image_key ? signedUrl('get', d.license_image_key, 300) : null,
      id_image_url: d.id_image_key ? signedUrl('get', d.id_image_key, 300) : null,
      balance: await balances(c, id), branch_balances: await branchBalances(c, id), pockets: await pockets(c, id),
      devices, recent_visits: visits, pin: await pinState(c, id),
    };
  });
  res.json(out);
}));

for (const action of ['approve', 'reject', 'suspend', 'reinstate'] as const) {
  adminRouter.post(`/drivers/:id/${action}`, h(async (req, res) => {
    const b = z.object({ reason: z.string().trim().max(500).optional() }).parse(req.body ?? {});
    await tx((c) => changeDriverStatus(c, uuidParam(req), action, actorOf(req), b.reason));
    res.json({ ok: true });
  }));
}

adminRouter.get('/driver-devices', h(async (req, res) => {
  const q = z.object({ status: z.enum(['pending', 'active', 'revoked']).default('pending') }).parse(req.query);
  res.json(await many(pool,
    `SELECT d.id, d.kid, d.status, d.registered_at, u.id AS driver_id, u.name AS driver_name, p.verification_status
     FROM driver_devices d JOIN users u ON u.id = d.user_id LEFT JOIN driver_profiles p ON p.user_id = u.id
     WHERE d.status = $1 ORDER BY d.registered_at DESC LIMIT 200`, [q.status]));
}));
adminRouter.post('/driver-devices/:id/approve', h(async (req, res) => {
  await tx((c) => approveDevice(c, uuidParam(req), actorOf(req)));
  res.json({ ok: true });
}));
adminRouter.post('/driver-devices/:id/revoke', h(async (req, res) => {
  await tx((c) => revokeDevice(c, uuidParam(req), actorOf(req)));
  res.json({ ok: true });
}));

// ───────── Vehicle classes (BR-4) ─────────
const vcSchema = z.object({
  code: z.string().trim().min(1).max(30),
  name_ar: z.string().trim().min(1).max(60),
  name_en: z.string().trim().max(60).optional(),
  reward_points: z.number().int().min(0).max(1_000_000),
  /** Extra points a gate cashier may add on a visit without approval. */
  extra_points_max: z.number().int().min(0).max(1_000_000).optional(),
  active: z.boolean().default(true),
});
adminRouter.get('/vehicle-classes', h(async (_req, res) => {
  res.json(await many(pool, `SELECT id, code, name_ar, name_en, reward_points, extra_points_max, active, member_type FROM vehicle_classes ORDER BY member_type = 'driver' DESC, code`));
}));
adminRouter.post('/vehicle-classes', allBranches, h(async (req, res) => {
  const b = vcSchema.parse(req.body);
  const row = await tx(async (c) => {
    const r = await one(c,
      `INSERT INTO vehicle_classes (code, name_ar, name_en, reward_points, active, extra_points_max)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [b.code, b.name_ar, b.name_en ?? null, b.reward_points, b.active, b.extra_points_max ?? 0]);
    await snapshotRules(c, auth(req).userId);
    await audit(c, actorOf(req), 'vehicle_class.create', 'vehicle_class', r.id, b);
    return r;
  });
  res.status(201).json(row);
}));
adminRouter.patch('/vehicle-classes/:id', allBranches, h(async (req, res) => {
  const b = vcSchema.partial().parse(req.body);
  const id = uuidParam(req);
  const row = await tx(async (c) => {
    const before = await one(c, `SELECT * FROM vehicle_classes WHERE id = $1 FOR UPDATE`, [id]);
    if (!before) throw new DomainError('NOT_FOUND');
    // Companion rows are fixed: only their points can change, and they never carry cash.
    if (before.member_type !== 'driver' && Object.keys(b).some((k) => k !== 'reward_points' && k !== 'extra_points_max')) {
      throw new DomainError('VALIDATION_FAILED', 'Only the points of a companion type can be changed');
    }
    // The place worker row gives food only (its daily allowance is set with the other rows' food).
    if (before.member_type === 'worker') throw new DomainError('VALIDATION_FAILED', 'A place worker gets no points');
    const r = await one(c,
      `UPDATE vehicle_classes SET code = COALESCE($2, code), name_ar = COALESCE($3, name_ar), name_en = COALESCE($4, name_en),
         reward_points = COALESCE($5, reward_points), active = COALESCE($6, active), extra_points_max = COALESCE($7, extra_points_max)
       WHERE id = $1 RETURNING *`,
      [id, b.code ?? null, b.name_ar ?? null, b.name_en ?? null, b.reward_points ?? null, b.active ?? null, b.extra_points_max ?? null]);
    await snapshotRules(c, auth(req).userId);
    await audit(c, actorOf(req), 'vehicle_class.update', 'vehicle_class', id, { before, after: r });
    return r;
  });
  res.json(row);
}));

// ───────── Nationalities, and trip cash per vehicle + nationality ─────────
const natSchema = z.object({ name_ar: z.string().trim().min(2).max(60), active: z.boolean().default(true) });
adminRouter.get('/nationalities', h(async (_req, res) => {
  res.json(await many(pool, `SELECT id, name_ar, active FROM nationalities ORDER BY name_ar`));
}));
adminRouter.post('/nationalities', allBranches, h(async (req, res) => {
  const b = natSchema.parse(req.body);
  res.status(201).json(await tx(async (c) => {
    const r = await one(c, `INSERT INTO nationalities (name_ar, active) VALUES ($1,$2) RETURNING id, name_ar, active`, [b.name_ar, b.active]);
    await audit(c, actorOf(req), 'nationality.create', 'nationality', r.id, b);
    return r;
  }));
}));
adminRouter.patch('/nationalities/:id', allBranches, h(async (req, res) => {
  const b = natSchema.partial().parse(req.body);
  const id = uuidParam(req);
  res.json(await tx(async (c) => {
    const before = await one(c, `SELECT id, name_ar, active FROM nationalities WHERE id = $1 FOR UPDATE`, [id]);
    if (!before) throw new DomainError('NOT_FOUND');
    const r = await one(c, `UPDATE nationalities SET name_ar = COALESCE($2, name_ar), active = COALESCE($3, active) WHERE id = $1 RETURNING id, name_ar, active`,
      [id, b.name_ar ?? null, b.active ?? null]);
    await audit(c, actorOf(req), 'nationality.update', 'nationality', id, { before, after: r });
    return r;
  }));
}));

const cashMinor = z.number().int().positive().max(100_000_000);
adminRouter.get('/vehicle-rates', h(async (_req, res) => {
  res.json(await many(pool,
    `SELECT r.id, r.vehicle_class_id, r.nationality_id, r.cash_minor, r.extra_cash_max_minor, r.active, vc.name_ar AS vehicle, vc.active AS vehicle_active,
       vc.reward_points, n.name_ar AS nationality, n.active AS nationality_active
     FROM vehicle_nationality_rates r JOIN vehicle_classes vc ON vc.id = r.vehicle_class_id JOIN nationalities n ON n.id = r.nationality_id
     ORDER BY vc.name_ar, n.name_ar`));
}));
adminRouter.post('/vehicle-rates', allBranches, h(async (req, res) => {
  const b = z.object({ vehicle_class_id: z.string().uuid(), nationality_id: z.string().uuid(), cash_minor: cashMinor, active: z.boolean().default(true) }).parse(req.body);
  res.status(201).json(await tx(async (c) => {
    const vc = await one(c, `SELECT 1 FROM vehicle_classes WHERE id = $1 AND member_type = 'driver'`, [b.vehicle_class_id]);
    const nat = await one(c, `SELECT 1 FROM nationalities WHERE id = $1`, [b.nationality_id]);
    if (!vc || !nat) throw new DomainError('VALIDATION_FAILED', 'Unknown vehicle or nationality');
    const r = await one(c,
      `INSERT INTO vehicle_nationality_rates (vehicle_class_id, nationality_id, cash_minor, active) VALUES ($1,$2,$3,$4)
       RETURNING id, vehicle_class_id, nationality_id, cash_minor, active`, [b.vehicle_class_id, b.nationality_id, b.cash_minor, b.active]);
    await snapshotRules(c, auth(req).userId);
    await audit(c, actorOf(req), 'vehicle_rate.create', 'vehicle_rate', r.id, b);
    return r;
  }));
}));
/** The pair itself is fixed; only its amount and whether it is offered can change. */
adminRouter.patch('/vehicle-rates/:id', allBranches, h(async (req, res) => {
  const b = z.object({
    cash_minor: cashMinor.optional(), active: z.boolean().optional(),
    /** Extra cash a gate cashier may add on this trip without approval. */
    extra_cash_max_minor: z.number().int().min(0).max(100_000_000).optional(),
  }).strict().parse(req.body);
  const id = uuidParam(req);
  res.json(await tx(async (c) => {
    const before = await one(c, `SELECT id, cash_minor, extra_cash_max_minor, active FROM vehicle_nationality_rates WHERE id = $1 FOR UPDATE`, [id]);
    if (!before) throw new DomainError('NOT_FOUND');
    const r = await one(c,
      `UPDATE vehicle_nationality_rates SET cash_minor = COALESCE($2, cash_minor), active = COALESCE($3, active),
         extra_cash_max_minor = COALESCE($4, extra_cash_max_minor) WHERE id = $1 RETURNING id, cash_minor, extra_cash_max_minor, active`,
      [id, b.cash_minor ?? null, b.active ?? null, b.extra_cash_max_minor ?? null]);
    await snapshotRules(c, auth(req).userId);
    await audit(c, actorOf(req), 'vehicle_rate.update', 'vehicle_rate', id, { before, after: r });
    return r;
  }));
}));

// ───────── Catalog (FR-12, BR-6) ─────────
const itemSchema = z.object({
  name_ar: z.string().trim().min(1).max(80),
  name_en: z.string().trim().max(80).optional(),
  category: z.string().trim().max(40).default('general'),
  price_points: z.number().int().positive().nullable().optional(),
  price_cash_minor: z.number().int().positive().nullable().optional(),
  active: z.boolean().default(true),
  food_kind_id: z.string().uuid().nullable().optional(),
  /** Branches where it is sold; none = every branch. */
  branch_ids: z.array(z.string().uuid()).max(50).optional(),
});
adminRouter.get('/catalog-items', h(async (_req, res) => {
  res.json(await many(pool, `SELECT i.*, i.branch_ids::text[] AS branch_ids, (SELECT count(*) FROM recipe_lines r WHERE r.item_id = i.id)::int AS recipe_count,
      ARRAY(SELECT b.name_ar FROM branches b WHERE b.id = ANY(i.branch_ids) ORDER BY b.sort, b.created_at) AS branch_names
    FROM catalog_items i ORDER BY i.category, i.name_ar`));
}));
// Standard recipe of an item: what one unit takes from the counter's materials (grams by weight, pieces by number).
adminRouter.get('/catalog-items/:id/recipe', h(async (req, res) => { res.json(await withClient((c) => getRecipe(c, uuidParam(req)))); }));
adminRouter.put('/catalog-items/:id/recipe', allBranches, h(async (req, res) => {
  const b = recipeInput.parse(req.body);
  res.json(await tx((c) => setRecipe(c, uuidParam(req), b, actorOf(req))));
}));
adminRouter.post('/catalog-items', allBranches, h(async (req, res) => {
  const b = itemSchema.parse(req.body);
  if (b.price_points == null && b.price_cash_minor == null && !b.food_kind_id) throw new DomainError('VALIDATION_FAILED', 'A price is required, unless the item is a meal option');
  const row = await tx(async (c) => {
    const where = await assertBranches(c, b.branch_ids ?? []);
    const r = await one(c,
      `INSERT INTO catalog_items (name_ar, name_en, category, price_points, price_cash_minor, active, food_kind_id, branch_ids)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::uuid[]) RETURNING *, branch_ids::text[] AS branch_ids`,
      [b.name_ar, b.name_en ?? null, b.category, b.price_points ?? null, b.price_cash_minor ?? null, b.active, b.food_kind_id ?? null, where]);
    await audit(c, actorOf(req), 'catalog_item.create', 'catalog_item', r.id, { ...b, branch_ids: where });
    return r;
  });
  res.status(201).json(row);
}));
adminRouter.patch('/catalog-items/:id', allBranches, h(async (req, res) => {
  const b = itemSchema.partial().parse(req.body);
  const id = uuidParam(req);
  const row = await tx(async (c) => {
    const before = await one(c, `SELECT *, branch_ids::text[] AS branch_ids FROM catalog_items WHERE id = $1 FOR UPDATE`, [id]);
    if (!before) throw new DomainError('NOT_FOUND');
    const next = { ...before, ...Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)) };
    if (b.branch_ids) next.branch_ids = await assertBranches(c, b.branch_ids);
    if (next.price_points == null && next.price_cash_minor == null && !next.food_kind_id) throw new DomainError('VALIDATION_FAILED', 'A price is required, unless the item is a meal option');
    const r = await one(c,
      `UPDATE catalog_items SET name_ar=$2, name_en=$3, category=$4, price_points=$5, price_cash_minor=$6, active=$7, food_kind_id=$8, branch_ids=$9::uuid[]
       WHERE id=$1 RETURNING *, branch_ids::text[] AS branch_ids`,
      [id, next.name_ar, next.name_en, next.category, next.price_points, next.price_cash_minor, next.active, next.food_kind_id ?? null, next.branch_ids]);
    await audit(c, actorOf(req), 'catalog_item.update', 'catalog_item', id, { before, after: r });
    return r;
  });
  res.json(row);
}));

// ───────── Food wallet: kinds, the meal of each vehicle / companion type, extra requests ─────────
adminRouter.get('/food', h(async (_req, res) => {
  res.json({
    kinds: await many(pool, `SELECT id, code, name_ar, sort, extra_max, station, active FROM food_kinds ORDER BY sort, name_ar`),
    allowances: await many(pool, `SELECT vehicle_class_id, food_kind_id, qty FROM vehicle_food_allowances ORDER BY vehicle_class_id, food_kind_id`),
  });
}));
const foodKindSchema = z.object({
  code: z.string().trim().min(1).max(30).regex(/^[A-Z0-9_]+$/),
  name_ar: z.string().trim().min(1).max(60),
  sort: z.number().int().min(0).max(999).default(0),
  extra_max: z.number().int().min(0).max(20).default(1),
  /** The counter that hands it out. */
  station: z.enum(['food', 'drinks']).default('food'),
  active: z.boolean().default(true),
});
adminRouter.post('/food/kinds', allBranches, h(async (req, res) => {
  const b = foodKindSchema.parse(req.body);
  const row = await tx(async (c) => {
    if (await one(c, `SELECT 1 FROM food_kinds WHERE code = $1`, [b.code])) throw new DomainError('DUPLICATE', 'Code already used', { field: 'code' });
    const r = await one(c, `INSERT INTO food_kinds (code, name_ar, sort, extra_max, active, station) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [b.code, b.name_ar, b.sort, b.extra_max, b.active, b.station]);
    await audit(c, actorOf(req), 'food_kind.create', 'food_kind', r.id, b);
    return r;
  });
  res.status(201).json(row);
}));
adminRouter.patch('/food/kinds/:id', allBranches, h(async (req, res) => {
  const b = foodKindSchema.partial().parse(req.body);
  const id = uuidParam(req);
  const row = await tx(async (c) => {
    const before = await one(c, `SELECT * FROM food_kinds WHERE id = $1 FOR UPDATE`, [id]);
    if (!before) throw new DomainError('NOT_FOUND');
    if (b.code && b.code !== before.code && await one(c, `SELECT 1 FROM food_kinds WHERE code = $1`, [b.code])) throw new DomainError('DUPLICATE', 'Code already used', { field: 'code' });
    const r = await one(c,
      `UPDATE food_kinds SET code = COALESCE($2, code), name_ar = COALESCE($3, name_ar), sort = COALESCE($4, sort),
         extra_max = COALESCE($5, extra_max), active = COALESCE($6, active), station = COALESCE($7, station) WHERE id = $1 RETURNING *`,
      [id, b.code ?? null, b.name_ar ?? null, b.sort ?? null, b.extra_max ?? null, b.active ?? null, b.station ?? null]);
    await audit(c, actorOf(req), 'food_kind.update', 'food_kind', id, { before, after: r });
    return r;
  });
  res.json(row);
}));
/** The whole meal of one vehicle or companion type; qty 0 removes a kind. */
adminRouter.put('/vehicle-classes/:id/food', allBranches, h(async (req, res) => {
  const b = z.object({ items: z.array(z.object({ food_kind_id: z.string().uuid(), qty: z.number().int().min(0).max(20) })).max(30) }).parse(req.body);
  const id = uuidParam(req);
  const rows = await tx(async (c) => {
    if (!(await one(c, `SELECT id FROM vehicle_classes WHERE id = $1 FOR UPDATE`, [id]))) throw new DomainError('NOT_FOUND');
    const before = await many(c, `SELECT food_kind_id, qty FROM vehicle_food_allowances WHERE vehicle_class_id = $1`, [id]);
    for (const i of b.items) {
      if (!(await one(c, `SELECT id FROM food_kinds WHERE id = $1`, [i.food_kind_id]))) throw new DomainError('VALIDATION_FAILED', 'Unknown food kind', { field: 'food_kind_id' });
      if (i.qty === 0) await c.query(`DELETE FROM vehicle_food_allowances WHERE vehicle_class_id = $1 AND food_kind_id = $2`, [id, i.food_kind_id]);
      else await c.query(
        `INSERT INTO vehicle_food_allowances (vehicle_class_id, food_kind_id, qty) VALUES ($1,$2,$3)
         ON CONFLICT (vehicle_class_id, food_kind_id) DO UPDATE SET qty = EXCLUDED.qty`, [id, i.food_kind_id, i.qty]);
    }
    const after = await many(c, `SELECT food_kind_id, qty FROM vehicle_food_allowances WHERE vehicle_class_id = $1 ORDER BY food_kind_id`, [id]);
    await audit(c, actorOf(req), 'vehicle_class.food', 'vehicle_class', id, { before, after });
    return after;
  });
  res.json(rows);
}));
adminRouter.get('/food-requests', h(async (req, res) => {
  const q = z.object({ status: z.enum(['pending', 'approved', 'rejected', 'expired']).optional(), branch_id: z.string().uuid().optional() }).parse(req.query);
  // An old pending request is shown as ended even before the worker marks it.
  res.json(await many(pool,
    `SELECT r.id, r.driver_id, r.scanner_id, r.reason, r.created_at, r.branch_id, (SELECT name_ar FROM branches WHERE id = r.branch_id) AS branch_name, r.decided_at, r.reject_reason, r.order_id,
       CASE WHEN r.status = 'pending' AND r.expires_at <= now() THEN 'expired' ELSE r.status END AS status,
       d.name AS driver_name, s.name AS cashier_name, x.name AS decided_by_name,
       (SELECT string_agg(COALESCE(i.name_ar, '—') || ' × ' || (l->>'qty'), '، ') FROM jsonb_array_elements(r.lines) l
         LEFT JOIN catalog_items i ON i.id = (l->>'item_id')::uuid) AS lines_text,
       (SELECT string_agg(k.name_ar || ' ' || t.n, '، ' ORDER BY k.sort) FROM (
          SELECT kind_id, sum(remaining)::int AS n FROM food_lots
          WHERE user_id = r.driver_id AND closed_at IS NULL AND remaining > 0 AND expires_at > now() GROUP BY kind_id) t
         JOIN food_kinds k ON k.id = t.kind_id) AS balance_text
     FROM food_extra_requests r JOIN users d ON d.id = r.driver_id JOIN users s ON s.id = r.scanner_id LEFT JOIN users x ON x.id = r.decided_by
     WHERE ($1::text IS NULL OR (CASE WHEN r.status = 'pending' AND r.expires_at <= now() THEN 'expired' ELSE r.status END) = $1)
       AND ($2::uuid IS NULL OR r.branch_id = $2)
     ORDER BY r.created_at DESC LIMIT 200`, [q.status ?? null, listBranch(req, q.branch_id)]));
}));
for (const action of ['approve', 'reject'] as const) {
  adminRouter.post(`/food-requests/:id/${action}`, h(async (req, res) => {
    const b = z.object({ reason: z.string().trim().max(300).optional() }).parse(req.body ?? {});
    if (action === 'reject' && !(b.reason && b.reason.length >= 2)) throw new DomainError('VALIDATION_FAILED', 'A reason is required', { field: 'reason' });
    res.json(await tx(async (c) => { await assertInScope(c, req, 'food_extra_requests', uuidParam(req)); return decideExtra(c, { id: uuidParam(req), approve: action === 'approve', reason: b.reason, actor: actorOf(req) }); }));
  }));
}
// ───────── Drivers without phone or card: identification requests (forgotten PIN), and clearing a PIN ─────────
adminRouter.get('/identify-requests', h(async (req, res) => {
  const q = z.object({ status: z.enum(['pending', 'active', 'ended', 'rejected', 'expired']).optional(), method: z.enum(['pin', 'approval', 'direct']).optional(), branch_id: z.string().uuid().optional() }).parse(req.query);
  res.json(await many(pool,
    `${IDENTIFY_SELECT} WHERE ($1::text IS NULL OR ${IDENTIFY_STATUS} = $1) AND ($2::text IS NULL OR m.method = $2) AND ($3::uuid IS NULL OR m.branch_id = $3) ORDER BY m.created_at DESC LIMIT 200`,
    [q.status ?? null, q.method ?? null, listBranch(req, q.branch_id)]));
}));
for (const action of ['approve', 'reject'] as const) {
  adminRouter.post(`/identify-requests/:id/${action}`, h(async (req, res) => {
    const b = z.object({ reason: z.string().trim().max(300).optional() }).parse(req.body ?? {});
    if (action === 'reject' && !(b.reason && b.reason.length >= 2)) throw new DomainError('VALIDATION_FAILED', 'A reason is required', { field: 'reason' });
    res.json(await tx(async (c) => { await assertInScope(c, req, 'manual_identifications', uuidParam(req)); return decideIdentify(c, { id: uuidParam(req), approve: action === 'approve', reason: b.reason, actor: actorOf(req) }); }));
  }));
}
/** A driver without a smartphone types their PIN at the administration, in person. */
adminRouter.put('/drivers/:id/pin', h(async (req, res) => {
  const b = z.object({ pin: z.string().max(10) }).parse(req.body);
  await tx((c) => setPin(c, { userId: uuidParam(req), pin: b.pin, byStaff: true, actor: actorOf(req) }));
  res.json(await tx((c) => pinState(c, uuidParam(req))));
}));
adminRouter.post('/drivers/:id/pin-clear', h(async (req, res) => {
  await tx((c) => clearPin(c, { driverId: uuidParam(req), actor: actorOf(req) }));
  res.json(await tx((c) => pinState(c, uuidParam(req))));
}));
adminRouter.get('/drivers/:id/food', h(async (req, res) => {
  const c = await pool.connect();
  try { res.json({ wallet: await foodWallet(c, uuidParam(req)), history: await foodHistory(c, uuidParam(req), 30) }); } finally { c.release(); }
}));
adminRouter.post('/drivers/:id/food-adjust', allBranches, h(async (req, res) => {
  const b = z.object({
    food_kind_id: z.string().uuid(), qty: z.number().int().min(-20).max(20).refine((x) => x !== 0), reason: z.string().trim().min(3).max(300),
    branch_ids: z.array(z.string().uuid()).max(50).default([]), // adding: where it can be received (none = every branch)
  }).parse(req.body);
  const id = uuidParam(req);
  await tx(async (c) => {
    if (!(await one(c, `SELECT 1 FROM driver_profiles WHERE user_id = $1`, [id]))) throw new DomainError('NOT_FOUND');
    await adjustFood(c, { driverId: id, kindId: b.food_kind_id, qty: b.qty, reason: b.reason, actor: actorOf(req), branches: b.qty > 0 ? await assertBranches(c, b.branch_ids) : [] });
  });
  res.json({ ok: true });
}));

// ───────── Cashiers' reports: cash received and handed back (gate), materials received and counted (food, drinks) ─────────
const materialSchema = z.object({
  name_ar: z.string().trim().min(1).max(60),
  station: z.enum(['food', 'drinks']),
  measure: z.enum(['weight', 'count']),
  unit_ar: z.string().trim().min(1).max(20).default('قطعة'),
  food_kind_id: z.string().uuid().nullable().default(null),
  sort: z.number().int().min(0).max(999).default(0),
  active: z.boolean().default(true),
  /** Branches where it is kept; none = every branch. */
  branch_ids: z.array(z.string().uuid()).max(50).optional(),
});
adminRouter.get('/stock-materials', h(async (_req, res) => {
  res.json(await many(pool,
    `SELECT m.*, m.branch_ids::text[] AS branch_ids, k.name_ar AS food_kind,
       ARRAY(SELECT b.name_ar FROM branches b WHERE b.id = ANY(m.branch_ids) ORDER BY b.sort, b.created_at) AS branch_names
     FROM stock_materials m LEFT JOIN food_kinds k ON k.id = m.food_kind_id ORDER BY m.station, m.sort, m.name_ar`));
}));
adminRouter.post('/stock-materials', allBranches, h(async (req, res) => {
  const b = materialSchema.parse(req.body);
  const row = await tx(async (c) => {
    if (await one(c, `SELECT 1 FROM stock_materials WHERE station = $1 AND name_ar = $2`, [b.station, b.name_ar])) throw new DomainError('DUPLICATE', 'Name already used at this counter', { field: 'name_ar' });
    const where = await assertBranches(c, b.branch_ids ?? []);
    const r = await one(c,
      `INSERT INTO stock_materials (name_ar, station, measure, unit_ar, food_kind_id, sort, active, branch_ids) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::uuid[])
       RETURNING *, branch_ids::text[] AS branch_ids`,
      [b.name_ar, b.station, b.measure, b.measure === 'weight' ? 'كجم' : b.unit_ar, b.food_kind_id, b.sort, b.active, where]);
    await audit(c, actorOf(req), 'stock_material.create', 'stock_material', r.id, b);
    return r;
  });
  res.status(201).json(row);
}));
/** The counter and the measure stay: past reports were written in them. Make a new material instead. */
adminRouter.patch('/stock-materials/:id', allBranches, h(async (req, res) => {
  const b = materialSchema.omit({ station: true, measure: true }).partial().parse(req.body);
  const id = uuidParam(req);
  const row = await tx(async (c) => {
    const before = await one(c, `SELECT * FROM stock_materials WHERE id = $1 FOR UPDATE`, [id]);
    if (!before) throw new DomainError('NOT_FOUND');
    if (b.name_ar && b.name_ar !== before.name_ar && await one(c, `SELECT 1 FROM stock_materials WHERE station = $1 AND name_ar = $2`, [before.station, b.name_ar])) {
      throw new DomainError('DUPLICATE', 'Name already used at this counter', { field: 'name_ar' });
    }
    const r = await one(c,
      `UPDATE stock_materials SET name_ar = COALESCE($2, name_ar), unit_ar = CASE WHEN measure = 'weight' THEN unit_ar ELSE COALESCE($3, unit_ar) END,
         food_kind_id = CASE WHEN $4 THEN $5::uuid ELSE food_kind_id END, sort = COALESCE($6, sort), active = COALESCE($7, active),
         branch_ids = COALESCE($8::uuid[], branch_ids)
       WHERE id = $1 RETURNING *, branch_ids::text[] AS branch_ids`,
      [id, b.name_ar ?? null, b.unit_ar ?? null, b.food_kind_id !== undefined, b.food_kind_id ?? null, b.sort ?? null, b.active ?? null,
        b.branch_ids ? await assertBranches(c, b.branch_ids) : null]);
    await audit(c, actorOf(req), 'stock_material.update', 'stock_material', id, { before, after: r });
    return r;
  });
  res.json(row);
}));
adminRouter.get('/staff-reports', h(async (req, res) => {
  const f = reportFilter.parse(req.query);
  f.branch_id = listBranch(req, f.branch_id) ?? undefined;
  const c = await pool.connect();
  try { res.json(await listReports(c, f, await timezone())); } finally { c.release(); }
}));
adminRouter.get('/staff-reports/cash', h(async (req, res) => {
  const f = cashFilter.parse(req.query);
  f.branch_id = listBranch(req, f.branch_id) ?? undefined;
  const c = await pool.connect();
  try {
    res.json({ ...(await cashSummary(c, f)), ...(f.scanner_id ? { movements: await cashMovements(c, f.scanner_id, f) } : {}) });
  } finally { c.release(); }
}));
/** Counters and stock are per branch: a branch manager's own, else the one asked for, else the main branch. */
async function stockBranch(c: Db, req: Request, asked?: string): Promise<string> {
  const mine = scopeOf(req);
  if (mine) return mine;
  if (asked) return asked;
  return (await one(c, `SELECT main_branch() AS id`)).id;
}
adminRouter.get('/staff-reports/stock', h(async (req, res) => {
  const f = stockFilter.parse(req.query);
  const c = await pool.connect();
  try { res.json(await stockSummary(c, { ...f, branch_id: await stockBranch(c, req, f.branch_id) })); } finally { c.release(); }
}));
// Shift analysis: materials received, made and left at a counter, or the cash at the gate, by shift or by period.
adminRouter.get('/shift-analysis/shifts', h(async (req, res) => {
  const f = shiftsFilter.parse(req.query);
  const c = await pool.connect();
  try { res.json(await listShifts(c, { ...f, branch_id: await stockBranch(c, req, f.branch_id) })); } finally { c.release(); }
}));
adminRouter.get('/shift-analysis', h(async (req, res) => {
  const f = analysisFilter.omit({ branch_id: true }).extend({ branch_id: z.string().uuid().optional() }).parse(req.query);
  const c = await pool.connect();
  try { res.json(await shiftAnalysis(c, { ...f, branch_id: await stockBranch(c, req, f.branch_id) })); } finally { c.release(); }
}));
for (const action of ['approve', 'reject'] as const) {
  adminRouter.post(`/staff-reports/:id/${action}`, h(async (req, res) => {
    const b = z.object({ note: z.string().trim().max(300).optional() }).parse(req.body ?? {});
    if (action === 'reject' && !(b.note && b.note.length >= 2)) throw new DomainError('VALIDATION_FAILED', 'A reason is required', { field: 'note' });
    res.json(await tx(async (c) => { await assertInScope(c, req, 'staff_reports', uuidParam(req)); return decideReport(c, { id: uuidParam(req), approve: action === 'approve', note: b.note, actor: actorOf(req) }); }));
  }));
}

// ───────── Staff and scanner devices (FR-4) ─────────
/** Who is signed in, with their branch (null = all branches). Read again when the owner ties or unties them. */
adminRouter.get('/me', h(async (req, res) => {
  res.json(await one(pool,
    `SELECT u.id, u.name, u.role, u.branch_id, b.name_ar AS branch_name FROM users u LEFT JOIN branches b ON b.id = u.branch_id WHERE u.id = $1`, [auth(req).userId]));
}));

// ───────── Branches: the owner adds and names them; everyone in the administration reads them ─────────
adminRouter.get('/branches', h(async (_req, res) => { res.json(await withClient((c) => listBranches(c))); }));
const branchBody = z.object({
  name_ar: z.string().trim().min(2).max(80),
  address: z.string().trim().max(200).nullish(),
  phone: z.string().trim().max(30).nullish(),
  sort: z.number().int().min(0).max(1000).optional(),
  active: z.boolean().optional(),
});
adminRouter.post('/branches', ownerOnly, h(async (req, res) => {
  const b = branchBody.parse(req.body);
  const row = await tx(async (c) => {
    if (await one(c, `SELECT 1 FROM branches WHERE name_ar = $1`, [b.name_ar])) throw new DomainError('DUPLICATE', 'A branch with this name exists', { field: 'name_ar' });
    const r = await one(c, `INSERT INTO branches (name_ar, address, phone, sort) VALUES ($1,$2,$3,$4) RETURNING *`, [b.name_ar, b.address ?? null, b.phone ?? null, b.sort ?? 0]);
    await audit(c, actorOf(req), 'branch.create', 'branch', r.id, { name_ar: b.name_ar });
    return r;
  });
  res.status(201).json(row);
}));
adminRouter.patch('/branches/:id', ownerOnly, h(async (req, res) => {
  const b = branchBody.partial().parse(req.body);
  const id = uuidParam(req);
  const row = await tx(async (c) => {
    const cur = await one(c, `SELECT * FROM branches WHERE id = $1 FOR UPDATE`, [id]);
    if (!cur) throw new DomainError('NOT_FOUND');
    if (b.name_ar && b.name_ar !== cur.name_ar && await one(c, `SELECT 1 FROM branches WHERE name_ar = $1`, [b.name_ar])) {
      throw new DomainError('DUPLICATE', 'A branch with this name exists', { field: 'name_ar' });
    }
    if (b.active === false && cur.active && !(await one(c, `SELECT 1 FROM branches WHERE active AND id <> $1`, [id]))) {
      throw new DomainError('INVALID_STATE', 'At least one branch stays open');
    }
    const r = await one(c,
      `UPDATE branches SET name_ar = COALESCE($2, name_ar), address = CASE WHEN $6 THEN $3 ELSE address END, phone = CASE WHEN $7 THEN $4 ELSE phone END,
         sort = COALESCE($5, sort), active = COALESCE($8, active) WHERE id = $1 RETURNING *`,
      [id, b.name_ar ?? null, b.address ?? null, b.phone ?? null, b.sort ?? null, b.address !== undefined, b.phone !== undefined, b.active ?? null]);
    // A stopped branch: its cashiers' sessions end (every request also checks the branch).
    if (b.active === false && cur.active) {
      await c.query(`UPDATE refresh_tokens SET revoked_at = now() WHERE revoked_at IS NULL AND user_id IN (SELECT id FROM users WHERE branch_id = $1)`, [id]);
    }
    await audit(c, actorOf(req), 'branch.update', 'branch', id, b);
    return r;
  });
  res.json(row);
}));

adminRouter.get('/staff', h(async (req, res) => {
  // A branch manager sees the people of their own branch (and themselves).
  res.json(await many(pool,
    `SELECT u.id, u.name, u.phone, u.email, u.role, u.station, u.status, u.totp_enabled, u.created_at, u.branch_id, br.name_ar AS branch_name,
       COALESCE(json_agg(json_build_object('id', d.id, 'name', d.name)) FILTER (WHERE d.id IS NOT NULL), '[]') AS devices
     FROM users u LEFT JOIN branches br ON br.id = u.branch_id
       LEFT JOIN staff_device_bindings b ON b.user_id = u.id LEFT JOIN scanner_devices d ON d.id = b.device_id
     WHERE u.role IN ('owner','admin','scanner') AND ($1::uuid IS NULL OR u.branch_id = $1 OR u.id = $2)
     GROUP BY u.id, br.name_ar ORDER BY u.role, u.name`, [scopeOf(req), auth(req).userId]));
}));
adminRouter.post('/staff', h(async (req, res) => {
  const b = z.object({
    name: z.string().trim().min(2).max(100),
    role: z.enum(['scanner', 'admin']),
    station: STATION.default('gate'),
    phone: z.string().optional(),
    email: z.string().email().optional(),
    password: z.string().min(8).max(200),
    /** Cashiers: their branch (a branch manager's own by default). Admins: a branch for a branch manager, none for all. */
    branch_id: z.string().uuid().nullish(),
  }).parse(req.body);
  if (b.role === 'admin' && auth(req).role !== 'owner') throw new DomainError('FORBIDDEN', 'Only the owner can create admins');
  if (!b.phone && !b.email) throw new DomainError('VALIDATION_FAILED', 'Phone or email required');
  const row = await tx(async (c) => {
    const branch = b.role === 'scanner' ? await branchFor(c, req, b.branch_id) : b.branch_id ? await branchFor(c, req, b.branch_id) : null;
    const r = await one(c,
      `INSERT INTO users (role, name, phone, email, password_hash, station, branch_id) VALUES ($1,$2,$3,$4,$5,$6,$7)
       RETURNING id, role, station, name, phone, email, status, branch_id`,
      [b.role, b.name, b.phone ? normalizePhone(b.phone) : null, b.email?.toLowerCase() ?? null, await hashPassword(b.password), b.role === 'scanner' ? b.station : 'gate', branch]);
    await c.query(`INSERT INTO user_status_events (user_id, status, by_user_id) VALUES ($1,'active',$2)`, [r.id, auth(req).userId]);
    await audit(c, actorOf(req), 'staff.create', 'user', r.id, { role: b.role, name: b.name, branch_id: branch, ...(b.role === 'scanner' ? { station: b.station } : {}) });
    return r;
  });
  res.status(201).json(row);
}));
adminRouter.patch('/staff/:id', h(async (req, res) => {
  const b = z.object({
    status: z.enum(['active', 'suspended']).optional(),
    password: z.string().min(8).max(200).optional(),
    name: z.string().trim().min(2).optional(),
    station: STATION.optional(),
    /** Moves a cashier (or ties / unties an admin, owner only). null unties an admin. */
    branch_id: z.string().uuid().nullish(),
  }).parse(req.body);
  const id = uuidParam(req);
  const row = await tx(async (c) => {
    const u = await one(c, `SELECT id, role, branch_id FROM users WHERE id = $1 AND role IN ('owner','admin','scanner') FOR UPDATE`, [id]);
    if (!u) throw new DomainError('NOT_FOUND');
    if (u.role === 'owner' || (u.role === 'admin' && auth(req).role !== 'owner')) throw new DomainError('FORBIDDEN');
    if (scopeOf(req) && u.branch_id !== scopeOf(req)) throw new DomainError('OTHER_BRANCH', 'Not your branch');
    if (b.station && u.role !== 'scanner') throw new DomainError('VALIDATION_FAILED', 'Only cashiers have a station');
    if (b.branch_id === null && u.role === 'scanner') throw new DomainError('VALIDATION_FAILED', 'A cashier works in a branch', { field: 'branch_id' });
    if (b.branch_id !== undefined && (b.branch_id ?? null) !== u.branch_id) {
      const to = b.branch_id ? await branchFor(c, req, b.branch_id) : null;
      await c.query(`UPDATE users SET branch_id = $2 WHERE id = $1`, [id, to]);
      // The tablets of the old branch stop taking this cashier (each tablet stands in one branch).
      await c.query(`DELETE FROM staff_device_bindings b USING scanner_devices d WHERE b.device_id = d.id AND b.user_id = $1 AND d.branch_id IS DISTINCT FROM $2`, [id, to]);
      await c.query(`UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [id]);
    }
    const r = await one(c,
      `UPDATE users SET station = COALESCE($5, station), status = COALESCE($2, status), name = COALESCE($3, name), password_hash = COALESCE($4, password_hash),
         failed_logins = CASE WHEN $4 IS NULL THEN failed_logins ELSE 0 END,
         locked_until = CASE WHEN $4 IS NULL THEN locked_until ELSE NULL END
       WHERE id = $1 RETURNING id, name, role, station, status, branch_id`,
      [id, b.status ?? null, b.name ?? null, b.password ? await hashPassword(b.password) : null, b.station ?? null]);
    if (b.status) {
      await c.query(`INSERT INTO user_status_events (user_id, status, by_user_id) VALUES ($1,$2,$3)`, [id, b.status, auth(req).userId]);
    }
    // Suspension or a password reset ends every existing session (the old password may be compromised).
    // A new station does not: every request reads the station from the database, and the app switches by itself
    // when it hears of the change (live 'session' event → bootstrap returns the new station).
    if (b.status === 'suspended' || b.password) {
      await c.query(`UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [id]);
    }
    await audit(c, actorOf(req), 'staff.update', 'user', id, { status: b.status, name: b.name, station: b.station, branch_id: b.branch_id, password_reset: !!b.password });
    return r;
  });
  res.json(row);
}));

adminRouter.get('/scanner-devices', h(async (req, res) => {
  res.json(await many(pool,
    `SELECT d.id, d.name, d.status, d.last_seen_at, d.last_sync_at, d.offline_valid_until, d.revoked_at, d.created_at, d.branch_id, br.name_ar AS branch_name,
       COALESCE(json_agg(json_build_object('id', u.id, 'name', u.name)) FILTER (WHERE u.id IS NOT NULL), '[]') AS staff
     FROM scanner_devices d JOIN branches br ON br.id = d.branch_id
       LEFT JOIN staff_device_bindings b ON b.device_id = d.id LEFT JOIN users u ON u.id = b.user_id
     WHERE ($1::uuid IS NULL OR d.branch_id = $1)
     GROUP BY d.id, br.name_ar ORDER BY d.created_at DESC`, [scopeOf(req)]));
}));

async function bindStaff(c: Db, deviceId: string, staffIds: string[]) {
  for (const s of staffIds) {
    const ok = await one(c, `SELECT u.branch_id = d.branch_id AS same FROM users u, scanner_devices d WHERE u.id = $1 AND u.role = 'scanner' AND d.id = $2`, [s, deviceId]);
    if (!ok) throw new DomainError('VALIDATION_FAILED', 'Only scanner staff can be bound', { staff_id: s });
    if (!ok.same) throw new DomainError('OTHER_BRANCH', 'This cashier works in another branch', { staff_id: s });
    await c.query(`INSERT INTO staff_device_bindings (user_id, device_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [s, deviceId]);
  }
}

/** Returns the device secret once; it is entered on the scanner device at setup. */
adminRouter.post('/scanner-devices', h(async (req, res) => {
  const b = z.object({ name: z.string().trim().min(1).max(60), staff_ids: z.array(z.string().uuid()).default([]), branch_id: z.string().uuid().optional() }).parse(req.body);
  const secret = randomToken(24);
  const row = await tx(async (c) => {
    // The tablet's branch: the one chosen, else the branch of its first cashier, else the admin's own (or the main one).
    const first = b.staff_ids[0] ? await one(c, `SELECT branch_id FROM users WHERE id = $1`, [b.staff_ids[0]]) : null;
    const branch = await branchFor(c, req, b.branch_id ?? (scopeOf(req) ? null : first?.branch_id) ?? null);
    const d = await one(c,
      `INSERT INTO scanner_devices (name, secret_hash, created_by, branch_id) VALUES ($1,$2,$3,$4) RETURNING id, name, status, created_at, branch_id`,
      [b.name, sha256(secret), auth(req).userId, branch]);
    await bindStaff(c, d.id, b.staff_ids);
    await audit(c, actorOf(req), 'scanner_device.create', 'scanner_device', d.id, { name: b.name, staff_ids: b.staff_ids });
    return d;
  });
  res.status(201).json({ ...row, device_secret: secret });
}));
adminRouter.put('/scanner-devices/:id/staff', h(async (req, res) => {
  const b = z.object({ staff_ids: z.array(z.string().uuid()) }).parse(req.body);
  const id = uuidParam(req);
  await tx(async (c) => {
    await assertInScope(c, req, 'scanner_devices', id);
    await c.query(`DELETE FROM staff_device_bindings WHERE device_id = $1`, [id]);
    await bindStaff(c, id, b.staff_ids);
    await audit(c, actorOf(req), 'scanner_device.bind', 'scanner_device', id, { staff_ids: b.staff_ids });
  });
  res.json({ ok: true });
}));
adminRouter.post('/scanner-devices/:id/revoke', h(async (req, res) => {
  const id = uuidParam(req);
  await tx(async (c) => {
    await assertInScope(c, req, 'scanner_devices', id);
    const r = await c.query(`UPDATE scanner_devices SET status = 'revoked', revoked_at = now() WHERE id = $1 AND status = 'active'`, [id]);
    if (!r.rowCount) throw new DomainError('NOT_FOUND', 'Device not found or already revoked');
    await audit(c, actorOf(req), 'scanner_device.revoke', 'scanner_device', id);
  });
  res.json({ ok: true });
}));

// ───────── Withdrawals (FR-14) ─────────
adminRouter.use('/withdrawals', withdrawalRoutes);

// ───────── Additions asked for by cashiers ─────────
adminRouter.get('/grant-requests', h(async (req, res) => {
  const q = z.object({ status: z.enum(['pending', 'approved', 'rejected']).optional(), branch_id: z.string().uuid().optional() }).parse(req.query);
  res.json(await withClient((c) => listGrantRequests(c, { status: q.status, branchId: listBranch(req, q.branch_id), limit: 200 })));
}));
for (const action of ['approve', 'reject'] as const) {
  adminRouter.post(`/grant-requests/:id/${action}`, h(async (req, res) => {
    const b = z.object({ reason: z.string().trim().max(500).optional() }).parse(req.body ?? {});
    const r = await tx(async (c) => { await assertInScope(c, req, 'grant_requests', uuidParam(req)); return decideGrant(c, { id: uuidParam(req), approve: action === 'approve', reason: b.reason, actor: actorOf(req) }); });
    emitRealtime(r.realtime);
    res.json(r.request);
  }));
}

// ───────── Flagged events (doc 06 §7) ─────────
adminRouter.get('/flagged-events', h(async (req, res) => {
  const q = z.object({ status: z.enum(['open', 'approved', 'rejected', 'written_off']).default('open'), branch_id: z.string().uuid().optional() }).parse(req.query);
  res.json(await many(pool,
    `SELECT f.id, f.client_event_id, f.type, f.reason_code, f.reason_detail, f.occurred_at, f.status, f.resolution_note,
       f.resolved_at, f.created_at, f.payload->'payload' AS payload, s.name AS scanner_name, d.name AS device_name,
       dr.name AS driver_name, f.driver_id, f.branch_id, (SELECT name_ar FROM branches WHERE id = f.branch_id) AS branch_name, vc.name_ar AS vehicle, n.name_ar AS nationality
     FROM flagged_events f LEFT JOIN users s ON s.id = f.scanner_id LEFT JOIN scanner_devices d ON d.id = f.device_id
     LEFT JOIN users dr ON dr.id = f.driver_id
     LEFT JOIN vehicle_classes vc ON vc.id::text = f.payload->'payload'->>'vehicle_class_id' AND vc.member_type = 'driver'
     LEFT JOIN nationalities n ON n.id::text = f.payload->'payload'->>'nationality_id'
     WHERE f.status = $1 AND ($2::uuid IS NULL OR f.branch_id = $2) ORDER BY f.created_at DESC LIMIT 200`, [q.status, listBranch(req, q.branch_id)]));
}));
adminRouter.post('/flagged-events/:id/resolve', h(async (req, res) => {
  const b = z.object({
    action: z.enum(['approve', 'reject', 'write_off']),
    note: z.string().trim().max(500).optional(),
  }).parse(req.body);
  const r = await tx(async (c) => { await assertInScope(c, req, 'flagged_events', uuidParam(req)); return resolveFlagged(c, { id: uuidParam(req), action: b.action, note: b.note, actor: actorOf(req) }); });
  emitRealtime(r.realtime);
  const { realtime: _r, ...body } = r;
  res.json(body);
}));

// ───────── Reports (FR-17) ─────────
adminRouter.get('/reports/summary', h(async (req, res) => {
  const q = z.object({ from: z.string().date().optional(), to: z.string().date().optional(), branch_id: z.string().uuid().optional() }).parse(req.query);
  const branch = listBranch(req, q.branch_id);
  const out = await tx(async (c) => {
    const { timezone } = await getRest(c);
    const today: string = (await one(c, `SELECT to_char((now() AT TIME ZONE $1)::date, 'YYYY-MM-DD') AS d`, [timezone])).d;
    const from = q.from ?? new Date(Date.parse(today) - 6 * 86400_000).toISOString().slice(0, 10);
    const to = q.to ?? today;
    const range = `(t.occurred_at AT TIME ZONE $1)::date BETWEEN $2::date AND $3::date AND ($4::uuid IS NULL OR t.branch_id = $4)`;
    const sums = `
      COALESCE(SUM(-e.amount) FILTER (WHERE w.code = 'ISSUANCE_POINTS'), 0)::bigint AS issued_points,
      COALESCE(SUM(-e.amount) FILTER (WHERE w.code = 'ISSUANCE_EGP'), 0)::bigint AS issued_cash_minor,
      COALESCE(SUM(e.amount) FILTER (WHERE w.code = 'SALES_POINTS'), 0)::bigint AS spent_points,
      COALESCE(SUM(e.amount) FILTER (WHERE w.code = 'SALES_EGP'), 0)::bigint AS spent_cash_minor,
      COALESCE(SUM(e.amount) FILTER (WHERE w.code = 'PAYOUTS_EGP'), 0)::bigint AS paid_out_minor`;
    const base = `FROM ledger_entries e JOIN wallets w ON w.id = e.wallet_id JOIN ledger_transactions t ON t.id = e.txn_id
                  WHERE w.kind = 'system' AND ${range}`;
    const totals = await one(c, `SELECT ${sums} ${base}`, [timezone, from, to, branch]);
    const daily = await many(c,
      `SELECT to_char((t.occurred_at AT TIME ZONE $1)::date, 'YYYY-MM-DD') AS day, ${sums} ${base} GROUP BY 1 ORDER BY 1`,
      [timezone, from, to, branch]);
    const perScanner = await many(c,
      `SELECT u.id, u.name,
         count(*) FILTER (WHERE v.txn_id IS NOT NULL)::int AS grants,
         count(*) FILTER (WHERE v.cash_minor > 0)::int AS cash_grants,
         COALESCE(SUM(v.points), 0)::bigint AS points,
         COALESCE(SUM(v.cash_minor), 0)::bigint AS cash_minor,
         count(*) FILTER (WHERE v.source = 'offline')::int AS offline_grants
       FROM visits v JOIN users u ON u.id = v.scanner_id
       WHERE (v.occurred_at AT TIME ZONE $1)::date BETWEEN $2::date AND $3::date AND ($4::uuid IS NULL OR v.branch_id = $4)
       GROUP BY u.id ORDER BY grants DESC`, [timezone, from, to, branch]);
    const pending = await one(c,
      `SELECT (SELECT count(*) FROM driver_profiles WHERE verification_status = 'pending')::int AS drivers,
              (SELECT count(*) FROM driver_devices d JOIN driver_profiles p ON p.user_id = d.user_id
                WHERE d.status = 'pending' AND p.verification_status = 'approved')::int AS devices,
              (SELECT count(*) FROM withdrawals WHERE status IN ('pending','approved') AND ($1::uuid IS NULL OR branch_id = $1))::int AS withdrawals,
              (SELECT count(*) FROM grant_requests WHERE status = 'pending' AND ($1::uuid IS NULL OR branch_id = $1))::int AS grant_requests,
              (SELECT count(*) FROM food_extra_requests WHERE status = 'pending' AND expires_at > now() AND ($1::uuid IS NULL OR branch_id = $1))::int AS food_requests,
              (SELECT count(*) FROM manual_identifications WHERE status = 'pending' AND created_at > now() - interval '120 minutes' AND ($1::uuid IS NULL OR branch_id = $1))::int AS identify_requests,
              -- What a cashier left waits for the next cashier first, not for the administration.
              (SELECT count(*) FROM staff_reports r WHERE r.status = 'pending' AND ($1::uuid IS NULL OR r.branch_id = $1)
                AND NOT (r.kind = 'stock_count' AND NOT EXISTS (SELECT 1 FROM staff_reports g WHERE g.handover_id = r.id)))::int AS staff_reports,
              (SELECT count(*) FROM flagged_events WHERE status = 'open' AND ($1::uuid IS NULL OR branch_id = $1))::int AS flagged,
              (SELECT count(*) FROM anomaly_alerts WHERE status = 'open')::int AS alerts`, [branch]);
    // For one branch: what drivers can spend there (their pockets of that branch, and those usable in every branch or in it with others).
    const liabilities = await one(c,
      `SELECT COALESCE(SUM(balance) FILTER (WHERE code='POINTS'),0)::bigint AS points_outstanding,
              COALESCE(SUM(balance) FILTER (WHERE code='EGP'),0)::bigint AS cash_outstanding_minor
       FROM wallets WHERE kind = 'driver' AND ($1::uuid IS NULL OR branches = '{}' OR $1 = ANY(branches))`, [branch]);
    const held = await one(c, `SELECT COALESCE(SUM(amount_minor),0)::bigint AS s FROM withdrawals WHERE status IN ('pending','approved') AND ($1::uuid IS NULL OR branch_id = $1)`, [branch]);
    return {
      from, to, branch_id: branch, totals, daily, per_scanner: perScanner, pending, otp_on_screen: config.otp.provider === 'screen',
      liabilities: { ...liabilities, cash_held_for_withdrawals_minor: held.s },
    };
  });
  res.json(out);
}));

adminRouter.get('/visits', h(async (req, res) => { const f = visitFilter.parse(req.query); res.json(await listVisits({ ...f, branch_id: listBranch(req, f.branch_id) ?? undefined })); }));
adminRouter.get('/orders', h(async (req, res) => { const f = orderFilter.parse(req.query); res.json(await listOrders({ ...f, branch_id: listBranch(req, f.branch_id) ?? undefined })); }));
/** Counts for the visits and sales page: same filters as the lists, without their row limit. */
adminRouter.get('/reports/visits', h(async (req, res) => { const f = visitFilter.parse(req.query); res.json(await visitSummary({ ...f, branch_id: listBranch(req, f.branch_id) ?? undefined })); }));
adminRouter.get('/reports/sales', h(async (req, res) => { const f = orderFilter.parse(req.query); res.json(await salesSummary({ ...f, branch_id: listBranch(req, f.branch_id) ?? undefined })); }));
adminRouter.get('/reports/flow', h(async (req, res) => { const f = flowFilter.parse(req.query); res.json(await driverFlow({ ...f, branch_id: listBranch(req, f.branch_id) ?? undefined })); }));
/** What left the kitchen and the cafe: finished items, who got them, who gave them, when. */
adminRouter.get('/reports/consumption', h(async (req, res) => { const f = consumptionFilter.parse(req.query); res.json(await consumption({ ...f, branch_id: listBranch(req, f.branch_id) ?? undefined })); }));
adminRouter.get('/reports/driver-rank', h(async (req, res) => { const f = rankFilter.parse(req.query); res.json(await driverRank({ ...f, branch_id: listBranch(req, f.branch_id) ?? undefined })); }));

// ───────── Admin grants (owner and admins) ─────────
/**
 * Gives points (anyone) or cash (drivers only) to an approved member. Add-only: deductions stay owner-only below.
 * The audit row holds the giver (actor), the recipient (entity), the asset and the amount. Cash grants also raise an
 * alert, because admins can approve withdrawals too.
 */
adminRouter.post('/drivers/:id/grants', allBranches, h(async (req, res) => {
  const id = uuidParam(req);
  const b = z.object({
    asset: z.enum(['POINTS', 'EGP']),
    amount: z.number().int().min(1).max(10_000_000), // points, or piastres (100,000 EGP)
    note: z.string().trim().max(500).optional(),
    /** Where it can be used; none = every branch. It belongs to the driver, not to a branch. */
    branch_ids: z.array(z.string().uuid()).max(50).default([]),
  }).parse(req.body);
  const key = idempotencyKey(req);
  const out = await tx(async (c) => {
    const d = await one(c, `SELECT member_type, verification_status FROM driver_profiles WHERE user_id = $1 FOR SHARE`, [id]);
    if (!d) throw new DomainError('NOT_FOUND', 'Driver not found');
    if (d.member_type === 'worker') throw new DomainError('WORKER_NO_REWARD', 'Place workers hold no points or cash');
    if (b.asset === 'EGP' && isCompanion(d.member_type)) {
      throw new DomainError('VALIDATION_FAILED', 'Companions have no cash balance', { field: 'asset' });
    }
    if (d.verification_status !== 'approved') throw new DomainError('DRIVER_NOT_ACTIVE', 'Account is not approved');
    const where = await assertBranches(c, b.branch_ids);
    const r = await post(c, {
      kind: 'ADJUSTMENT', idempotencyKey: `admin-grant:${key}`, actorId: auth(req).userId, sourceType: 'admin_grant',
      occurredAt: new Date(), meta: { note: b.note, ...(where.length ? { branch_ids: where } : {}) },
      legs: [{ system: b.asset === 'POINTS' ? 'ADJUSTMENTS_POINTS' : 'ADJUSTMENTS_EGP', asset: b.asset, amount: -b.amount }, { driver: id, asset: b.asset, amount: b.amount, branches: where }],
    });
    if (!r.replayed) {
      await audit(c, actorOf(req), 'ledger.grant', 'driver', id, { asset: b.asset, amount: b.amount, note: b.note || undefined, txn_id: r.txnId, ...(where.length ? { branch_ids: where } : {}) });
      if (b.asset === 'EGP') {
        const giver = await one(c, `SELECT name FROM users WHERE id = $1`, [auth(req).userId]);
        await c.query(
          `INSERT INTO anomaly_alerts (rule, subject_type, subject_id, window_key, details) VALUES ('ADMIN_CASH_GRANT','driver',$1,$2,$3)`,
          [id, r.txnId, JSON.stringify({ asset: b.asset, amount: b.amount, reason: b.note || undefined, by: auth(req).userId, by_name: giver?.name })]);
      }
      const what = b.asset === 'POINTS' ? `${b.amount} نقطة` : `${(b.amount / 100).toFixed(2)} ج.م`;
      await notifyUser(c, id, 'grant', 'منحة من الإدارة', `تمت إضافة ${what} إلى رصيدك${b.note ? ` (${b.note})` : ''}`, { asset: b.asset, amount: b.amount });
    }
    return { txn_id: r.txnId, replayed: r.replayed, balance: await balances(c, id) };
  });
  res.status(out.replayed ? 200 : 201).json(out);
}));

// ───────── Manual adjustment (owner only, T8) ─────────
adminRouter.post('/adjustments', allBranches, ownerOnly, h(async (req, res) => {
  const b = z.object({
    driver_id: z.string().uuid(),
    asset: z.enum(['POINTS', 'EGP']),
    amount: z.number().int().refine((n) => n !== 0, 'non-zero'),
    reason: z.string().trim().min(5).max(500),
    /** Adding: where it can be used (none = every branch). */
    branch_ids: z.array(z.string().uuid()).max(50).default([]),
    /** Taking off: only from what can be used in this branch (none = from any). */
    branch_id: z.string().uuid().nullish(),
  }).parse(req.body);
  const key = idempotencyKey(req);
  const out = await tx(async (c) => {
    const d = await one(c, `SELECT 1 FROM wallets WHERE user_id = $1`, [b.driver_id]);
    if (!d) throw new DomainError('NOT_FOUND', 'Driver wallet not found');
    const type = await memberTypeOf(c, b.driver_id);
    // A place worker holds nothing: a correction may take away, never add.
    if (type === 'worker' && b.amount > 0) throw new DomainError('WORKER_NO_REWARD', 'Place workers hold no points or cash');
    if (b.asset === 'EGP' && isCompanion(type)) {
      throw new DomainError('VALIDATION_FAILED', 'Companions have no cash balance', { field: 'asset' });
    }
    const sys = b.asset === 'POINTS' ? 'ADJUSTMENTS_POINTS' : 'ADJUSTMENTS_EGP';
    const where = b.amount > 0 ? await assertBranches(c, b.branch_ids) : [];
    const at = b.amount < 0 && b.branch_id ? (await assertBranches(c, [b.branch_id]))[0]! : null;
    const r = await post(c, {
      kind: 'ADJUSTMENT', idempotencyKey: `adj:${key}`, actorId: auth(req).userId, sourceType: 'manual',
      occurredAt: new Date(), meta: { reason: b.reason, ...(where.length ? { branch_ids: where } : {}), ...(at ? { branch_id: at } : {}) },
      legs: [{ system: sys, asset: b.asset, amount: -b.amount }, b.amount > 0 ? { driver: b.driver_id, asset: b.asset, amount: b.amount, branches: where } : { driver: b.driver_id, asset: b.asset, amount: b.amount, at }],
    });
    if (!r.replayed) {
      await audit(c, actorOf(req), 'ledger.adjustment', 'driver', b.driver_id, { asset: b.asset, amount: b.amount, reason: b.reason, txn_id: r.txnId });
      await c.query(
        `INSERT INTO anomaly_alerts (rule, subject_type, subject_id, window_key, details) VALUES ('MANUAL_ADJUSTMENT','driver',$1,$2,$3)`,
        [b.driver_id, r.txnId, JSON.stringify({ asset: b.asset, amount: b.amount, reason: b.reason, by: auth(req).userId })]);
      await notifyUser(c, b.driver_id, 'adjustment', 'تعديل على رصيدك', b.reason, { asset: b.asset, amount: b.amount });
    }
    return { txn_id: r.txnId, replayed: r.replayed, balance: await balances(c, b.driver_id) };
  });
  res.status(out.replayed ? 200 : 201).json(out);
}));

// ───────── Reasons the cashiers pick from (one list per place) ─────────
const reasonLabel = z.string().trim().min(2).max(120);
adminRouter.get('/reasons', h(async (_req, res) => {
  res.json(await many(pool, `SELECT id, context, label_ar, sort, active FROM reason_options ORDER BY context, sort, label_ar`));
}));
adminRouter.post('/reasons', allBranches, h(async (req, res) => {
  const b = z.object({ context: z.enum(REASON_CONTEXTS), label_ar: reasonLabel, sort: z.number().int().min(0).max(1000).optional() }).parse(req.body);
  res.status(201).json(await tx(async (c) => {
    const sort = b.sort ?? (await one(c, `SELECT COALESCE(max(sort), 0) + 1 AS n FROM reason_options WHERE context = $1`, [b.context])).n;
    const r = await one(c, `INSERT INTO reason_options (context, label_ar, sort) VALUES ($1,$2,$3) RETURNING id, context, label_ar, sort, active`, [b.context, b.label_ar, sort]);
    await audit(c, actorOf(req), 'reason.create', 'reason_option', r.id, r);
    return r;
  }));
}));
/** Rename, reorder or stop a reason. Old requests keep their own text. */
adminRouter.patch('/reasons/:id', allBranches, h(async (req, res) => {
  const b = z.object({ label_ar: reasonLabel.optional(), sort: z.number().int().min(0).max(1000).optional(), active: z.boolean().optional() }).strict().parse(req.body);
  const id = uuidParam(req);
  res.json(await tx(async (c) => {
    const before = await one(c, `SELECT id, context, label_ar, sort, active FROM reason_options WHERE id = $1 FOR UPDATE`, [id]);
    if (!before) throw new DomainError('NOT_FOUND');
    const r = await one(c,
      `UPDATE reason_options SET label_ar = COALESCE($2, label_ar), sort = COALESCE($3, sort), active = COALESCE($4, active)
       WHERE id = $1 RETURNING id, context, label_ar, sort, active`, [id, b.label_ar ?? null, b.sort ?? null, b.active ?? null]);
    await audit(c, actorOf(req), 'reason.update', 'reason_option', id, { before, after: r });
    return r;
  }));
}));

// ───────── Bonuses: to one person or a group, once or repeating (owner creates and stops them) ─────────
const bonusSchema = z.object({
  title: z.string().trim().min(2).max(120),
  asset: z.enum(['POINTS', 'EGP', 'FOOD']),
  amount: z.number().int().min(1).max(10_000_000), // per person: points, piastres, or the number of a food kind
  target: z.enum(['drivers', 'types', 'list', 'top']),
  food_kind_id: z.string().uuid().nullish(),
  food_valid_hours: z.number().int().min(1).max(2160).nullish(),
  member_types: z.array(z.enum(MEMBER_TYPES)).max(10).optional(),
  driver_ids: z.array(z.string().uuid()).max(500).optional(),
  top_n: z.number().int().min(1).max(100).nullish(),
  only_visited: z.boolean().optional(),
  every_n: z.number().int().min(1).max(365).nullish(),
  every_unit: z.enum(['day', 'week', 'month']).nullish(),
  starts_at: z.coerce.date().nullish(),
  ends_at: z.coerce.date().nullish(),
  /** The branches where it can be used; none = every branch. The bonus belongs to the person, not to a branch. */
  branch_ids: z.array(z.string().uuid()).max(50).optional(),
});
adminRouter.get('/bonuses', h(async (req, res) => {
  const q = z.object({ status: z.enum(['active', 'paused', 'ended']).optional() }).parse(req.query);
  res.json(await withClient((c) => listBonuses(c, q.status)));
}));
adminRouter.post('/bonuses/preview', h(async (req, res) => { res.json(await withClient((c) => previewBonus(c, bonusSchema.parse(req.body)))); }));
adminRouter.post('/bonuses', ownerOnly, h(async (req, res) => {
  const b = bonusSchema.parse(req.body);
  res.status(201).json(await tx((c) => createBonus(c, b, actorOf(req))));
}));
adminRouter.get('/bonuses/:id/runs', h(async (req, res) => { res.json(await withClient((c) => bonusRuns(c, uuidParam(req)))); }));
for (const action of ['pause', 'resume', 'end'] as const) {
  adminRouter.post(`/bonuses/:id/${action}`, ownerOnly, h(async (req, res) => {
    res.json(await tx((c) => setBonusState(c, uuidParam(req), action, actorOf(req))));
  }));
}

// ───────── Staging only: wipe the test data ─────────
adminRouter.get('/staging-reset', ownerOnly, h(async (_req, res) => { res.json({ enabled: resetAllowed(), groups: RESET_GROUPS }); }));
adminRouter.post('/staging-reset', allBranches, ownerOnly, h(async (req, res) => {
  const b = z.object({ groups: z.array(z.enum(RESET_GROUPS)).min(1), confirm: z.literal('امسح') }).parse(req.body);
  res.json(await stagingReset(b.groups, actorOf(req)));
}));

// ───────── Settings ─────────
const settingsSchema = z.object({
  cooldownMinutes: z.number().int().min(0).max(7 * 24 * 60),
  qrWindowSec: z.number().int().min(60).max(3600),
  qrReplayWindowSec: z.number().int().min(30).max(3600),
  rewardOverrideMaxPct: z.number().int().min(0).max(100),
  scannerDailyGrantCap: z.number().int().min(0).max(100_000),
  scannerDailyCashCapMinor: z.number().int().min(0),
  minWithdrawalMinor: z.number().int().min(1),
  orderConfirmTimeoutSec: z.number().int().min(15).max(600),
  requirePlatePhotoForCash: z.boolean(),
  newDestinationCooldownHours: z.number().int().min(0).max(168),
  maxClockSkewSec: z.number().int().min(0).max(3600),
  foodValidHours: z.number().int().min(1).max(72),
  kitchenDailyExtraCap: z.number().int().min(0).max(10_000),
  pointsSpendingEnabled: z.boolean(),
  withdrawalMethods: z.object({ cash: z.boolean(), instapay: z.boolean(), wallet: z.boolean(), bank: z.boolean() }).partial(),
  reasonOther: z.object({ food_extra: z.boolean(), reward_extra: z.boolean(), grant: z.boolean(), identify: z.boolean(), deduct: z.boolean() }).partial(),
  gateDailyExtraCap: z.object({ points: z.number().int().min(0).max(10_000_000), cashMinor: z.number().int().min(0).max(100_000_000) }).partial(),
  grantNoApproval: z.object({ points: z.number().int().min(0).max(10_000_000), cashMinor: z.number().int().min(0).max(100_000_000) }).partial(),
  gateDeductNoApproval: z.object({ points: z.number().int().min(0).max(10_000_000), cashMinor: z.number().int().min(0).max(100_000_000) }).partial(),
  manualIdentify: z.object({ enabled: z.boolean(), dailyCap: z.number().int().min(0).max(1000) }).partial(),
  recipeVariancePct: z.number().int().min(0).max(1000),
  workerDayStartHour: z.number().int().min(0).max(23),
  driverView: z.object({ points: z.boolean(), cash: z.boolean(), food: z.boolean(), rank: z.boolean(), rankList: z.boolean() }).partial(),
  gateMode: z.enum(['tables', 'manual']),
  manualRewardMax: z.object({ points: z.number().int().min(0).max(10_000_000), cashMinor: z.number().int().min(0).max(100_000_000) }).partial(),
  offline: z.object({
    maxOfflineHours: z.number().int().min(1).max(168),
    maxGrantsPerDevice: z.number().int().min(0),
    maxCashPerDeviceMinor: z.number().int().min(0),
    purchaseCapPointsPerDriver: z.number().int().min(0),
    cashPurchasesEnabled: z.boolean(),
    purchaseCapCashMinorPerDriver: z.number().int().min(0),
  }).partial(),
}).partial();

adminRouter.get('/settings', h(async (_req, res) => { res.json(await withClient((c) => getRest(c))); }));
adminRouter.patch('/settings', allBranches, ownerOnly, h(async (req, res) => {
  const b = z.object({ name: z.string().trim().min(1).max(100).optional(), settings: settingsSchema.optional() }).parse(req.body);
  const out = await tx(async (c) => {
    const before = await getRest(c);
    const merged = mergeSettings({
      ...before.settings, ...(b.settings ?? {}),
      offline: { ...before.settings.offline, ...(b.settings?.offline ?? {}) },
      withdrawalMethods: { ...before.settings.withdrawalMethods, ...(b.settings?.withdrawalMethods ?? {}) },
      reasonOther: { ...before.settings.reasonOther, ...(b.settings?.reasonOther ?? {}) },
      gateDailyExtraCap: { ...before.settings.gateDailyExtraCap, ...(b.settings?.gateDailyExtraCap ?? {}) },
      grantNoApproval: { ...before.settings.grantNoApproval, ...(b.settings?.grantNoApproval ?? {}) },
      gateDeductNoApproval: { ...before.settings.gateDeductNoApproval, ...(b.settings?.gateDeductNoApproval ?? {}) },
      manualIdentify: { ...before.settings.manualIdentify, ...(b.settings?.manualIdentify ?? {}) },
      driverView: { ...before.settings.driverView, ...(b.settings?.driverView ?? {}) },
      manualRewardMax: { ...before.settings.manualRewardMax, ...(b.settings?.manualRewardMax ?? {}) },
    });
    await c.query(`UPDATE rest_settings SET settings = $1, name = COALESCE($2, name), updated_at = now() WHERE id = 1`,
      [JSON.stringify(merged), b.name ?? null]);
    await audit(c, actorOf(req), 'settings.update', 'rest_settings', '1', { before, after: { name: b.name, settings: merged } });
    return getRest(c);
  });
  res.json(out);
}));

// ───────── A branch's own reward amounts and visit meal: no row = the shared table ─────────
const branchParam = async (c: Db, req: Request) => {
  const id = uuidParam(req);
  const mine = scopeOf(req);
  if (mine && mine !== id) throw new DomainError('OTHER_BRANCH', 'Not your branch');
  const b = await one(c, `SELECT id, name_ar FROM branches WHERE id = $1`, [id]);
  if (!b) throw new DomainError('NOT_FOUND');
  return b as { id: string; name_ar: string };
};
async function branchRewards(c: Db, branchId: string) {
  const vehicles = await many(c,
    `SELECT vc.id, vc.name_ar, vc.member_type, vc.active, vc.reward_points, vc.extra_points_max,
       o.reward_points AS own_points, o.extra_points_max AS own_extra,
       COALESCE((SELECT json_agg(json_build_object('food_kind_id', a.food_kind_id, 'qty', a.qty)) FROM vehicle_food_allowances a WHERE a.vehicle_class_id = vc.id), '[]') AS meal,
       m.items AS own_meal
     FROM vehicle_classes vc LEFT JOIN branch_vehicle_rewards o ON o.branch_id = $1 AND o.vehicle_class_id = vc.id
     LEFT JOIN branch_meals m ON m.branch_id = $1 AND m.vehicle_class_id = vc.id
     WHERE vc.member_type <> 'worker' ORDER BY vc.member_type <> 'driver', vc.name_ar`, [branchId]);
  const rates = await many(c,
    `SELECT r.vehicle_class_id, r.nationality_id, vc.name_ar AS vehicle, n.name_ar AS nationality, r.active AND n.active AND vc.active AS active,
       r.cash_minor, r.extra_cash_max_minor, o.cash_minor AS own_cash, o.extra_cash_max_minor AS own_extra
     FROM vehicle_nationality_rates r JOIN vehicle_classes vc ON vc.id = r.vehicle_class_id JOIN nationalities n ON n.id = r.nationality_id
     LEFT JOIN branch_trip_rates o ON o.branch_id = $1 AND o.vehicle_class_id = r.vehicle_class_id AND o.nationality_id = r.nationality_id
     ORDER BY vc.name_ar, n.name_ar`, [branchId]);
  return { vehicles, rates };
}
adminRouter.get('/branches/:id/rewards', h(async (req, res) => {
  res.json(await withClient(async (c) => { const b = await branchParam(c, req); return { branch_id: b.id, name_ar: b.name_ar, ...(await branchRewards(c, b.id)) }; }));
}));
/** A vehicle's own points in a branch; reward_points null = back to the shared amount. */
adminRouter.put('/branches/:id/vehicles/:vc', ownerOnly, h(async (req, res) => {
  const vcId = z.string().uuid().parse(req.params.vc);
  const v = z.object({ reward_points: z.number().int().min(0).max(100_000).nullable(), extra_points_max: z.number().int().min(0).max(100_000).nullish() }).parse(req.body);
  res.json(await tx(async (c) => {
    const b = await branchParam(c, req);
    if (!(await one(c, `SELECT 1 FROM vehicle_classes WHERE id = $1 AND member_type <> 'worker'`, [vcId]))) throw new DomainError('NOT_FOUND');
    const before = await one(c, `SELECT reward_points, extra_points_max FROM branch_vehicle_rewards WHERE branch_id = $1 AND vehicle_class_id = $2`, [b.id, vcId]);
    if (v.reward_points === null) await c.query(`DELETE FROM branch_vehicle_rewards WHERE branch_id = $1 AND vehicle_class_id = $2`, [b.id, vcId]);
    else await c.query(
      `INSERT INTO branch_vehicle_rewards (branch_id, vehicle_class_id, reward_points, extra_points_max) VALUES ($1,$2,$3,$4)
       ON CONFLICT (branch_id, vehicle_class_id) DO UPDATE SET reward_points = EXCLUDED.reward_points, extra_points_max = EXCLUDED.extra_points_max, updated_at = now()`,
      [b.id, vcId, v.reward_points, v.extra_points_max ?? null]);
    await snapshotRules(c, auth(req).userId);
    await audit(c, actorOf(req), 'branch.reward', 'branch', b.id, { vehicle_class_id: vcId, before, after: v.reward_points === null ? null : v });
    return { branch_id: b.id, name_ar: b.name_ar, ...(await branchRewards(c, b.id)) };
  }));
}));
/** A trip's own cash in a branch; cash_minor null = back to the shared amount. */
adminRouter.put('/branches/:id/trip-rates', ownerOnly, h(async (req, res) => {
  const v = z.object({
    vehicle_class_id: z.string().uuid(), nationality_id: z.string().uuid(),
    cash_minor: z.number().int().min(1).max(10_000_000).nullable(), extra_cash_max_minor: z.number().int().min(0).max(10_000_000).nullish(),
  }).parse(req.body);
  res.json(await tx(async (c) => {
    const b = await branchParam(c, req);
    if (!(await one(c, `SELECT 1 FROM vehicle_nationality_rates WHERE vehicle_class_id = $1 AND nationality_id = $2`, [v.vehicle_class_id, v.nationality_id]))) {
      throw new DomainError('RATE_NOT_SET', 'Set the shared price of this vehicle and nationality first');
    }
    const key = [b.id, v.vehicle_class_id, v.nationality_id];
    const before = await one(c, `SELECT cash_minor, extra_cash_max_minor FROM branch_trip_rates WHERE branch_id = $1 AND vehicle_class_id = $2 AND nationality_id = $3`, key);
    if (v.cash_minor === null) await c.query(`DELETE FROM branch_trip_rates WHERE branch_id = $1 AND vehicle_class_id = $2 AND nationality_id = $3`, key);
    else await c.query(
      `INSERT INTO branch_trip_rates (branch_id, vehicle_class_id, nationality_id, cash_minor, extra_cash_max_minor) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (branch_id, vehicle_class_id, nationality_id) DO UPDATE SET cash_minor = EXCLUDED.cash_minor, extra_cash_max_minor = EXCLUDED.extra_cash_max_minor, updated_at = now()`,
      [...key, v.cash_minor, v.extra_cash_max_minor ?? null]);
    await snapshotRules(c, auth(req).userId);
    await audit(c, actorOf(req), 'branch.trip_rate', 'branch', b.id, { ...v, before });
    return { branch_id: b.id, name_ar: b.name_ar, ...(await branchRewards(c, b.id)) };
  }));
}));
/** A vehicle's own visit meal in a branch (the whole list, empty = no meal); items null = back to the shared meal. */
adminRouter.put('/branches/:id/vehicles/:vc/meal', ownerOnly, h(async (req, res) => {
  const vcId = z.string().uuid().parse(req.params.vc);
  const v = z.object({ items: z.array(z.object({ food_kind_id: z.string().uuid(), qty: z.number().int().min(1).max(20) })).max(30).nullable() }).parse(req.body);
  res.json(await tx(async (c) => {
    const b = await branchParam(c, req);
    if (!(await one(c, `SELECT 1 FROM vehicle_classes WHERE id = $1 AND member_type <> 'worker'`, [vcId]))) throw new DomainError('NOT_FOUND');
    if (v.items) {
      const ids = [...new Set(v.items.map((i) => i.food_kind_id))];
      if (ids.length !== v.items.length) throw new DomainError('VALIDATION_FAILED', 'Each kind once', { field: 'items' });
      const n = (await one(c, `SELECT count(*)::int AS n FROM food_kinds WHERE id = ANY($1::uuid[])`, [ids])).n;
      if (n !== ids.length) throw new DomainError('VALIDATION_FAILED', 'Unknown food kind', { field: 'food_kind_id' });
    }
    const before = await one(c, `SELECT items FROM branch_meals WHERE branch_id = $1 AND vehicle_class_id = $2`, [b.id, vcId]);
    if (v.items === null) await c.query(`DELETE FROM branch_meals WHERE branch_id = $1 AND vehicle_class_id = $2`, [b.id, vcId]);
    else await c.query(
      `INSERT INTO branch_meals (branch_id, vehicle_class_id, items) VALUES ($1,$2,$3)
       ON CONFLICT (branch_id, vehicle_class_id) DO UPDATE SET items = EXCLUDED.items, updated_at = now()`, [b.id, vcId, JSON.stringify(v.items)]);
    await audit(c, actorOf(req), 'branch.meal', 'branch', b.id, { vehicle_class_id: vcId, before: before?.items ?? null, after: v.items });
    return { branch_id: b.id, name_ar: b.name_ar, ...(await branchRewards(c, b.id)) };
  }));
}));

// ───────── A branch's own settings: what it leaves out is the shared value ─────────
const branchSettingsSchema = settingsSchema.pick(Object.fromEntries(BRANCH_SETTING_KEYS.map((k) => [k, true])) as { [K in (typeof BRANCH_SETTING_KEYS)[number]]: true }).strict();

adminRouter.get('/branches/:id/settings', h(async (req, res) => {
  const id = uuidParam(req);
  const mine = scopeOf(req);
  if (mine && mine !== id) throw new DomainError('OTHER_BRANCH', 'Not your branch');
  res.json(await withClient(async (c) => {
    const b = await one(c, `SELECT id, name_ar, settings FROM branches WHERE id = $1`, [id]);
    if (!b) throw new DomainError('NOT_FOUND');
    const shared = (await getRest(c)).settings;
    return { branch_id: b.id, name_ar: b.name_ar, keys: BRANCH_SETTING_KEYS, own: b.settings, shared, settings: withBranch(shared, b.settings) };
  }));
}));
/** Replaces the branch's own values: a key left out follows the shared settings again. */
adminRouter.put('/branches/:id/settings', ownerOnly, h(async (req, res) => {
  const id = uuidParam(req);
  const own = branchSettingsSchema.parse(req.body?.settings ?? {});
  res.json(await tx(async (c) => {
    const before = await one(c, `SELECT id, name_ar, settings FROM branches WHERE id = $1 FOR UPDATE`, [id]);
    if (!before) throw new DomainError('NOT_FOUND');
    await c.query(`UPDATE branches SET settings = $2 WHERE id = $1`, [id, JSON.stringify(own)]);
    await audit(c, actorOf(req), 'branch.settings', 'branch', id, { before: before.settings, after: own });
    const shared = (await getRest(c)).settings;
    return { branch_id: id, name_ar: before.name_ar, keys: BRANCH_SETTING_KEYS, own, shared, settings: withBranch(shared, own) };
  }));
}));

// ───────── Printed cards ─────────
adminRouter.get('/cards', h(async (req, res) => {
  const q = z.object({ status: z.enum(['blank', 'linked', 'cancelled']).optional(), user_id: z.string().uuid().optional(), q: z.string().max(50).optional() }).parse(req.query);
  res.json(await many(pool,
    `SELECT k.id, k.serial, k.status, k.user_id, u.name, p.member_type, k.created_at, k.linked_at, l.name AS linked_by_name, k.cancelled_at, x.name AS cancelled_by_name, k.cancel_reason
     FROM cards k LEFT JOIN users u ON u.id = k.user_id LEFT JOIN driver_profiles p ON p.user_id = k.user_id
     LEFT JOIN users l ON l.id = k.linked_by LEFT JOIN users x ON x.id = k.cancelled_by
     WHERE ($1::text IS NULL OR k.status = $1) AND ($2::uuid IS NULL OR k.user_id = $2)
       AND ($3::text IS NULL OR u.name ILIKE '%' || $3 || '%' OR k.serial::text = ltrim($3, '0'))
     ORDER BY k.serial DESC LIMIT 500`, [q.status ?? null, q.user_id ?? null, q.q?.trim() || null]));
}));
adminRouter.post('/cards', h(async (req, res) => {
  const b = z.object({ count: z.number().int().min(1).max(100) }).parse(req.body);
  res.status(201).json(await tx((c) => createCards(c, b.count, actorOf(req))));
}));
adminRouter.post('/cards/print', h(async (req, res) => {
  const b = z.object({ ids: z.array(z.string().uuid()).min(1).max(100) }).parse(req.body);
  res.json(await tx((c) => cardsForPrint(c, b.ids, actorOf(req))));
}));
adminRouter.post('/cards/:id/cancel', h(async (req, res) => {
  const b = z.object({ reason: z.string().trim().max(300).optional() }).parse(req.body ?? {});
  await tx((c) => cancelCard(c, { id: uuidParam(req), reason: b.reason || undefined, actor: actorOf(req) }));
  res.json({ ok: true });
}));
/** Links a printed blank card by its number, or makes a new one for this account when no number is given. */
adminRouter.post('/drivers/:id/card', h(async (req, res) => {
  const b = z.object({ serial: z.number().int().positive().max(2_000_000_000).optional() }).parse(req.body ?? {});
  const actor = actorOf(req);
  res.status(201).json(await tx(async (c) => linkCard(c, {
    ...(b.serial ? { key: 'serial' as const, value: b.serial } : { key: 'id' as const, value: (await createCards(c, 1, actor))[0]!.id }), userId: uuidParam(req), actor,
  })));
}));

// ───────── Audit, alerts, reconciliation ─────────
adminRouter.get('/audit-logs', h(async (req, res) => {
  // The log covers every branch (and has no branch of its own): not for a branch manager.
  if (scopeOf(req)) throw new DomainError('FORBIDDEN', 'The audit log is for admins of all branches');
  const q = z.object({
    cursor: z.coerce.number().int().optional(),
    entity_type: z.string().max(40).optional(),
    action: z.string().max(60).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(100),
  }).parse(req.query);
  const rows = await listAudit(pool, { cursor: q.cursor, entityType: q.entity_type, action: q.action, limit: q.limit });
  res.json({ items: rows, next_cursor: rows.length === q.limit ? rows[rows.length - 1].id : null });
}));

adminRouter.get('/alerts', h(async (req, res) => {
  const q = z.object({ status: z.enum(['open', 'acknowledged', 'dismissed']).default('open') }).parse(req.query);
  res.json(await many(pool, `SELECT * FROM anomaly_alerts WHERE status = $1 ORDER BY created_at DESC LIMIT 200`, [q.status]));
}));
for (const [path, status] of [['ack', 'acknowledged'], ['dismiss', 'dismissed']] as const) {
  adminRouter.post(`/alerts/:id/${path}`, h(async (req, res) => {
    const id = uuidParam(req);
    await tx(async (c) => {
      const r = await c.query(
        `UPDATE anomaly_alerts SET status = $2, handled_by = $3, handled_at = now() WHERE id = $1 AND status = 'open'`,
        [id, status, auth(req).userId]);
      if (!r.rowCount) throw new DomainError('NOT_FOUND');
      await audit(c, actorOf(req), `alert.${path}`, 'anomaly_alert', id);
    });
    res.json({ ok: true });
  }));
}

adminRouter.post('/reconcile', ownerOnly, h(async (_req, res) => {
  const out = await tx(async (c) => {
    const v = await reconcile(c);
    await c.query(`INSERT INTO reconciliation_runs (ok, violations) VALUES ($1, $2)`, [v.length === 0, JSON.stringify(v)]);
    return { ok: v.length === 0, violations: v };
  });
  res.json(out);
}));
