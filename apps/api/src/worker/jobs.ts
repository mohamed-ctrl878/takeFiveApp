import { QR_FINISH_SEC } from '@tf/domain';
import { many, one, type Db } from '../db.js';
import { logger } from '../lib/logger.js';
import { reconcile } from '../ledger/ledger.js';
import { expireOrders } from '../services/orders.js';
import { branchesSettings, getRest } from '../services/settings.js';

/** Push delivery. The worker installs the Web Push sender when VAPID keys are configured; otherwise this logs. */
export interface PushSender { send(userId: string, title: string, body: string, data: unknown, kind?: string): Promise<void> }
export let pushSender: PushSender = { async send(userId, title) { logger.info({ userId, title }, 'push (no provider configured)'); } };
export function setPushSender(s: PushSender) { pushSender = s; }

/** Delivers outbox rows with retry/backoff; rows that fail 10 times stay as dead letters (attempts >= 10). */
export async function processOutbox(c: Db, batch = 100): Promise<number> {
  const rows = await many(c,
    `SELECT id, topic, payload, attempts FROM outbox_events
     WHERE processed_at IS NULL AND available_at <= now() AND attempts < 10
     ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED`, [batch]);
  for (const r of rows) {
    try {
      if (r.topic === 'notify.push') await pushSender.send(r.payload.user_id, r.payload.title, r.payload.body, r.payload.data, r.payload.kind);
      await c.query(`UPDATE outbox_events SET processed_at = now() WHERE id = $1`, [r.id]);
    } catch (e) {
      await c.query(
        `UPDATE outbox_events SET attempts = attempts + 1, last_error = $2,
           available_at = now() + make_interval(secs => LEAST(3600, 10 * power(2, attempts)))
         WHERE id = $1`, [r.id, String((e as Error).message).slice(0, 500)]);
    }
  }
  return rows.length;
}

export { expireOrders };

/** Nightly invariants (doc 03 §4.6). A violation raises a P1 alert. */
export async function runReconciliation(c: Db) {
  const v = await reconcile(c);
  await c.query(`INSERT INTO reconciliation_runs (ok, violations) VALUES ($1, $2)`, [v.length === 0, JSON.stringify(v)]);
  if (v.length) {
    logger.fatal({ violations: v }, 'P1: ledger reconciliation failed');
    await c.query(
      `INSERT INTO anomaly_alerts (rule, subject_type, subject_id, window_key, details) VALUES ('RECONCILIATION_FAILED','ledger',NULL,$1,$2)
       ON CONFLICT DO NOTHING`, [new Date().toISOString().slice(0, 10), JSON.stringify(v)]);
  }
  return v;
}

/** Rebuilds the daily_summary read model for the last N days (rest timezone). */
export async function rebuildDailySummary(c: Db, days = 2) {
  const { timezone } = await getRest(c);
  await c.query(
    `INSERT INTO daily_summary (day, issued_points, issued_cash_minor, spent_points, spent_cash_minor, paid_out_minor, visits, orders, updated_at)
     SELECT d.day,
       COALESCE(SUM(-e.amount) FILTER (WHERE w.code = 'ISSUANCE_POINTS'), 0),
       COALESCE(SUM(-e.amount) FILTER (WHERE w.code = 'ISSUANCE_EGP'), 0),
       COALESCE(SUM(e.amount) FILTER (WHERE w.code = 'SALES_POINTS'), 0),
       COALESCE(SUM(e.amount) FILTER (WHERE w.code = 'SALES_EGP'), 0),
       COALESCE(SUM(e.amount) FILTER (WHERE w.code = 'PAYOUTS_EGP'), 0),
       (SELECT count(*) FROM visits v WHERE (v.occurred_at AT TIME ZONE $1)::date = d.day),
       (SELECT count(*) FROM orders o WHERE o.status = 'paid' AND (o.occurred_at AT TIME ZONE $1)::date = d.day),
       now()
     FROM generate_series((now() AT TIME ZONE $1)::date - ($2::int - 1), (now() AT TIME ZONE $1)::date, interval '1 day') AS d(day)
     LEFT JOIN ledger_transactions t ON (t.occurred_at AT TIME ZONE $1)::date = d.day
     LEFT JOIN ledger_entries e ON e.txn_id = t.id
     LEFT JOIN wallets w ON w.id = e.wallet_id AND w.kind = 'system'
     GROUP BY d.day
     ON CONFLICT (day) DO UPDATE SET issued_points = EXCLUDED.issued_points, issued_cash_minor = EXCLUDED.issued_cash_minor,
       spent_points = EXCLUDED.spent_points, spent_cash_minor = EXCLUDED.spent_cash_minor, paid_out_minor = EXCLUDED.paid_out_minor,
       visits = EXCLUDED.visits, orders = EXCLUDED.orders, updated_at = now()`, [timezone, days]);
}

/** Housekeeping: old OTPs, QR nonces past any replay window, processed outbox rows. */
export async function cleanup(c: Db) {
  const { settings } = await getRest(c);
  await c.query(`DELETE FROM otp_codes WHERE created_at < now() - interval '1 day'`);
  // Keep a used code for as long as any code could still be accepted: an offline event may be maxOfflineHours (+ clock skew)
  // old, and the code it carries may be the QR life + the finish time older than that. Plus an hour to spare.
  // A branch may allow longer offline hours than the shared value: the longest one counts.
  const offlineHours = Math.max(settings.offline.maxOfflineHours, ...(await branchesSettings(c)).map((b) => b.settings.offline.maxOfflineHours));
  const keepSec = offlineHours * 3600 + settings.maxClockSkewSec + settings.qrWindowSec + QR_FINISH_SEC + 3600;
  await c.query(`DELETE FROM qr_nonce_uses WHERE used_at < now() - make_interval(secs => $1)`, [keepSec]);
  await c.query(`DELETE FROM qr_scans WHERE scanned_at < now() - make_interval(secs => $1)`, [keepSec + 3600]);
  // The tablets' times online: only the stretches an upload may still fall in, and always each tablet's last one.
  await c.query(`DELETE FROM scanner_device_syncs s WHERE at < now() - make_interval(secs => $1)
                   AND at < (SELECT max(at) FROM scanner_device_syncs x WHERE x.device_id = s.device_id)`, [keepSec]);
  const r = await one(c, `SELECT count(*)::int AS n FROM outbox_events WHERE processed_at IS NULL AND attempts >= 10`);
  if (r.n > 0) logger.warn({ dead_letters: r.n }, 'outbox has dead letters');
}
