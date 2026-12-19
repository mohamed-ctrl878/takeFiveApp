import { createServer } from 'node:http';
import { buildApp } from './app.js';
import { config } from './config.js';
import { logger } from './lib/logger.js';
import { attachRealtime } from './realtime.js';
import { createOtpSender } from './lib/otp-senders.js';
import { setOtpSender } from './services/otp.js';
import { prepareSetup } from './lib/setup.js';
import { storageWritable } from './lib/storage.js';

setOtpSender(createOtpSender());
logger.info({ otp: config.otp.provider, push: !!config.vapid.publicKey }, 'delivery providers');
if (config.otp.provider === 'none') logger.warn('OTP_PROVIDER=none: drivers cannot receive verification codes until an SMS gateway is configured (tf sms)');
if (config.otp.provider === 'screen') logger.warn('OTP_PROVIDER=screen: codes are shown on screen, anyone can log in with any driver phone. Trial use only (tf otp-screen off)');

const server = createServer(buildApp());
attachRealtime(server);
server.listen(config.port, () => {
  logger.info({ port: config.port }, 'api listening');
  void prepareSetup().catch((e) => logger.error({ err: e }, 'setup check failed'));
  void storageWritable().then((ok) => { if (!ok) logger.error({ dir: config.storageDir }, 'photo storage is not writable: uploads will fail (owner of the storage volume)'); });
});

const shutdown = () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(1), 10_000).unref(); };
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
