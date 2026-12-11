import pg from 'pg';
import { migrate } from '../src/cli/migrate-lib.js';

export default async function setup() {
  const admin = new pg.Client({ connectionString: 'postgres://tf_owner:tf_owner_dev@localhost:5434/takefive' });
  await admin.connect();
  await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'takefive_test' AND pid <> pg_backend_pid()`);
  await admin.query('DROP DATABASE IF EXISTS takefive_test');
  await admin.query('CREATE DATABASE takefive_test');
  await admin.end();
  await migrate('postgres://tf_owner:tf_owner_dev@localhost:5434/takefive_test', 'tf_app_dev', () => undefined);
}
