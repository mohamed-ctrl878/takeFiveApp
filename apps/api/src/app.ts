import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import { pool } from './db.js';
import { errorHandler, refuseNullCharacters } from './http/errors.js';
import { logger } from './lib/logger.js';
import { adminRouter } from './routes/admin.js';
import { authRouter } from './routes/auth.js';
import { driverRouter } from './routes/driver.js';
import { meRouter } from './routes/me.js';
import { filesRouter } from './routes/files.js';
import { scannerRouter } from './routes/scanner.js';
import { setupRouter } from './routes/setup.js';
import { syncRouter } from './routes/sync.js';

export function buildApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'same-site' } }));
  app.use(cors({ origin: config.corsOrigins, allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key'], maxAge: 600 }));
  app.use(pinoHttp({
    logger,
    genReqId: (req) => (req.headers['x-request-id'] as string) || randomUUID(),
    autoLogging: { ignore: (req) => req.url === '/healthz' }, // container health checks every 10 s
  }));

  app.get('/healthz', (_req, res) => { res.json({ ok: true }); });
  app.get('/readyz', async (_req, res) => {
    try { await pool.query('SELECT 1'); res.json({ ok: true }); } catch { res.status(503).json({ ok: false }); }
  });

  app.use('/v1/files', filesRouter); // raw body, before the JSON parser
  app.use(express.json({ limit: '1mb' }));
  app.use(refuseNullCharacters);
  app.use('/v1/setup', setupRouter);
  app.use('/v1/auth', authRouter);
  app.use('/v1/me', meRouter);
  app.use('/v1/driver', driverRouter);
  app.use('/v1/scanner', scannerRouter);
  app.use('/v1/sync', syncRouter);
  app.use('/v1/admin', adminRouter);
  app.use((_req, res) => { res.status(404).type('application/problem+json').json({ code: 'NOT_FOUND', status: 404, title: 'NOT_FOUND' }); });
  app.use(errorHandler);
  return app;
}
