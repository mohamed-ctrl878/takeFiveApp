import { parseArgs } from 'node:util';
import { randomBytes } from 'node:crypto';
import { config } from '../config.js';
import { pool, tx, type Db } from '../db.js';
import { encryptField, hashPassword } from '../lib/crypto.js';
import { newTotpSecret } from '../lib/totp.js';

/**
 * Accounts for the automated browser tests (E2E). STAGING ONLY: refuses on a production server.
 *
 *   node dist/cli/e2e-seed.js              -> removes leftovers of old runs, creates a fresh test admin, prints JSON
 *   node dist/cli/e2e-seed.js --cleanup    -> closes every test account and device (end of a run)
 *
 * Test accounts are recognisable and never mixed with real ones:
 *   admin email e2e-<run>@e2e.test, staff and drivers with phones under TEST_PHONE_PREFIX, devices named "E2E …".
 * The ledger is append-only, so their history stays; the accounts are closed so they can no longer sign in.
 * --owner-if-empty (CI's throw-away database only): with no owner yet, the test account becomes the owner, so the admin
 * console shows the login and not first setup. Never used on the staging server, where the real owner sets up.
 */
const { values } = parseArgs({ options: { cleanup: { type: 'boolean', default: false }, 'older-than-min': { type: 'string', default: '0' },
  'owner-if-empty': { type: 'boolean', default: false } } });

if (config.deployEnv === 'production') {
  console.error('e2e-seed is for staging only. On the server run: tf staging on');
  process.exit(1);
}

async function cleanup(c: Db, olderThanMin: number) {
  const prefix = config.testPhonePrefix;
  const users = await c.query(
    `UPDATE users SET status = 'closed'
     WHERE status <> 'closed' AND created_at < now() - make_interval(mins => $1)
       AND (email LIKE 'e2e-%@e2e.test' OR ($2 <> '' AND role IN ('scanner','driver') AND phone LIKE $2 || '%'))
     RETURNING id`, [olderThanMin, prefix]);
  const ids = users.rows.map((r) => r.id);
  if (ids.length) {
    await c.query(`INSERT INTO user_status_events (user_id, status, reason) SELECT unnest($1::uuid[]), 'closed', 'e2e cleanup'`, [ids]);
    await c.query(`UPDATE refresh_tokens SET revoked_at = now() WHERE revoked_at IS NULL AND user_id = ANY($1::uuid[])`, [ids]);
  }
  const devices = await c.query(
    `UPDATE scanner_devices SET status = 'revoked', revoked_at = now()
     WHERE status = 'active' AND name LIKE 'E2E %' AND created_at < now() - make_interval(mins => $1) RETURNING id`, [olderThanMin]);
  return { accounts_closed: ids.length, devices_revoked: devices.rowCount ?? 0 };
}

async function main() {
  if (values.cleanup) {
    const r = await tx((c) => cleanup(c, Number(values['older-than-min']) || 0));
    console.log(JSON.stringify({ ok: true, ...r }));
    return;
  }
  if (!config.testPhonePrefix) throw new Error('TEST_PHONE_PREFIX is not set: run "tf staging on" on the server');
  const run = randomBytes(4).toString('hex');
  const password = randomBytes(18).toString('base64url');
  const secret = newTotpSecret();
  const email = `e2e-${run}@e2e.test`;
  const out = await tx(async (c) => {
    // Runs are serialised by the pipeline; anything older than an hour is a crashed run.
    const stale = await cleanup(c, 60);
    const hasOwner = (await c.query(`SELECT 1 FROM users WHERE role = 'owner' AND status = 'active' LIMIT 1`)).rowCount;
    if (!hasOwner && !values['owner-if-empty']) throw new Error('No owner account yet: create it first (tf setup-code)');
    const role = hasOwner ? 'admin' : 'owner';
    const u = await c.query(
      `INSERT INTO users (role, name, email, password_hash, totp_secret_enc, totp_enabled) VALUES ($1,$2,$3,$4,$5,true) RETURNING id`,
      [role, `E2E اختبار آلي ${run}`, email, await hashPassword(password), encryptField(secret)]);
    await c.query(`INSERT INTO user_status_events (user_id, status, reason) VALUES ($1,'active','e2e run')`, [u.rows[0].id]);
    await c.query(`INSERT INTO audit_logs (actor_id, actor_role, action, entity_type, entity_id, diff) VALUES (NULL,'system','e2e.seed','user',$1,$2)`,
      [u.rows[0].id, JSON.stringify({ run, role })]);
    return { run, role, email, password, totp_secret: secret, test_phone_prefix: config.testPhonePrefix, stale };
  });
  console.log(JSON.stringify(out));
}

main().then(() => pool.end()).catch((e) => { console.error(e.message); process.exit(1); });
