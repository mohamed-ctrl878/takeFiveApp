import { config } from '../config.js';
import { createOtpSender } from '../lib/otp-senders.js';
import { normalizePhone } from '../services/otp.js';

/**
 * Sends one test verification SMS through the configured provider, to check the gateway settings.
 *   node dist/cli/sms-test.js 01012345678        (server: tf sms-test 01012345678)
 */
const raw = process.argv[2];
if (!raw) { console.error('Usage: sms-test <phone>'); process.exit(1); }
const phone = normalizePhone(raw);
const code = String(100000 + Math.floor(Math.random() * 900000));
console.log(`provider: ${config.otp.provider} → sending test code ${code} to ${phone}`);
createOtpSender().send(phone, code, 'login')
  .then(() => { console.log('OK: the gateway accepted the message. Check the phone.'); process.exit(0); })
  .catch((e) => { console.error('FAILED:', e?.message ?? e, e?.details ?? ''); process.exit(1); });
