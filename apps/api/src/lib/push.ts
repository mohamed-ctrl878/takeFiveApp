import webpush from 'web-push';
import { config } from '../config.js';
import { pool, many } from '../db.js';
import { logger } from './logger.js';
import type { PushSender } from '../worker/jobs.js';

export const pushEnabled = () => !!(config.vapid.publicKey && config.vapid.privateKey);

/** The page a tap opens. Admins and cashiers use the same paths for what they share (e.g. /withdrawals). */
const PAGE: Record<string, string> = {
  'withdrawal.pending': '/withdrawals', 'driver.pending': '/drivers?status=pending', 'device.pending': '/device-approvals',
  'grant_request.pending': '/grant-requests', 'grant_request.approved': '/activity', 'grant_request.rejected': '/activity',
  'food_extra.pending': '/food-requests', 'manual_id.pending': '/identify-requests', 'staff_report.pending': '/staff-reports?status=pending&period=all',
  'staff_report.approved': '/reports', 'staff_report.rejected': '/reports', 'staff_report.received': '/reports',
  'staff_report.mismatch': '/staff-reports?kind=mismatch&status=pending&period=all',
  'stock.variance': '/staff-reports?tab=stock',
  'alerts.new': '/alerts', 'flagged.new': '/flagged', test: '/',
};
/** Kinds that need someone to act: they stay on screen until seen, and vibrate longer. */
const URGENT = new Set(['withdrawal.pending', 'driver.pending', 'device.pending', 'grant_request.pending', 'food_extra.pending', 'manual_id.pending', 'staff_report.pending', 'staff_report.mismatch', 'alerts.new', 'flagged.new']);
export const pushPayload = (title: string, body: string, data: unknown, kind?: string) => JSON.stringify({
  title, body, data, kind, url: (kind && PAGE[kind]) ?? '/notifications', urgent: !!kind && URGENT.has(kind),
});

/**
 * Web Push (RFC 8030 + VAPID): the browser's own push service delivers to the installed PWA, even when it is closed.
 * Expired subscriptions (404/410) are removed; other failures throw so the outbox retries with backoff.
 */
export function webPushSender(): PushSender {
  webpush.setVapidDetails(config.vapid.subject, config.vapid.publicKey, config.vapid.privateKey);
  return {
    async send(userId, title, body, data, kind) {
      const subs = await many(pool, `SELECT id, endpoint, keys FROM push_subscriptions WHERE user_id = $1`, [userId]);
      const payload = pushPayload(title, body, data, kind);
      let failed: unknown;
      for (const s of subs) {
        try {
          await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, payload, { TTL: 24 * 3600, urgency: 'high' });
        } catch (e: any) {
          if (e?.statusCode === 404 || e?.statusCode === 410) {
            await pool.query(`DELETE FROM push_subscriptions WHERE id = $1`, [s.id]);
          } else {
            logger.warn({ userId, status: e?.statusCode, err: e?.body ?? e?.message }, 'push delivery failed');
            failed = e;
          }
        }
      }
      if (failed) throw failed instanceof Error ? failed : new Error('push delivery failed');
    },
  };
}
