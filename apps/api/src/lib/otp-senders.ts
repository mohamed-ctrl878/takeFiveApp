import { DomainError } from '@tf/domain';
import { config } from '../config.js';
import { logger } from './logger.js';
import type { OtpPurpose, OtpSender } from '../services/otp.js';

/**
 * Real OTP delivery, chosen by OTP_PROVIDER:
 *   console : development only, prints the code to the API console (refused in production)
 *   twilio  : Twilio SMS or WhatsApp (OTP_CHANNEL=sms|whatsapp)
 *   screen  : temporary trial mode before an SMS gateway exists, the app shows the code on screen
 *   http    : any SMS gateway with an HTTP API (most Egyptian providers), configured by a URL and body template
 */
export function otpMessage(code: string, purpose: OtpPurpose): string {
  // Arabic SMS is billed per 70 characters: keep every message within one part.
  const what = purpose === 'withdrawal' ? 'رمز تأكيد السحب' : purpose === 'device' ? 'رمز تسجيل هاتف جديد' : 'رمز الدخول';
  return `${what} في Take 5: ${code}\nلا تشاركه مع أحد. صالح 5 دقائق.`;
}

const TIMEOUT_MS = 10_000;

async function call(url: string, init: RequestInit): Promise<void> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) }).catch((e: Error) => {
    throw new DomainError('DELIVERY_FAILED', `OTP provider unreachable: ${e.message}`);
  });
  if (!res.ok) {
    const body = (await res.text().catch(() => '')).slice(0, 300);
    logger.error({ status: res.status, body }, 'otp provider rejected the message');
    throw new DomainError('DELIVERY_FAILED', `OTP provider returned ${res.status}`);
  }
}

export const consoleSender: OtpSender = {
  async send(phone, code, purpose) {
    if (!config.isTest) process.stdout.write(`[dev-otp] ${purpose} ${phone}: ${code}\n`);
  },
};

export function twilioSender(o = config.otp.twilio): OtpSender {
  const auth = 'Basic ' + Buffer.from(`${o.accountSid}:${o.authToken}`).toString('base64');
  const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(o.accountSid)}/Messages.json`;
  return {
    async send(phone, code, purpose) {
      const whatsapp = o.channel === 'whatsapp';
      const form = new URLSearchParams({ To: whatsapp ? `whatsapp:${phone}` : phone, Body: otpMessage(code, purpose) });
      if (o.from.startsWith('MG')) form.set('MessagingServiceSid', o.from);
      else form.set('From', whatsapp && !o.from.startsWith('whatsapp:') ? `whatsapp:${o.from}` : o.from);
      await call(url, { method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/x-www-form-urlencoded' }, body: form });
    },
  };
}

/** Placeholders in OTP_HTTP_URL / OTP_HTTP_BODY: {phone} (+20...), {phone_local} (01...), {phone_intl} (20...), {code}, {message}. */
export function httpSender(o = config.otp.http): OtpSender {
  return {
    async send(phone, code, purpose) {
      const message = otpMessage(code, purpose);
      const vars: Record<string, string> = {
        phone, phone_intl: phone.replace(/^\+/, ''), phone_local: phone.replace(/^\+20/, '0'), code, message,
      };
      const fill = (t: string, enc: (s: string) => string) => t.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? enc(vars[k]!) : m));
      const url = fill(o.url, encodeURIComponent);
      let body: string | undefined;
      const headers: Record<string, string> = { ...o.headers };
      if (o.method !== 'GET' && o.body) {
        if (o.contentType === 'form') {
          body = fill(o.body, encodeURIComponent);
          headers['Content-Type'] ??= 'application/x-www-form-urlencoded';
        } else {
          body = fill(o.body, (s) => JSON.stringify(s).slice(1, -1));
          headers['Content-Type'] ??= 'application/json';
        }
      }
      await call(url, { method: o.method, headers, body });
    },
  };
}

export function createOtpSender(): OtpSender {
  switch (config.otp.provider) {
    case 'twilio': return twilioSender();
    case 'http': return httpSender();
    case 'none': return {
      async send() { throw new DomainError('DELIVERY_FAILED', 'No SMS provider configured yet (OTP_PROVIDER=none)'); },
    };
    case 'screen': return { async send() { /* trial mode: the app shows the code, nothing is sent or logged */ } };
    default: return consoleSender;
  }
}
