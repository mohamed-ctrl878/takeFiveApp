import pg from 'pg';
import { DomainError } from '@tf/domain';
import { config } from '../config.js';
import type { Db } from '../db.js';
import { clearLedgerCaches } from '../ledger/ledger.js';
import { audit, type AuditActor } from './audit.js';

/**
 * Staging only: wipe test data so the rest can be tried again from a clean start. Never on production
 * (DEPLOY_ENV=production, the default of NODE_ENV=production; `tf staging on` makes a server staging).
 * Kept always: the owner accounts, the branches, the settings, the audit log, the system wallets.
 */
export const RESET_GROUPS = ['activity', 'drivers', 'staff', 'catalog', 'rewards'] as const;
export type ResetGroup = (typeof RESET_GROUPS)[number];

export const resetAllowed = () => config.deployEnv !== 'production';

/** Everything that happened: visits, sales, balances, withdrawals, requests, food, shift reports, gifts, notifications. */
const ACTIVITY = [
  'staff_report_lines', 'staff_reports', 'food_entries', 'food_extra_requests', 'bonus_payouts', 'bonus_runs', 'bonuses', 'food_lots',
  'order_items', 'orders', 'grant_requests', 'withdrawals', 'visits', 'manual_identifications', 'ledger_entries', 'ledger_transactions',
  'flagged_events', 'qr_nonce_uses', 'qr_scans', 'notifications', 'anomaly_alerts', 'outbox_events', 'daily_summary', 'reconciliation_runs',
  'license_reads',
];
/** The menu: items, meal kinds, the visit meals, materials and recipes. */
const CATALOG = ['recipe_history', 'recipe_lines', 'stock_materials', 'vehicle_food_allowances', 'branch_meals', 'catalog_items', 'food_kinds'];
/** The reward tables: nationalities, trip prices and the branches' own amounts (the driver vehicles are deleted after). */
const REWARDS = ['branch_trip_rates', 'branch_vehicle_rewards', 'vehicle_nationality_rates', 'nationalities'];

/** Wiping people or the menu wipes what happened first (it refers to them); the reward tables need the drivers gone. */
export function withNeeded(asked: ResetGroup[]): ResetGroup[] {
  const s = new Set<ResetGroup>(asked);
  if (s.has('rewards')) s.add('drivers');
  if (s.size) s.add('activity');
  return RESET_GROUPS.filter((g) => s.has(g));
}

export async function stagingReset(groupsAsked: ResetGroup[], actor: AuditActor) {
  if (!resetAllowed()) throw new DomainError('FORBIDDEN', 'Wiping data is for staging only');
  const groups = withNeeded(groupsAsked);
  if (!groups.length) throw new DomainError('VALIDATION_FAILED', 'Choose what to wipe', { field: 'groups' });
  const has = (g: ResetGroup) => groups.includes(g);
  const c = new pg.Client({ connectionString: config.databaseOwnerUrl });
  await c.connect();
  const n = async (sql: string, params: unknown[] = []) => (await c.query(sql, params)).rowCount ?? 0;
  try {
    await c.query('BEGIN');
    const counts = {
      visits: Number((await c.query(`SELECT count(*) FROM visits`)).rows[0].count),
      orders: Number((await c.query(`SELECT count(*) FROM orders`)).rows[0].count),
      drivers: 0, staff: 0, items: 0, vehicles: 0,
    };
    // One statement: a table may only be emptied together with every table that refers to it.
    const tables = [...ACTIVITY, ...(has('catalog') ? CATALOG : []), ...(has('rewards') ? REWARDS : []), ...(has('drivers') ? ['cards'] : [])];
    if (has('catalog')) counts.items = Number((await c.query(`SELECT count(*) FROM catalog_items`)).rows[0].count);
    await c.query(`TRUNCATE ${tables.join(', ')} RESTART IDENTITY`);

    if (has('drivers')) {
      const ids = (await c.query(`SELECT id FROM users WHERE role = 'driver'`)).rows.map((r) => r.id);
      for (const t of ['driver_devices', 'driver_profiles', 'refresh_tokens', 'push_subscriptions', 'user_status_events']) {
        await c.query(`DELETE FROM ${t} WHERE user_id = ANY($1::uuid[])`, [ids]);
      }
      await c.query(`DELETE FROM wallets WHERE kind = 'driver'`);
      await c.query(`DELETE FROM otp_codes`);
      counts.drivers = await n(`DELETE FROM users WHERE role = 'driver'`);
    } else {
      await c.query(`UPDATE wallets SET balance = 0 WHERE kind = 'driver' AND balance <> 0`);
    }

    if (has('staff')) {
      const ids = (await c.query(`SELECT id FROM users WHERE role IN ('admin','scanner')`)).rows.map((r) => r.id);
      // What they did stays readable in the audit log; the rows that name them keep no link.
      await c.query(`UPDATE driver_devices SET approved_by = NULL WHERE approved_by = ANY($1::uuid[])`, [ids]);
      await c.query(`UPDATE driver_profiles SET verified_by = NULL WHERE verified_by = ANY($1::uuid[])`, [ids]);
      await c.query(`UPDATE scanner_devices SET created_by = NULL WHERE created_by = ANY($1::uuid[])`, [ids]);
      await c.query(`UPDATE rules_versions SET created_by = NULL WHERE created_by = ANY($1::uuid[])`, [ids]);
      if (!has('drivers')) {
        for (const col of ['created_by', 'linked_by', 'cancelled_by']) await c.query(`UPDATE cards SET ${col} = NULL WHERE ${col} = ANY($1::uuid[])`, [ids]);
      }
      await c.query(`UPDATE user_status_events SET by_user_id = NULL WHERE by_user_id = ANY($1::uuid[])`, [ids]);
      for (const t of ['staff_device_bindings', 'refresh_tokens', 'push_subscriptions', 'user_status_events']) {
        await c.query(`DELETE FROM ${t} WHERE user_id = ANY($1::uuid[])`, [ids]);
      }
      counts.staff = await n(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [ids]);
    }

    if (has('rewards')) {
      const classes = `SELECT id FROM vehicle_classes WHERE member_type = 'driver'`;
      if (!has('catalog')) {
        await c.query(`DELETE FROM vehicle_food_allowances WHERE vehicle_class_id IN (${classes})`);
        await c.query(`DELETE FROM branch_meals WHERE vehicle_class_id IN (${classes})`);
      }
      counts.vehicles = await n(`DELETE FROM vehicle_classes WHERE member_type = 'driver'`);
    }

    await audit(c as unknown as Db, actor, 'staging.reset', 'rest_settings', '1', { groups, counts });
    await c.query('COMMIT');
    clearLedgerCaches();
    return { groups, counts };
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    await c.end();
  }
}
