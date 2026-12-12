import { createServer } from 'node:http';
import { buildApp } from './app.js';
import { config } from './config.js';
import { logger } from './lib/logger.js';
import { attachRealtime } from './realtime.js';
import { createOtpSender } from './lib/otp-senders.js';
import { setOtpSender } from './services/otp.js';
import { prepareSetup } from './lib/setup.js';

setOtpSender(createOtpSender());
logger.info({ otp: config.otp.provider, push: !!config.vapid.publicKey }, 'delivery providers');
if (config.otp.provider === 'none') logger.warn('OTP_PROVIDER=none: drivers cannot receive verification codes until an SMS gateway is configured (tf sms)');

const server = createServer(buildApp());
attachRealtime(server);
server.listen(config.port, () => {
  logger.info({ port: config.port }, 'api listening');
  void prepareSetup().catch((e) => logger.error({ err: e }, 'setup check failed'));
});

const shutdown = () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(1), 10_000).unref(); };
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
