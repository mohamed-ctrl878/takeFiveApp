import { parseArgs } from 'node:util';
import { pool, tx } from '../db.js';
import { hashPassword } from '../lib/crypto.js';

/** Usage: pnpm create-owner --name "..." --email owner@example.com --password '...' */
const { values } = parseArgs({ options: { name: { type: 'string' }, email: { type: 'string' }, phone: { type: 'string' }, password: { type: 'string' } } });
if (!values.name || (!values.email && !values.phone) || !values.password || values.password.length < 10) {
  console.error('Usage: create-owner --name NAME (--email EMAIL | --phone PHONE) --password PASSWORD(>=10 chars)');
  process.exit(1);
}
tx(async (c) => {
  const exists = await c.query(`SELECT 1 FROM users WHERE role = 'owner'`);
  if (exists.rowCount) throw new Error('An owner already exists');
  const r = await c.query(`INSERT INTO users (role, name, email, phone, password_hash) VALUES ('owner',$1,$2,$3,$4) RETURNING id`,
    [values.name, values.email?.toLowerCase() ?? null, values.phone ?? null, await hashPassword(values.password!)]);
  await c.query(`INSERT INTO user_status_events (user_id, status) VALUES ($1, 'active')`, [r.rows[0].id]);
  console.log(`owner created: ${r.rows[0].id}. Log in to the admin console and enrol TOTP.`);
}).then(() => pool.end()).catch((e) => { console.error(e.message); process.exit(1); });
