import pino from 'pino';
import { config } from '../config.js';

/** Logs redact tokens, OTPs, phones and PII by default (doc 05 §8). */
export const logger = pino({
  level: config.isTest ? 'silent' : process.env.LOG_LEVEL ?? 'info',
  redact: {
    paths: [
      'req.headers.authorization', 'req.headers.cookie', '*.password', '*.code', '*.otp', '*.phone',
      '*.token', '*.refresh_token', '*.access_token', '*.license_no', '*.national_id', '*.destination',
      '*.device_secret',
    ],
    censor: '[REDACTED]',
  },
});
