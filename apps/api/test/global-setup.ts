import pg from 'pg';
import { migrate } from '../src/cli/migrate-lib.js';

const SERVER = 'postgres://tf_owner:tf_owner_dev@localhost:5434';
/** `TF_TEST_WORKERS=4 pnpm test`: files run in parallel, each worker on its own copy of the migrated database (T0-06). */
export const workers = () => Math.max(1, Number(process.env.TF_TEST_WORKERS ?? 1) || 1);

async function recreate(admin: pg.Client, name: string, template?: string) {
  await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [name]);
  await admin.query(`DROP DATABASE IF EXISTS ${name}`);
  await admin.query(`CREATE DATABASE ${name}${template ? ` TEMPLATE ${template}` : ''}`);
}

export default async function setup() {
  const admin = new pg.Client({ connectionString: `${SERVER}/takefive` });
  await admin.connect();
  await recreate(admin, 'takefive_test');
  await migrate(`${SERVER}/takefive_test`, 'tf_app_dev', () => undefined);
  // Copies of the migrated database, one per worker (a copy takes a second; migrating each would take much longer).
  if (workers() > 1) for (let i = 1; i <= workers(); i++) await recreate(admin, `takefive_test_${i}`, 'takefive_test');
  await admin.end();
}
