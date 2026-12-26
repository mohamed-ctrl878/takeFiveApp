import 'dotenv/config';
import { randomBytes } from 'node:crypto';

function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === '') throw new Error(`Missing env ${name}`);
  return v;
}

const nodeEnv = process.env.NODE_ENV ?? 'development';
const isProd = nodeEnv === 'production';

function secret(name: string): Buffer {
  const v = process.env[name];
  if (v) {
    const b = Buffer.from(v, 'base64');
    if (b.length < 32) throw new Error(`${name} must be >= 32 bytes base64`);
    return b;
  }
  if (isProd) throw new Error(`Missing env ${name}`);
  // Deterministic dev fallback so encrypted dev data survives restarts.
  return Buffer.from(`dev-only-${name}-`.padEnd(32, 'x')).subarray(0, 32);
}

/** production | staging | development | test. Staging runs NODE_ENV=production plus the E2E helpers below. */
const deployEnv = process.env.DEPLOY_ENV || (isProd ? 'production' : nodeEnv);
if (!['production', 'staging', 'development', 'test'].includes(deployEnv)) throw new Error('DEPLOY_ENV must be production or staging');

function testPhonePrefix(): string {
  const p = (process.env.TEST_PHONE_PREFIX ?? '').trim();
  if (!p) return '';
  if (!/^\+[1-9]\d{5,10}$/.test(p)) throw new Error('TEST_PHONE_PREFIX must look like +2010999');
  if (deployEnv === 'production') throw new Error('TEST_PHONE_PREFIX is for staging only (DEPLOY_ENV=staging)');
  return p;
}

export const config = {
  nodeEnv,
  isProd,
  deployEnv,
  isStaging: deployEnv === 'staging',
  /**
   * Staging only: phone numbers starting with this prefix are test accounts used by the automated browser tests.
   * Their sign-in code is shown on screen instead of being sent by SMS. Empty = off.
   */
  testPhonePrefix: testPhonePrefix(),
  isTest: nodeEnv === 'test',
  port: Number(process.env.PORT ?? 4000),
  databaseUrl: env('DATABASE_URL', 'postgres://tf_app:tf_app_dev@localhost:5434/takefive'),
  databaseOwnerUrl: env('DATABASE_OWNER_URL', 'postgres://tf_owner:tf_owner_dev@localhost:5434/takefive'),
  appDbPassword: env('APP_DB_PASSWORD', 'tf_app_dev'),
  jwtSecret: new TextEncoder().encode(isProd ? env('JWT_SECRET') : env('JWT_SECRET', 'dev-jwt-secret-' + 'x'.repeat(32))),
  accessTokenTtlSec: 15 * 60,
  refreshTokenTtlSec: 30 * 24 * 3600,
  fieldEncKey: secret('FIELD_ENC_KEY'),
  hashPepper: secret('HASH_PEPPER'),
  otp: otpConfig(),
  /** The code is returned to the app in development (console), or when the owner turned on the temporary `screen` mode. */
  otpDevEcho: process.env.OTP_PROVIDER === 'screen' || !isProd && (process.env.OTP_PROVIDER ?? 'console') === 'console' && process.env.OTP_DEV_ECHO !== '0',
  otpTtlSec: 300,
  otpMaxAttempts: 5,
  otpMaxPerHour: 5,
  storageDir: process.env.STORAGE_DIR ?? './storage',
  /** Empty = signed URLs are relative (/v1/files/...), resolved against the client's origin. */
  publicBaseUrl: process.env.PUBLIC_BASE_URL ?? '',
  corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:5173,http://localhost:5174,http://localhost:5175,https://localhost:5173,https://localhost:5174,https://localhost:5175')
    .split(',').map((s) => s.trim()).filter(Boolean),
  instanceId: randomBytes(4).toString('hex'),
  /** Web Push (VAPID). Generate keys with `pnpm --filter @tf/api gen-vapid`. Empty = push disabled. */
  vapid: {
    publicKey: process.env.VAPID_PUBLIC_KEY ?? '',
    privateKey: process.env.VAPID_PRIVATE_KEY ?? '',
    subject: process.env.VAPID_SUBJECT ?? 'mailto:admin@example.com',
  },
  licenseReader: licenseReaderConfig(),
};

/**
 * Reading the driver's license photo to fill the registration form. On when ANTHROPIC_API_KEY is set (claude);
 * LICENSE_READER=off turns it off, =fake gives a fixed answer (staging and development only, for the browser tests).
 */
function licenseReaderConfig() {
  const apiKey = process.env.ANTHROPIC_API_KEY ?? '';
  const provider = (process.env.LICENSE_READER || (apiKey ? 'claude' : 'off')) as 'claude' | 'fake' | 'off';
  if (!['claude', 'fake', 'off'].includes(provider)) throw new Error('LICENSE_READER must be claude, fake or off');
  if (provider === 'claude' && !apiKey) throw new Error('LICENSE_READER=claude needs ANTHROPIC_API_KEY');
  if (provider === 'fake' && deployEnv === 'production') throw new Error('LICENSE_READER=fake is for staging only');
  return { provider, apiKey, model: process.env.LICENSE_READER_MODEL || 'claude-opus-5-5' };
}

function otpConfig() {
  // none = not configured yet: the API runs (admin, cashier) but sending a driver code fails with DELIVERY_FAILED.
  // screen = TEMPORARY trial mode (tf otp-screen on): the code is shown on screen, so a phone number is not proof of identity.
  const provider = (process.env.OTP_PROVIDER ?? (isProd ? '' : 'console')) as 'console' | 'twilio' | 'http' | 'none' | 'screen';
  if (!['console', 'twilio', 'http', 'none', 'screen'].includes(provider)) throw new Error('OTP_PROVIDER must be twilio, http, none or screen in production (console is for development)');
  if (isProd && provider === 'console') throw new Error('OTP_PROVIDER=console is not allowed in production: drivers would never receive their codes');
  const req = (n: string) => (provider === 'console' || provider === 'none' || provider === 'screen' ? process.env[n] ?? '' : env(n));
  return {
    provider,
    twilio: provider === 'twilio' ? {
      accountSid: req('TWILIO_ACCOUNT_SID'), authToken: req('TWILIO_AUTH_TOKEN'), from: req('TWILIO_FROM'),
      channel: (process.env.OTP_CHANNEL ?? 'sms') as 'sms' | 'whatsapp',
    } : { accountSid: '', authToken: '', from: '', channel: 'sms' as const },
    http: provider === 'http' ? {
      url: req('OTP_HTTP_URL'),
      method: (process.env.OTP_HTTP_METHOD ?? 'POST').toUpperCase(),
      headers: JSON.parse(process.env.OTP_HTTP_HEADERS ?? '{}') as Record<string, string>,
      body: process.env.OTP_HTTP_BODY ?? '',
      contentType: (process.env.OTP_HTTP_CONTENT_TYPE ?? 'json') as 'json' | 'form',
    } : { url: '', method: 'POST', headers: {}, body: '', contentType: 'json' as const },
  };
}
