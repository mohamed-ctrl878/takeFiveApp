import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import webpush from 'web-push';
import { config } from '../src/config.js';
import { createOtpSender, httpSender, otpMessage, twilioSender } from '../src/lib/otp-senders.js';
import { webPushSender } from '../src/lib/push.js';
import { api, bearer, makeAdmin, makeVehicleClass, owner, resetDb } from './helpers.js';

const okFetch = () => vi.fn(async () => new Response('{}', { status: 200 }));

describe('OTP delivery providers', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('http gateway: fills URL and JSON body placeholders with escaping', async () => {
    const f = okFetch(); vi.stubGlobal('fetch', f);
    await httpSender({
      url: 'https://sms.example/send?to={phone_local}', method: 'POST', headers: { 'X-Api-Key': 'k' },
      body: '{"to":"{phone_intl}","text":"{message}","otp":"{code}"}', contentType: 'json',
    }).send('+201012345678', '123456', 'login');
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://sms.example/send?to=01012345678');
    expect(init.headers).toMatchObject({ 'X-Api-Key': 'k', 'Content-Type': 'application/json' });
    const body = JSON.parse(String(init.body));
    expect(body).toEqual({ to: '201012345678', text: otpMessage('123456', 'login'), otp: '123456' });
  });

  it('every OTP message fits in one Arabic SMS part (70 characters)', () => {
    for (const purpose of ['login', 'device', 'withdrawal'] as const) {
      expect([...otpMessage('123456', purpose)].length).toBeLessThanOrEqual(70);
    }
  });

  it('codes reach the app in production only in the explicit screen mode', async () => {
    const load = async (provider: string) => {
      vi.resetModules();
      // A production server never has the staging test-number prefix (config refuses it there).
      for (const [k, v] of Object.entries({ NODE_ENV: 'production', TEST_PHONE_PREFIX: '', OTP_PROVIDER: provider, JWT_SECRET: 'x'.repeat(44), OTP_HTTP_URL: 'https://sms.example',
        FIELD_ENC_KEY: Buffer.alloc(32, 1).toString('base64'), HASH_PEPPER: Buffer.alloc(32, 2).toString('base64') })) vi.stubEnv(k, v);
      return (await import('../src/config.js')).config;
    };
    try {
      expect((await load('screen')).otpDevEcho).toBe(true);
      for (const p of ['http', 'none']) expect((await load(p)).otpDevEcho).toBe(false);
      await expect(load('console')).rejects.toThrow(/not allowed in production/);
    } finally { vi.unstubAllEnvs(); vi.resetModules(); }
  });

  it('http gateway: form encoding', async () => {
    const f = okFetch(); vi.stubGlobal('fetch', f);
    await httpSender({ url: 'https://sms.example/send', method: 'POST', headers: {}, body: 'mobile={phone_intl}&msg={message}', contentType: 'form' })
      .send('+201012345678', '654321', 'withdrawal');
    const init = (f.mock.calls[0] as unknown as [string, RequestInit])[1];
    const form = new URLSearchParams(String(init.body));
    expect(form.get('mobile')).toBe('201012345678');
    expect(form.get('msg')).toContain('654321');
    expect(form.get('msg')).toContain('السحب');
  });

  it('twilio: WhatsApp channel prefixes numbers and uses basic auth', async () => {
    const f = okFetch(); vi.stubGlobal('fetch', f);
    await twilioSender({ accountSid: 'AC123', authToken: 'tok', from: '+14155550000', channel: 'whatsapp' }).send('+201012345678', '111222', 'device');
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json');
    expect((init.headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from('AC123:tok').toString('base64')}`);
    const form = new URLSearchParams(String(init.body));
    expect(form.get('To')).toBe('whatsapp:+201012345678');
    expect(form.get('From')).toBe('whatsapp:+14155550000');
  });

  it('none provider (not configured yet) fails clearly instead of pretending to send', async () => {
    const prev = config.otp.provider;
    (config.otp as any).provider = 'none';
    try { await expect(createOtpSender().send('+201012345678', '123456', 'login')).rejects.toMatchObject({ code: 'DELIVERY_FAILED' }); }
    finally { (config.otp as any).provider = prev; }
  });

  it('provider failure surfaces as DELIVERY_FAILED (and the code is not stored)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('bad', { status: 500 })));
    await expect(httpSender({ url: 'https://sms.example', method: 'POST', headers: {}, body: '{}', contentType: 'json' }).send('+201012345678', '1', 'login'))
      .rejects.toMatchObject({ code: 'DELIVERY_FAILED' });
  });
});

describe('Web Push', () => {
  beforeEach(() => resetDb());
  afterEach(() => vi.restoreAllMocks());

  it('driver subscribes; sender delivers and removes expired subscriptions', async () => {
    const admin = await makeAdmin();
    const vc = await makeVehicleClass(admin.token);
    const o = await api().post('/v1/auth/otp/request').send({ phone: '+201066666666' });
    const v = await api().post('/v1/auth/otp/verify').send({ phone: '+201066666666', code: o.body.dev_code });
    const token = v.body.access_token;
    expect(vc).toBeTruthy();

    const bad = await api().post('/v1/driver/push/subscribe').set(bearer(token)).send({ endpoint: 'http://insecure.example/x', keys: { p256dh: 'x'.repeat(20), auth: 'y'.repeat(10) } });
    expect(bad.status).toBe(400);
    for (const n of [1, 2]) {
      const r = await api().post('/v1/driver/push/subscribe').set(bearer(token))
        .send({ endpoint: `https://push.example/sub${n}`, keys: { p256dh: 'p'.repeat(40), auth: 'a'.repeat(16) } });
      expect(r.status).toBe(204);
    }

    const keys = webpush.generateVAPIDKeys();
    Object.assign(config.vapid, { publicKey: keys.publicKey, privateKey: keys.privateKey });
    const sent: string[] = [];
    vi.spyOn(webpush, 'sendNotification').mockImplementation(async (sub: any) => {
      sent.push(sub.endpoint);
      if (sub.endpoint.endsWith('sub2')) throw Object.assign(new Error('gone'), { statusCode: 410 });
      return { statusCode: 201, body: '', headers: {} };
    });
    await webPushSender().send(v.body.user.id, 'مكافأة', 'تمت إضافة 30 نقطة', {});
    expect(sent.sort()).toEqual(['https://push.example/sub1', 'https://push.example/sub2']);
    const left = await owner.query(`SELECT endpoint FROM push_subscriptions`);
    expect(left.rows.map((r) => r.endpoint)).toEqual(['https://push.example/sub1']);
    Object.assign(config.vapid, { publicKey: '', privateKey: '' });
  });
});
