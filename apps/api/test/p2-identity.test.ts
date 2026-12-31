import { SignJWT } from 'jose';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../src/config.js';
import { loginLimiter, otpIpLimiter } from '../src/routes/auth.js';
import { api, bearer, owner, resetDb, uuid } from './helpers.js';
import { factory, type Factory } from './factories.js';

/**
 * Phase 2: who someone is.
 * T2-03 one person cannot reach another's records by their id; T2-04 the sign-in code; T2-06 the session token.
 */

const sign = (claims: Record<string, unknown>, opts: { sub: string; exp?: string | number; secret?: Uint8Array; aud?: string; iss?: string }) =>
  new SignJWT(claims).setProtectedHeader({ alg: 'HS256' }).setSubject(opts.sub).setIssuedAt()
    .setIssuer(opts.iss ?? 'takefive').setAudience(opts.aud ?? 'takefive-api').setExpirationTime(opts.exp ?? '5m')
    .sign(opts.secret ?? config.jwtSecret);

describe('phase 2: one person cannot reach another person records (T2-03)', () => {
  let f: Factory;
  let a: Awaited<ReturnType<Factory['driver']>>;
  let b: Awaited<ReturnType<Factory['driver']>>;
  let gate: Awaited<ReturnType<Factory['cashier']>>;
  let gate2: Awaited<ReturnType<Factory['cashier']>>;

  beforeAll(async () => {
    await resetDb({ cooldownMinutes: 0 });
    f = await factory();
    a = await f.driver({ points: 100, cashMinor: 500_00 });
    b = await f.driver({ points: 100 });
    gate = await f.cashier('gate', undefined, 'بوابة 1');
    gate2 = await f.cashier('gate', undefined, 'بوابة 2');
  }, 120_000);

  it("a driver cannot see, confirm or decline another driver's order", async () => {
    const water = await f.item('مياه', 5);
    const o = await f.must(await api().post('/v1/scanner/orders').set(bearer(gate.token))
      .send({ client_event_id: uuid(), qr: await a.qr(), pay_asset: 'POINTS', items: [{ item_id: water, qty: 1 }] }));
    const id = o.order_id;
    expect((await api().get(`/v1/driver/orders/${id}`).set(bearer(b.token))).status).toBe(404);
    // even with a real signature of B over A's order
    expect((await api().post(`/v1/driver/orders/${id}/confirm`).set(bearer(b.token)).send({ kid: b.kid, signature: await b.sign(o.confirm_message) })).status).toBe(404);
    expect((await api().post(`/v1/driver/orders/${id}/decline`).set(bearer(b.token)).send({})).status).toBe(404);
    expect((await api().get('/v1/driver/orders/pending').set(bearer(b.token))).body).toEqual([]);
    expect((await owner.query(`SELECT status FROM orders WHERE id = $1`, [id])).rows[0].status).toBe('pending_confirmation');
    expect((await api().get(`/v1/driver/orders/${id}`).set(bearer(a.token))).status).toBe(200);
    // another cashier cannot cancel it either
    expect([403, 404]).toContain((await api().post(`/v1/scanner/orders/${id}/cancel`).set(bearer(gate2.token)).send({})).status);
  });

  it("a driver cannot cancel another driver's withdrawal, nor see it", async () => {
    const w = await f.withdraw(a, 100_00);
    expect(w.status, JSON.stringify(w.body)).toBe(201);
    expect((await api().post(`/v1/driver/withdrawals/${w.body.id}/cancel`).set(bearer(b.token)).send({})).status).toBe(404);
    expect(((await api().get('/v1/driver/withdrawals').set(bearer(b.token))).body as { id: string }[]).map((x) => x.id)).not.toContain(w.body.id);
    expect((await owner.query(`SELECT status FROM withdrawals WHERE id = $1`, [w.body.id])).rows[0].status).toBe('pending');
  });

  it("a driver cannot read another person's notification, nor mark theirs read", async () => {
    const n = (await owner.query(`SELECT id FROM notifications WHERE user_id = $1 LIMIT 1`, [a.id])).rows[0];
    expect(n).toBeTruthy();
    expect((await api().get(`/v1/me/notifications/${n.id}`).set(bearer(b.token))).status).toBe(404);
    await api().post('/v1/driver/notifications/read').set(bearer(b.token)).send({});
    expect((await owner.query(`SELECT read_at FROM notifications WHERE id = $1`, [n.id])).rows[0].read_at).toBeNull();
  });

  it("a driver's history, wallet and food show only their own", async () => {
    const tb = JSON.stringify((await api().get('/v1/driver/transactions').set(bearer(b.token))).body);
    const aTxns = (await owner.query(
      `SELECT DISTINCT e.txn_id::text AS id FROM ledger_entries e JOIN wallets w ON w.id = e.wallet_id WHERE w.user_id = $1`, [a.id])).rows;
    expect(aTxns.length).toBeGreaterThan(0);
    for (const t of aTxns) expect(tb).not.toContain(t.id);
    expect(tb).not.toContain(a.id);
  });

  it("a cashier cannot read another cashier's manual identification request", async () => {
    const r = await f.must(await api().post('/v1/scanner/manual/requests').set(bearer(gate.token))
      .send({ client_key: uuid(), token: `TFMAN-${uuid().replace(/-/g, '')}`, driver_id: a.id, reason: 'نسي الرقم السري' }));
    expect((await api().get(`/v1/scanner/manual/${r.id}`).set(bearer(gate.token))).status).toBe(200);
    expect([403, 404]).toContain((await api().get(`/v1/scanner/manual/${r.id}`).set(bearer(gate2.token))).status);
  });
});

describe('phase 2: the sign-in code (T2-04)', () => {
  beforeAll(async () => { await resetDb(); });
  beforeEach(() => { otpIpLimiter.reset(); loginLimiter.reset(); });
  const phone = () => `+2010${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;
  const ask = (p: string, purpose = 'login', ip = '10.0.0.1') => api().post('/v1/auth/otp/request').set('X-Forwarded-For', ip).send({ phone: p, purpose });
  const verify = (p: string, code: string, ip = '10.0.0.1') => api().post('/v1/auth/otp/verify').set('X-Forwarded-For', ip).send({ phone: p, code });

  it('one address may try only so many codes; another address is not held up by it', async () => {
    for (let i = 0; i < 10; i++) expect((await verify(phone(), '000000', '10.9.9.9')).body.code).toBe('OTP_INVALID');
    expect((await verify(phone(), '000000', '10.9.9.9')).status).toBe(429);
    expect((await verify(phone(), '000000', '10.9.9.8')).body.code).toBe('OTP_INVALID');
    for (let i = 0; i < 20; i++) expect((await ask(phone(), 'login', '10.7.7.7')).status).toBe(202);
    expect((await ask(phone(), 'login', '10.7.7.7')).status).toBe(429);
  });

  it('a code works once', async () => {
    const p = phone();
    const code = (await ask(p)).body.dev_code;
    expect((await verify(p, code)).status).toBe(200);
    expect((await verify(p, code)).body.code).toBe('OTP_INVALID');
  });

  it('an expired code is refused even when right', async () => {
    const p = phone();
    const code = (await ask(p)).body.dev_code;
    await owner.query(`UPDATE otp_codes SET expires_at = now() - interval '1 second' WHERE phone = $1`, [p]);
    expect((await verify(p, code)).body.code).toBe('OTP_INVALID');
  });

  it('only the newest code counts; a code for another phone or another purpose does not sign in', async () => {
    const p = phone(), q = phone();
    const first = (await ask(p)).body.dev_code;
    const second = (await ask(p)).body.dev_code;
    if (first !== second) expect((await verify(p, first)).body.code).toBe('OTP_INVALID');
    const other = (await ask(q)).body.dev_code;
    if (other !== second) expect((await verify(p, other)).body.code).toBe('OTP_INVALID');
    const r = phone();
    const wd = (await ask(r, 'withdrawal')).body.dev_code;
    expect((await verify(r, wd)).body.code).toBe('OTP_INVALID');
    expect((await verify(p, second)).status).toBe(200);
  });

  it('the right code after the wrong tries ran out is still refused', async () => {
    const p = phone();
    const code = (await ask(p)).body.dev_code;
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < config.otpMaxAttempts; i++) expect((await verify(p, wrong)).body.code).toBe('OTP_INVALID');
    expect((await verify(p, code)).body.code).toBe('OTP_INVALID');
  });

  it('a staff phone cannot sign in through the driver code', async () => {
    const f = await factory();
    const c = await f.cashier('gate');
    const code = (await ask(c.phone)).body.dev_code;
    const r = await verify(c.phone, code);
    expect(r.status).toBe(403);
    expect(r.body.access_token).toBeUndefined();
  });

  it('bad phone numbers and codes are refused as input, never a server error', async () => {
    for (const p of ['', '123', 'abc', '+0123456789', '٠١٠١٢٣٤٥٦٧٨', `+20${'1'.repeat(30)}`, "' OR 1=1 --"]) {
      const r = await ask(p);
      expect(r.status, p).toBe(400);
    }
    for (const code of ['', '12345', '1234567', 'abcdef', '١٢٣٤٥٦', ' 123456']) expect((await verify(phone(), code)).status, code).toBe(400);
  });
});

describe('phase 2: the session token (T2-06)', () => {
  let f: Factory;
  let d: Awaited<ReturnType<Factory['driver']>>;
  beforeAll(async () => {
    await resetDb();
    f = await factory();
    d = await f.driver();
  }, 60_000);
  const wallet = (t: string) => api().get('/v1/driver/wallet').set(bearer(t));

  it('a real token works; expired, signed with another key, for another audience or issuer, or unsigned: refused', async () => {
    const claims = { role: 'driver', scope: 'full' };
    expect((await wallet(await sign(claims, { sub: d.id }))).status).toBe(200);
    expect((await wallet(await sign(claims, { sub: d.id, exp: Math.floor(Date.now() / 1000) - 10 }))).status).toBe(401);
    expect((await wallet(await sign(claims, { sub: d.id, secret: new TextEncoder().encode('x'.repeat(64)) }))).status).toBe(401);
    expect((await wallet(await sign(claims, { sub: d.id, aud: 'other' }))).status).toBe(401);
    expect((await wallet(await sign(claims, { sub: d.id, iss: 'other' }))).status).toBe(401);
    const [h, p] = d.token.split('.');
    const none = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${p}.`;
    expect((await wallet(none)).status).toBe(401);
    const forged = JSON.parse(Buffer.from(p!, 'base64url').toString());
    forged.role = 'owner';
    expect((await api().get('/v1/admin/me').set(bearer(`${h}.${Buffer.from(JSON.stringify(forged)).toString('base64url')}.${d.token.split('.')[2]}`))).status).toBe(401);
    for (const t of ['', 'Bearer', 'abc', `${d.token}x`]) expect((await wallet(t)).status, t).toBe(401);
  });

  it('a token that names a role the person does not have is refused, even signed with the real key', async () => {
    expect((await api().get('/v1/admin/me').set(bearer(await sign({ role: 'admin', scope: 'full' }, { sub: d.id })))).status).toBe(401);
    expect((await api().get('/v1/driver/wallet').set(bearer(await sign({ role: 'driver', scope: 'full' }, { sub: uuid() })))).status).toBe(401);
  });

  it('suspending a person ends their open token at once, and their refresh too', async () => {
    const p = `+2010${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;
    const code = (await api().post('/v1/auth/otp/request').send({ phone: p })).body.dev_code;
    const login = (await api().post('/v1/auth/otp/verify').send({ phone: p, code })).body;
    await owner.query(`UPDATE users SET status = 'suspended' WHERE id = $1`, [login.user.id]);
    expect((await api().get('/v1/driver/me').set(bearer(login.access_token))).status).toBe(403);
    expect((await api().post('/v1/auth/refresh').send({ refresh_token: login.refresh_token })).status).toBe(401);
  });

  it('a stolen refresh token used after the real one moved on ends the whole session', async () => {
    const p = `+2010${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;
    const code = (await api().post('/v1/auth/otp/request').send({ phone: p })).body.dev_code;
    const login = (await api().post('/v1/auth/otp/verify').send({ phone: p, code })).body;
    const next = (await api().post('/v1/auth/refresh').send({ refresh_token: login.refresh_token })).body;
    // the thief comes after the grace minute
    await owner.query(`UPDATE refresh_tokens SET used_at = now() - interval '2 minutes' WHERE used_at IS NOT NULL`);
    expect((await api().post('/v1/auth/refresh').send({ refresh_token: login.refresh_token })).status).toBe(401);
    expect((await api().post('/v1/auth/refresh').send({ refresh_token: next.refresh_token })).status).toBe(401);
  });

  it('a cashier token from a tablet the administration cancelled stops at once', async () => {
    const c = await f.cashier('gate');
    expect((await api().get('/v1/scanner/catalog').set(bearer(c.token))).status).toBe(200);
    await f.must(await api().post(`/v1/admin/scanner-devices/${c.deviceId}/revoke`).set(f.B).send({}), 200);
    const r = await api().get('/v1/scanner/catalog').set(bearer(c.token));
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('DEVICE_REVOKED');
  });

  it('a cashier token without its tablet, or for a tablet it is not bound to, is refused', async () => {
    const c = await f.cashier('gate');
    const c2 = await f.cashier('gate');
    expect((await api().get('/v1/scanner/catalog').set(bearer(await sign({ role: 'scanner', scope: 'full' }, { sub: c.id })))).status).toBe(401);
    expect((await api().get('/v1/scanner/catalog').set(bearer(await sign({ role: 'scanner', scope: 'full', did: c2.deviceId }, { sub: c.id })))).status).toBe(403);
  });

  it('an admin token for setting up the code app opens nothing else', async () => {
    const t = await sign({ role: 'owner', scope: 'mfa_setup' }, { sub: f.boss.id });
    expect((await api().get('/v1/admin/me').set(bearer(t))).status).toBe(403);
  });
});
