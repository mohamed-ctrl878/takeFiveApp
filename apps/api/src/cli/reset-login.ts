import { parseArgs } from 'node:util';
import { pool, tx } from '../db.js';
import { hashPassword } from '../lib/crypto.js';

/**
 * Account recovery for the owner or an admin, run by someone with server access:
 *   pnpm --filter @tf/api reset-login --email owner@example.com [--password 'new long password']
 * Removes the authenticator (the next login enrols a new one), clears lockout, ends all sessions,
 * and optionally sets a new password. Recorded in the audit log.
 */
const { values } = parseArgs({ options: { email: { type: 'string' }, phone: { type: 'string' }, password: { type: 'string' } } });
if ((!values.email && !values.phone) || (values.password !== undefined && values.password.length < 10)) {
  console.error('Usage: reset-login (--email EMAIL | --phone PHONE) [--password NEW_PASSWORD(>=10 chars)]');
  process.exit(1);
}
tx(async (c) => {
  const u = await c.query(`SELECT id, role, name FROM users WHERE ${values.email ? 'email = lower($1)' : 'phone = $1'} AND role IN ('owner','admin')`,
    [values.email ?? values.phone]);
  if (!u.rowCount) throw new Error('No owner/admin account with that login');
  const { id, name, role } = u.rows[0];
  await c.query(
    `UPDATE users SET totp_enabled = false, totp_secret_enc = NULL, failed_logins = 0, locked_until = NULL,
       password_hash = COALESCE($2, password_hash) WHERE id = $1`,
    [id, values.password ? await hashPassword(values.password) : null]);
  await c.query(`UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [id]);
  await c.query(`INSERT INTO audit_logs (actor_id, actor_role, action, entity_type, entity_id, diff) VALUES (NULL, 'system', 'auth.reset_login', 'user', $1, $2)`,
    [id, JSON.stringify({ password_reset: !!values.password, via: 'cli' })]);
  console.log(`${role} "${name}": authenticator removed${values.password ? ', password changed' : ''}, sessions ended.`);
  console.log('Log in to the admin console; you will be asked to set up the authenticator app again.');
}).then(() => pool.end()).catch((e) => { console.error(e.message); process.exit(1); });
