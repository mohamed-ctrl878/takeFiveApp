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

export const config = {
  nodeEnv,
  isProd,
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
  otpDevEcho: !isProd && process.env.OTP_DEV_ECHO !== '0',
  otpTtlSec: 300,
  otpMaxAttempts: 5,
  otpMaxPerHour: 5,
  storageDir: process.env.STORAGE_DIR ?? './storage',
  /** Empty = signed URLs are relative (/v1/files/...), resolved against the client's origin. */
  publicBaseUrl: process.env.PUBLIC_BASE_URL ?? '',
  corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:5173,http://localhost:5174,http://localhost:5175')
    .split(',').map((s) => s.trim()).filter(Boolean),
  instanceId: randomBytes(4).toString('hex'),
};
