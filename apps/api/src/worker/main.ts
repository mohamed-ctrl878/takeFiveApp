import { tx } from '../db.js';
import { config } from '../config.js';
import { pushEnabled, webPushSender } from '../lib/push.js';
import { logger } from '../lib/logger.js';
import { runAnomalyDetection } from './anomaly.js';
import { expireFood } from '../services/food.js';
import { runDueBonuses } from '../services/bonuses.js';
import { cleanup, expireOrders, processOutbox, rebuildDailySummary, runReconciliation, setPushSender } from './jobs.js';

if (pushEnabled()) setPushSender(webPushSender());
else if (config.isProd) logger.warn('VAPID keys not set: phone notifications are disabled (in-app notifications still work)');

/**
 * Worker process: same codebase as the API, different entry point (doc 02 §1).
 * Simple interval scheduler; each job runs in its own transaction and never overlaps itself.
 */
interface Job { name: string; everyMs: number; run: () => Promise<unknown>; running?: boolean; last?: number }

const jobs: Job[] = [
  { name: 'outbox', everyMs: 2_000, run: () => tx((c) => processOutbox(c)) },
  { name: 'expire-orders', everyMs: 10_000, run: () => tx((c) => expireOrders(c)) },
  { name: 'expire-food', everyMs: 60_000, run: () => tx((c) => expireFood(c)) },
  { name: 'bonuses', everyMs: 60_000, run: () => tx((c) => runDueBonuses(c)) },
  { name: 'anomalies', everyMs: 5 * 60_000, run: () => tx((c) => runAnomalyDetection(c)) },
  { name: 'daily-summary', everyMs: 15 * 60_000, run: () => tx((c) => rebuildDailySummary(c)) },
  { name: 'reconciliation', everyMs: 24 * 3600_000, run: () => tx((c) => runReconciliation(c)) },
  { name: 'cleanup', everyMs: 3600_000, run: () => tx((c) => cleanup(c)) },
];

async function tick() {
  const now = Date.now();
  for (const j of jobs) {
    if (j.running || (j.last && now - j.last < j.everyMs)) continue;
    j.running = true;
    j.last = now;
    j.run()
      .then((r) => { if (r) logger.debug({ job: j.name, result: r }, 'job done'); })
      .catch((e) => logger.error({ job: j.name, err: e }, 'job failed'))
      .finally(() => { j.running = false; });
  }
}

logger.info('worker started');
const timer = setInterval(tick, 1_000);
void tick();
const stop = () => { clearInterval(timer); setTimeout(() => process.exit(0), 500); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
