import { beforeEach, describe, expect, it } from 'vitest';
import { totpCode } from '../src/lib/totp.js';
import { hashPassword } from '../src/lib/crypto.js';
import { api, bearer, makeAdmin, makeScanner, makeVehicleClass, owner, resetDb } from './helpers.js';

describe('auth', () => {
  beforeEach(() => resetDb());

  it('OTP sign-up creates a pending driver who must register', async () => {
    const phone = '01012345678';
    const o = await api().post('/v1/auth/otp/request').send({ phone });
    expect(o.status).toBe(202);
    expect(o.body.phone).toBe('+201012345678');
    const bad = await api().post('/v1/auth/otp/verify').send({ phone, code: o.body.dev_code === '000000' ? '111111' : '000000' });
    expect(bad.status).toBe(401);
    expect(bad.body.code).toBe('OTP_INVALID');
    const v = await api().post('/v1/auth/otp/verify').send({ phone, code: o.body.dev_code });
    expect(v.status).toBe(200);
    expect(v.body.registration_required).toBe(true);
    expect(v.body.user.status).toBe('pending');
    // a pending driver cannot see a wallet yet
    const w = await api().get('/v1/driver/wallet').set(bearer(v.body.access_token));
    expect(w.status).toBe(403);
    // code is single-use
    const again = await api().post('/v1/auth/otp/verify').send({ phone, code: o.body.dev_code });
    expect(again.status).toBe(401);
  });

  it('locks the OTP after too many wrong attempts', async () => {
    const phone = '+201099999999';
    const o = await api().post('/v1/auth/otp/request').send({ phone });
    const wrong = o.body.dev_code === '123456' ? '654321' : '123456';
    for (let i = 0; i < 5; i++) await api().post('/v1/auth/otp/verify').send({ phone, code: wrong });
    const v = await api().post('/v1/auth/otp/verify').send({ phone, code: o.body.dev_code });
    expect(v.status).toBe(401);
  });

  it('rate limits OTP requests per phone', async () => {
    const phone = '+201088888888';
    for (let i = 0; i < 5; i++) expect((await api().post('/v1/auth/otp/request').send({ phone })).status).toBe(202);
    const r = await api().post('/v1/auth/otp/request').send({ phone });
    expect(r.status).toBe(429);
  });

  it('admin without TOTP gets an mfa_setup token only, then enrols', async () => {
    await owner.query(`INSERT INTO users (role, name, email, password_hash) VALUES ('owner','o','o@x.test',$1)`, [await hashPassword('password123')]);
    const l = await api().post('/v1/auth/staff/login').send({ login: 'o@x.test', password: 'password123' });
    expect(l.status).toBe(200);
    expect(l.body.scope).toBe('mfa_setup');
    const blocked = await api().get('/v1/admin/drivers').set(bearer(l.body.access_token));
    expect(blocked.status).toBe(403);
    const s = await api().post('/v1/auth/mfa/setup').set(bearer(l.body.access_token));
    expect(s.body.otpauth_url).toContain('otpauth://totp/');
    const c = await api().post('/v1/auth/mfa/confirm').set(bearer(l.body.access_token)).send({ code: totpCode(s.body.secret, Date.now()) });
    expect(c.status).toBe(200);
    const ok = await api().get('/v1/admin/drivers').set(bearer(c.body.access_token));
    expect(ok.status).toBe(200);
    // next login requires the TOTP code
    const noCode = await api().post('/v1/auth/staff/login').send({ login: 'o@x.test', password: 'password123' });
    expect(noCode.status).toBe(401);
    expect(noCode.body.reason).toBe('totp_required');
    const badCode = await api().post('/v1/auth/staff/login').send({ login: 'o@x.test', password: 'password123', totp: '000000' });
    expect(badCode.body.reason).toBe('totp_invalid');
    const badPass = await api().post('/v1/auth/staff/login').send({ login: 'o@x.test', password: 'wrong-password' });
    expect(badPass.body.reason).toBe('credentials');
    // a missing code (after a correct password) is not counted as a failed attempt
    const f = await owner.query(`SELECT failed_logins FROM users WHERE email = 'o@x.test'`);
    expect(f.rows[0].failed_logins).toBe(2);
  });

  it('scanner login is bound to a registered device', async () => {
    const admin = await makeAdmin();
    const s = await makeScanner(admin.token);
    const noDevice = await api().post('/v1/auth/staff/login').send({ login: s.phone, password: 'scannerpass1' });
    expect(noDevice.status).toBe(400);
    const wrongSecret = await api().post('/v1/auth/staff/login').send({ login: s.phone, password: 'scannerpass1', device_id: s.deviceId, device_secret: 'nope' });
    expect(wrongSecret.status).toBe(401);
    // revoking the device blocks the session immediately
    await api().post(`/v1/admin/scanner-devices/${s.deviceId}/revoke`).set(bearer(admin.token));
    const cat = await api().get('/v1/scanner/catalog').set(bearer(s.token));
    expect(cat.status).toBe(403);
    expect(cat.body.code).toBe('DEVICE_REVOKED');
  });

  it('locks a staff account after repeated wrong passwords', async () => {
    const admin = await makeAdmin();
    const s = await makeScanner(admin.token);
    for (let i = 0; i < 5; i++) {
      await api().post('/v1/auth/staff/login').send({ login: s.phone, password: 'wrong-pass', device_id: s.deviceId, device_secret: s.secret });
    }
    const locked = await api().post('/v1/auth/staff/login').send({ login: s.phone, password: 'scannerpass1', device_id: s.deviceId, device_secret: s.secret });
    expect(locked.status).toBe(429);
  });

  it('a staff password reset ends existing sessions', async () => {
    const admin = await makeAdmin();
    const s = await makeScanner(admin.token);
    const login = await api().post('/v1/auth/staff/login').send({ login: s.phone, password: 'scannerpass1', device_id: s.deviceId, device_secret: s.secret });
    expect(login.status).toBe(200);
    const reset = await api().patch(`/v1/admin/staff/${s.id}`).set({ Authorization: `Bearer ${admin.token}` }).send({ password: 'brand-new-pass' });
    expect(reset.status).toBe(200);
    const refresh = await api().post('/v1/auth/refresh').send({ refresh_token: login.body.refresh_token });
    expect(refresh.status).toBe(401);
    const oldPass = await api().post('/v1/auth/staff/login').send({ login: s.phone, password: 'scannerpass1', device_id: s.deviceId, device_secret: s.secret });
    expect(oldPass.status).toBe(401);
    const newPass = await api().post('/v1/auth/staff/login').send({ login: s.phone, password: 'brand-new-pass', device_id: s.deviceId, device_secret: s.secret });
    expect(newPass.status).toBe(200);
  });

  it('rotates refresh tokens and revokes the family on reuse', async () => {
    const phone = '+201077777777';
    const o = await api().post('/v1/auth/otp/request').send({ phone });
    const v = await api().post('/v1/auth/otp/verify').send({ phone, code: o.body.dev_code });
    const r1 = await api().post('/v1/auth/refresh').send({ refresh_token: v.body.refresh_token });
    expect(r1.status).toBe(200);
    // within the grace window (lost response / second tab) the old token still continues the family
    const retry = await api().post('/v1/auth/refresh').send({ refresh_token: v.body.refresh_token });
    expect(retry.status).toBe(200);
    // later, presenting it again is treated as theft
    await owner.query(`UPDATE refresh_tokens SET used_at = now() - interval '5 minutes' WHERE used_at IS NOT NULL`);
    const reuse = await api().post('/v1/auth/refresh').send({ refresh_token: v.body.refresh_token });
    expect(reuse.status).toBe(401);
    // the newer token in the same family is now revoked too
    const r2 = await api().post('/v1/auth/refresh').send({ refresh_token: r1.body.refresh_token });
    expect(r2.status).toBe(401);
  });

  it('enforces roles', async () => {
    const admin = await makeAdmin('admin');
    await makeVehicleClass(admin.token);
    const s = await makeScanner(admin.token);
    expect((await api().get('/v1/admin/drivers').set(bearer(s.token))).status).toBe(403);
    expect((await api().post('/v1/scanner/scan').set(bearer(admin.token)).send({ qr: 'x' })).status).toBe(403);
    // admins (not owner) cannot adjust balances or change settings
    expect((await api().patch('/v1/admin/settings').set(bearer(admin.token)).send({ settings: { cooldownMinutes: 1 } })).status).toBe(403);
    expect((await api().get('/v1/admin/drivers')).status).toBe(401);
  });
});
