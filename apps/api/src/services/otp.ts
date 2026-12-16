import { randomInt } from 'node:crypto';
import { DomainError } from '@tf/domain';
import { config } from '../config.js';
import { CommitThenThrow, one, type Db } from '../db.js';
import { safeEqual, sha256 } from '../lib/crypto.js';

export type OtpPurpose = 'login' | 'withdrawal' | 'device';

/** Pluggable OTP delivery (SMS / WhatsApp). The code never goes through the DB outbox in clear text. */
export interface OtpSender { send(phone: string, code: string, purpose: OtpPurpose): Promise<void> }

const devConsole: OtpSender = {
  async send(phone, code, purpose) {
    if (!config.isTest) process.stdout.write(`[dev-otp] ${purpose} ${phone}: ${code}\n`);
  },
};

let sender: OtpSender = devConsole;
export function setOtpSender(s: OtpSender) { sender = s; }

/** Normalises Egyptian local numbers (01xxxxxxxxx) to E.164 and validates. */
export function normalizePhone(raw: string): string {
  let p = raw.replace(/[\s\-()]/g, '');
  if (/^01\d{9}$/.test(p)) p = '+2' + p;
  if (/^00\d+$/.test(p)) p = '+' + p.slice(2);
  if (!/^\+[1-9]\d{7,14}$/.test(p)) throw new DomainError('VALIDATION_FAILED', 'Invalid phone number', { field: 'phone' });
  return p;
}

const codeHash = (phone: string, purpose: string, code: string) => sha256(`${phone}:${purpose}:${code}:${config.hashPepper.toString('base64')}`);

export async function requestOtp(c: Db, phone: string, purpose: OtpPurpose): Promise<{ dev_code?: string }> {
  const recent = await one(c,
    `SELECT count(*)::int AS n FROM otp_codes WHERE phone = $1 AND created_at > now() - interval '1 hour'`, [phone]);
  if (recent.n >= config.otpMaxPerHour) throw new DomainError('RATE_LIMITED', 'Too many codes requested');
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  await c.query(
    `INSERT INTO otp_codes (phone, purpose, code_hash, expires_at) VALUES ($1,$2,$3, now() + make_interval(secs => $4))`,
    [phone, purpose, codeHash(phone, purpose, code), config.otpTtlSec]);
  // Staging test numbers (TEST_PHONE_PREFIX): no SMS, the code is returned to the screen for the browser tests.
  if (isTestPhone(phone)) return { dev_code: code };
  await sender.send(phone, code, purpose);
  return config.otpDevEcho ? { dev_code: code } : {};
}

export function isTestPhone(phone: string): boolean {
  return !!config.testPhonePrefix && phone.startsWith(config.testPhonePrefix);
}

export async function verifyOtp(c: Db, phone: string, purpose: OtpPurpose, code: string): Promise<void> {
  const row = await one(c,
    `SELECT id, code_hash, attempts FROM otp_codes
     WHERE phone = $1 AND purpose = $2 AND consumed_at IS NULL AND expires_at > now()
     ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [phone, purpose]);
  if (!row || row.attempts >= config.otpMaxAttempts) throw new DomainError('OTP_INVALID', 'Invalid or expired code');
  if (!safeEqual(row.code_hash, codeHash(phone, purpose, String(code)))) {
    await c.query(`UPDATE otp_codes SET attempts = attempts + 1 WHERE id = $1`, [row.id]);
    throw new CommitThenThrow(new DomainError('OTP_INVALID', 'Invalid or expired code'));
  }
  await c.query(`UPDATE otp_codes SET consumed_at = now() WHERE id = $1`, [row.id]);
}
