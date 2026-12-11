import { config } from '../config.js';
import { pool, tx } from '../db.js';
import { hashPassword, randomToken, sha256 } from '../lib/crypto.js';

/**
 * Development seed: owner, vehicle classes, catalog, one scanner with a device.
 * Refuses to run in production or on a database that already has users.
 */
if (config.isProd) { console.error('seed-dev refuses to run in production'); process.exit(1); }

const OWNER = { email: 'owner@takefive.local', password: 'owner-password-1' };
const SCANNER = { phone: '+201000000100', password: 'scanner-pass-1' };

tx(async (c) => {
  const { rows } = await c.query(`SELECT count(*)::int AS n FROM users`);
  if (rows[0].n > 0) throw new Error('Database already has users; seed-dev only runs on an empty database');

  const owner = (await c.query(`INSERT INTO users (role, name, email, password_hash) VALUES ('owner','مالك الاستراحة',$1,$2) RETURNING id`,
    [OWNER.email, await hashPassword(OWNER.password)])).rows[0].id;
  await c.query(`INSERT INTO user_status_events (user_id, status) VALUES ($1,'active')`, [owner]);

  const classes: [string, string, number, number][] = [
    ['CAR', 'ملاكي', 10, 0], ['MINIBUS', 'ميكروباص', 30, 5000], ['BUS', 'أتوبيس', 50, 10000], ['TRUCK', 'نقل ثقيل', 20, 0],
  ];
  for (const [code, name, pts, cash] of classes) {
    await c.query(`INSERT INTO vehicle_classes (code, name_ar, reward_points, reward_cash_minor) VALUES ($1,$2,$3,$4)`, [code, name, pts, cash]);
  }
  const snap = (await c.query(`SELECT id, reward_points, reward_cash_minor, active FROM vehicle_classes`)).rows;
  await c.query(`INSERT INTO rules_versions (snapshot, created_by) VALUES ($1,$2)`,
    [JSON.stringify(Object.fromEntries(snap.map((r) => [r.id, { reward_points: r.reward_points, reward_cash_minor: r.reward_cash_minor, active: r.active }]))), owner]);

  const items: [string, string, number | null, number | null][] = [
    ['شاي', 'مشروبات', 10, 1000], ['قهوة', 'مشروبات', 15, 2000], ['مياه معدنية', 'مشروبات', 5, 700],
    ['ساندويتش فول', 'مأكولات', 15, 1500], ['وجبة كاملة', 'مأكولات', 60, 9000], ['سجائر', 'سوبرماركت', null, 9500],
  ];
  for (const [name, cat, pts, cash] of items) {
    await c.query(`INSERT INTO catalog_items (name_ar, category, price_points, price_cash_minor) VALUES ($1,$2,$3,$4)`, [name, cat, pts, cash]);
  }

  const scanner = (await c.query(`INSERT INTO users (role, name, phone, password_hash) VALUES ('scanner','كاشير المطعم',$1,$2) RETURNING id`,
    [SCANNER.phone, await hashPassword(SCANNER.password)])).rows[0].id;
  await c.query(`INSERT INTO user_status_events (user_id, status) VALUES ($1,'active')`, [scanner]);
  const secret = randomToken(24);
  const device = (await c.query(`INSERT INTO scanner_devices (name, secret_hash, created_by) VALUES ('جهاز المطعم',$1,$2) RETURNING id`,
    [sha256(secret), owner])).rows[0].id;
  await c.query(`INSERT INTO staff_device_bindings (user_id, device_id) VALUES ($1,$2)`, [scanner, device]);
  await c.query(`UPDATE rest_settings SET name = 'استراحة الطريق الصحراوي'`);

  console.log(`
Seeded.
  Admin console (http://localhost:5175): ${OWNER.email} / ${OWNER.password}  (first login enrols TOTP)
  Scanner app   (http://localhost:5174): device id ${device}
                                         device secret ${secret}
                                         login ${SCANNER.phone} / ${SCANNER.password}
  Driver app    (http://localhost:5173): any phone number; the OTP is printed by the API in dev
`);
}).then(() => pool.end()).catch((e) => { console.error(e.message); process.exit(1); });
