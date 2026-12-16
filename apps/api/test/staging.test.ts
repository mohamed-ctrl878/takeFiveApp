import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { totpCode } from '../src/lib/totp.js';
import { setOtpSender, type OtpSender } from '../src/services/otp.js';
import { api, owner, resetDb } from './helpers.js';

/** The staging helpers used by the automated browser tests (tf staging on, tf ci e2e-seed / e2e-cleanup). */
const seed = (args: string[], env: Record<string, string> = {}) => {
  const r = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/e2e-seed.ts', ...args], {
    cwd: new URL('..', import.meta.url), encoding: 'utf8', env: { ...process.env, DEPLOY_ENV: 'staging', ...env }, timeout: 60_000,
  });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
};
const login = (s: { email: string; password: string; totp_secret: string }) =>
  api().post('/v1/auth/staff/login').send({ login: s.email, password: s.password, totp: totpCode(s.totp_secret, Date.now()) });

describe('staging: test phone numbers', () => {
  const sent: string[] = [];
  const spy: OtpSender = { async send(phone) { sent.push(phone); } };
  beforeEach(async () => { await resetDb(); sent.length = 0; setOtpSender(spy); });

  it('a number under TEST_PHONE_PREFIX gets its code on screen and no SMS; a real number gets an SMS', async () => {
    const t = await api().post('/v1/auth/otp/request').send({ phone: '01099912345' });
    expect(t.status).toBe(202);
    expect(t.body.dev_code).toMatch(/^\d{6}$/);
    expect(sent).toEqual([]);
    const v = await api().post('/v1/auth/otp/verify').send({ phone: '01099912345', code: t.body.dev_code });
    expect(v.status).toBe(200);
    await api().post('/v1/auth/otp/request').send({ phone: '01012345678' }).expect(202);
    expect(sent).toEqual(['+201012345678']);
  });
});

describe('staging: e2e-seed', () => {
  beforeEach(() => resetDb());
  afterEach(() => setOtpSender({ async send() {} }));

  it('refuses on production, and production refuses TEST_PHONE_PREFIX', () => {
    const r = seed([], { DEPLOY_ENV: 'production', TEST_PHONE_PREFIX: '' });
    expect(r.code).toBe(1);
    expect(r.err).toContain('staging only');
    const p = seed([], { DEPLOY_ENV: 'production' });
    expect(p.code).not.toBe(0);
    expect(p.err).toContain('TEST_PHONE_PREFIX is for staging only');
  });

  it('never creates the owner on a server that has none, unless told to (CI only)', () => {
    const r = seed([]);
    expect(r.code).toBe(1);
    expect(r.err).toContain('No owner account yet');
  });

  it('makes a working test admin, and cleanup closes it', async () => {
    const first = seed(['--owner-if-empty']);
    expect(first.code, first.err).toBe(0);
    const s1 = JSON.parse(first.out);
    expect(s1).toMatchObject({ role: 'owner', test_phone_prefix: '+2010999' });
    expect(s1.email).toMatch(/^e2e-[0-9a-f]{8}@e2e\.test$/);
    const a = await login(s1);
    expect(a.status).toBe(200);
    expect(a.body.access_token).toBeTruthy();

    // With an owner present, a run makes an admin (it cannot change settings or create admins).
    const second = JSON.parse(seed([]).out);
    expect(second.role).toBe('admin');

    // A test driver and a real driver; cleanup closes only test accounts.
    const t = await api().post('/v1/auth/otp/request').send({ phone: '01099900001' });
    await api().post('/v1/auth/otp/verify').send({ phone: '01099900001', code: t.body.dev_code }).expect(200);
    const real = await api().post('/v1/auth/otp/request').send({ phone: '01012340000' });
    await api().post('/v1/auth/otp/verify').send({ phone: '01012340000', code: real.body.dev_code }).expect(200);

    const c = seed(['--cleanup']);
    expect(c.code, c.err).toBe(0);
    expect(JSON.parse(c.out)).toMatchObject({ ok: true, accounts_closed: 3 });
    const rows = (await owner.query(`SELECT phone, email, status FROM users ORDER BY created_at`)).rows;
    expect(rows.filter((r) => r.status === 'closed').map((r) => r.email ?? r.phone).sort()).toEqual([s1.email, second.email, '+201099900001'].sort());
    expect(rows.find((r) => r.phone === '+201012340000')?.status).toBe('pending');
    expect((await login(s1)).status).toBeGreaterThanOrEqual(400);
  });
});
