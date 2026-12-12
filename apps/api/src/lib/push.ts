import webpush from 'web-push';
import { config } from '../config.js';
import { pool, many } from '../db.js';
import { logger } from './logger.js';
import type { PushSender } from '../worker/jobs.js';

export const pushEnabled = () => !!(config.vapid.publicKey && config.vapid.privateKey);

/**
 * Web Push (RFC 8030 + VAPID): the browser's own push service delivers to the installed PWA, even when it is closed.
 * Expired subscriptions (404/410) are removed; other failures throw so the outbox retries with backoff.
 */
export function webPushSender(): PushSender {
  webpush.setVapidDetails(config.vapid.subject, config.vapid.publicKey, config.vapid.privateKey);
  return {
    async send(userId, title, body, data) {
      const subs = await many(pool, `SELECT id, endpoint, keys FROM push_subscriptions WHERE user_id = $1`, [userId]);
      const payload = JSON.stringify({ title, body, data, url: '/notifications' });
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
