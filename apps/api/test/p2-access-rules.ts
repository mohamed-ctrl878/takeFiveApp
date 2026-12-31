/**
 * Phase 2, T2-01: who may call each route. p2-access-matrix.test.ts reads the routes from the app and checks
 * each one against these rules with a real request per caller. A new route fails that test until it is placed here.
 */
export type Who = 'anonymous' | 'owner' | 'admin' | 'branch_admin' | 'gate' | 'food' | 'drinks' | 'driver' | 'pending_driver' | 'companion';

const SIGNED_IN: Who[] = ['owner', 'admin', 'branch_admin', 'gate', 'food', 'drinks', 'driver', 'pending_driver', 'companion'];
const EVERYONE: Who[] = ['anonymous', ...SIGNED_IN];
const ADMINS: Who[] = ['owner', 'admin', 'branch_admin'];
const CASHIERS: Who[] = ['gate', 'food', 'drinks'];

/** Open to anyone: health checks, first-run setup, signing in, and the server clock the phone sets itself by. */
const PUBLIC = ['GET /healthz', 'GET /readyz', 'GET /v1/setup/status', 'POST /v1/setup/owner', 'POST /v1/auth/otp/request',
  'POST /v1/auth/otp/verify', 'POST /v1/auth/staff/login', 'POST /v1/auth/refresh', 'POST /v1/auth/logout', 'GET /v1/driver/server-time'];

/** Nobody with a normal session: the file links work only with their own signature; MFA setup only with the setup token. */
const NOBODY = ['PUT /v1/files/upload', 'GET /v1/files/download', 'POST /v1/auth/mfa/setup', 'POST /v1/auth/mfa/confirm'];

/** Only the owner: branches and their own amounts, bonuses, the shared settings, corrections, the books check, the staging wipe. */
const OWNER_ONLY = ['POST /v1/admin/branches', 'PATCH /v1/admin/branches/:id', 'POST /v1/admin/adjustments', 'POST /v1/admin/bonuses',
  'POST /v1/admin/bonuses/:id/pause', 'POST /v1/admin/bonuses/:id/resume', 'POST /v1/admin/bonuses/:id/end', 'GET /v1/admin/staging-reset',
  'POST /v1/admin/staging-reset', 'PATCH /v1/admin/settings', 'PUT /v1/admin/branches/:id/vehicles/:vc', 'PUT /v1/admin/branches/:id/trip-rates',
  'PUT /v1/admin/branches/:id/vehicles/:vc/meal', 'PUT /v1/admin/branches/:id/settings', 'POST /v1/admin/reconcile'];

/** Admins of all branches (not a branch manager): what every branch shares, additions to a balance, and the audit log (it covers every branch). */
const ALL_BRANCH_ADMINS = ['POST /v1/admin/vehicle-classes', 'PATCH /v1/admin/vehicle-classes/:id', 'POST /v1/admin/nationalities',
  'PATCH /v1/admin/nationalities/:id', 'POST /v1/admin/vehicle-rates', 'PATCH /v1/admin/vehicle-rates/:id', 'PUT /v1/admin/catalog-items/:id/recipe',
  'POST /v1/admin/catalog-items', 'PATCH /v1/admin/catalog-items/:id', 'POST /v1/admin/food/kinds', 'PATCH /v1/admin/food/kinds/:id',
  'PUT /v1/admin/vehicle-classes/:id/food', 'POST /v1/admin/drivers/:id/food-adjust', 'POST /v1/admin/stock-materials',
  'PATCH /v1/admin/stock-materials/:id', 'POST /v1/admin/drivers/:id/grants', 'POST /v1/admin/reasons', 'PATCH /v1/admin/reasons/:id',
  'GET /v1/admin/audit-logs'];

/** The gate cashier only. */
const GATE = ['POST /v1/scanner/scan', 'POST /v1/scanner/uploads/evidence', 'POST /v1/scanner/rewards', 'POST /v1/scanner/cash-outs',
  'GET /v1/scanner/withdrawals', 'GET /v1/scanner/withdrawals/:id', 'POST /v1/scanner/withdrawals/:id/approve', 'POST /v1/scanner/withdrawals/:id/paid',
  'POST /v1/scanner/withdrawals/:id/reject', 'GET /v1/scanner/pending', 'POST /v1/scanner/grant-requests', 'GET /v1/scanner/catalog',
  'POST /v1/scanner/orders', 'GET /v1/scanner/orders/:id', 'POST /v1/scanner/orders/:id/cancel', 'GET /v1/scanner/activity'];

/** A driver who is still waiting for approval may finish signing up, and read their notifications. */
const ONBOARDING = ['POST /v1/driver/register', 'POST /v1/driver/uploads/license', 'POST /v1/driver/license/read', 'POST /v1/driver/uploads/id-card',
  'POST /v1/driver/devices', 'GET /v1/driver/me', 'GET /v1/driver/notifications', 'POST /v1/driver/notifications/read', 'GET /v1/driver/push/key',
  'POST /v1/driver/push/subscribe', 'POST /v1/driver/push/unsubscribe'];

/** Drivers only, not companions. */
const DRIVERS_ONLY = ['GET /v1/driver/rank'];

export function expectedFor(route: string): Who[] | undefined {
  const [, path] = route.split(' ') as [string, string];
  if (PUBLIC.includes(route)) return EVERYONE;
  if (NOBODY.includes(route)) return [];
  if (OWNER_ONLY.includes(route)) return ['owner'];
  if (ALL_BRANCH_ADMINS.includes(route)) return ['owner', 'admin'];
  if (path.startsWith('/v1/admin/')) return ADMINS;
  if (path.startsWith('/v1/me/')) return SIGNED_IN;
  if (GATE.includes(route)) return ['gate'];
  if (path.startsWith('/v1/scanner/kitchen/')) return ['food', 'drinks'];
  if (path.startsWith('/v1/scanner/') || path.startsWith('/v1/sync/')) return CASHIERS;
  if (ONBOARDING.includes(route)) return ['driver', 'pending_driver', 'companion'];
  if (DRIVERS_ONLY.includes(route)) return ['driver'];
  if (path.startsWith('/v1/driver/')) return ['driver', 'companion'];
  return undefined;
}

/** Every route the rules name on purpose; the matrix test also fails on a route here that the app no longer has. */
export const NAMED = [...PUBLIC, ...NOBODY, ...OWNER_ONLY, ...ALL_BRANCH_ADMINS, ...GATE, ...ONBOARDING, ...DRIVERS_ONLY];
