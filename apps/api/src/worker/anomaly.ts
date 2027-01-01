import { many, type Db } from '../db.js';
import { branchesSettings } from '../services/settings.js';
import { notifyUser } from '../services/notify.js';

interface Alert { rule: string; subjectType: string; subjectId: string; windowKey: string; details: Record<string, unknown> }

/** Rule-based anomaly detection (doc 05 §6). Thresholds are conservative and need a minimum sample. */
export async function detectAnomalies(c: Db, now = new Date()): Promise<Alert[]> {
  // The wait between visits is each branch's own, and counts visits in that branch only.
  const branches = await branchesSettings(c);
  const waitOf = Object.fromEntries(branches.map((b) => [b.id, b.settings.cooldownMinutes]));
  // A tablet may stay offline as long as its branch allows.
  const offlineSecOf = Object.fromEntries(branches.map((b) => [b.id, Math.floor(b.settings.offline.maxOfflineHours * 3600 * 0.8)]));
  const alerts: Alert[] = [];
  const hourKey = now.toISOString().slice(0, 13);
  const dayKey = now.toISOString().slice(0, 10);

  // 1. Grants per scanner in the last hour > 3x that scanner's trailing 7-day hourly average (min 10 grants).
  const burst = await many(c,
    `WITH lasthour AS (
       SELECT scanner_id, count(*) AS n FROM visits WHERE txn_id IS NOT NULL AND occurred_at > $1::timestamptz - interval '1 hour' GROUP BY scanner_id),
     base_rate AS (
       SELECT scanner_id, count(*)::numeric / (7 * 24) AS avg_per_hour FROM visits
       WHERE txn_id IS NOT NULL AND occurred_at > $1::timestamptz - interval '7 days' AND occurred_at <= $1::timestamptz - interval '1 hour'
       GROUP BY scanner_id)
     SELECT l.scanner_id, l.n, COALESCE(t.avg_per_hour, 0) AS avg FROM lasthour l LEFT JOIN base_rate t USING (scanner_id)
     WHERE l.n >= 10 AND l.n > 3 * GREATEST(COALESCE(t.avg_per_hour, 0), 1)`, [now]);
  for (const r of burst) alerts.push({ rule: 'GRANT_BURST', subjectType: 'scanner', subjectId: r.scanner_id, windowKey: hourKey, details: { last_hour: r.n, trailing_avg: Number(r.avg) } });

  // 2. Cash-grant ratio per scanner > rest average + 30 points over 7 days (min 20 grants). Doc 05 T3.
  const ratio = await many(c,
    `WITH s AS (
       SELECT scanner_id, count(*) AS n, count(*) FILTER (WHERE cash_minor > 0) AS cash FROM visits
       WHERE txn_id IS NOT NULL AND occurred_at > $1::timestamptz - interval '7 days' GROUP BY scanner_id),
     r AS (SELECT SUM(cash)::numeric / NULLIF(SUM(n), 0) AS avg FROM s)
     SELECT s.scanner_id, s.n, s.cash, s.cash::numeric / s.n AS ratio, r.avg FROM s, r
     WHERE s.n >= 20 AND s.cash::numeric / s.n > COALESCE(r.avg, 0) + 0.30`, [now]);
  for (const r of ratio) alerts.push({ rule: 'CASH_RATIO_HIGH', subjectType: 'scanner', subjectId: r.scanner_id, windowKey: dayKey,
    details: { grants: r.n, cash_grants: r.cash, ratio: Number(r.ratio), rest_avg: Number(r.avg) } });

  // 3. Same driver rewarded just after the cooldown boundary (within 15 min) >= 3 times in 7 days.
  const edge = await many(c,
    `WITH v AS (
       SELECT driver_id, occurred_at, (($2::jsonb) ->> branch_id::text)::int AS wait,
              lag(occurred_at) OVER (PARTITION BY driver_id, branch_id ORDER BY occurred_at) AS prev
       FROM visits WHERE txn_id IS NOT NULL AND occurred_at > $1::timestamptz - interval '7 days')
     SELECT driver_id, count(*) AS n FROM v
     WHERE prev IS NOT NULL AND wait IS NOT NULL AND occurred_at - prev BETWEEN make_interval(mins => wait) AND make_interval(mins => wait + 15)
     GROUP BY driver_id HAVING count(*) >= 3`, [now, JSON.stringify(waitOf)]);
  for (const r of edge) alerts.push({ rule: 'COOLDOWN_EDGE', subjectType: 'driver', subjectId: r.driver_id, windowKey: dayKey, details: { occurrences: r.n } });

  // 4. Withdrawal > 80% of lifetime cash earnings within 24 h of the first reward.
  const fast = await many(c,
    `WITH first AS (SELECT driver_id, min(occurred_at) AS first_at, SUM(cash_minor) AS earned FROM visits WHERE txn_id IS NOT NULL GROUP BY driver_id)
     SELECT w.id, w.driver_id, w.amount_minor, f.earned FROM withdrawals w JOIN first f USING (driver_id)
     WHERE w.created_at > $1::timestamptz - interval '1 day' AND w.created_at < f.first_at + interval '24 hours'
       AND f.earned > 0 AND w.amount_minor > 0.8 * f.earned`, [now]);
  for (const r of fast) alerts.push({ rule: 'FAST_WITHDRAWAL', subjectType: 'driver', subjectId: r.driver_id, windowKey: r.id,
    details: { withdrawal_id: r.id, amount_minor: r.amount_minor, lifetime_cash_minor: r.earned } });

  // 5. Flagged-event rate per device > 5% of synced events over 7 days (min 20 events).
  const flagged = await many(c,
    `WITH ok AS (
       SELECT device_id, count(*) AS n FROM (
         SELECT device_id FROM visits WHERE source = 'offline' AND occurred_at > $1::timestamptz - interval '7 days'
         UNION ALL SELECT device_id FROM orders WHERE source = 'offline' AND occurred_at > $1::timestamptz - interval '7 days') x
       GROUP BY device_id),
     bad AS (SELECT device_id, count(*) AS n FROM flagged_events WHERE created_at > $1::timestamptz - interval '7 days' GROUP BY device_id)
     SELECT b.device_id, b.n AS flagged, COALESCE(ok.n, 0) AS accepted FROM bad b LEFT JOIN ok USING (device_id)
     WHERE b.n + COALESCE(ok.n, 0) >= 20 AND b.n::numeric / (b.n + COALESCE(ok.n, 0)) > 0.05`, [now]);
  for (const r of flagged) alerts.push({ rule: 'FLAG_RATE_HIGH', subjectType: 'scanner_device', subjectId: r.device_id, windowKey: dayKey,
    details: { flagged: r.flagged, accepted: r.accepted } });

  // 7. Device offline > 80% of its allowed window.
  const offline = await many(c,
    `SELECT id, last_sync_at FROM scanner_devices
     WHERE status = 'active' AND last_sync_at IS NOT NULL
       AND last_sync_at < $1::timestamptz - make_interval(secs => (($2::jsonb) ->> branch_id::text)::int)`,
    [now, JSON.stringify(offlineSecOf)]);
  for (const r of offline) alerts.push({ rule: 'DEVICE_OFFLINE_LONG', subjectType: 'scanner_device', subjectId: r.id, windowKey: dayKey,
    details: { last_sync_at: r.last_sync_at } });

  return alerts;
}

/** Inserts new alerts (deduplicated per rule/subject/window) and notifies admins of new ones. */
export async function runAnomalyDetection(c: Db, now = new Date()): Promise<number> {
  const found = await detectAnomalies(c, now);
  let created = 0;
  for (const a of found) {
    const r = await c.query(
      `INSERT INTO anomaly_alerts (rule, subject_type, subject_id, window_key, details) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (rule, subject_type, subject_id, window_key) DO NOTHING`,
      [a.rule, a.subjectType, a.subjectId, a.windowKey, JSON.stringify(a.details)]);
    created += r.rowCount ?? 0;
  }
  if (created > 0) {
    const admins = await many(c, `SELECT id FROM users WHERE role IN ('owner','admin') AND status = 'active'`);
    for (const ad of admins) await notifyUser(c, ad.id, 'alerts.new', 'تنبيهات احتيال محتملة', `${created} تنبيه جديد`, {});
  }
  return created;
}
