import { createHmac } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../src/config.js';
import { totpCode } from '../src/lib/totp.js';
import { loginLimiter } from '../src/routes/auth.js';
import { app, api, bearer, owner, resetDb, uuid } from './helpers.js';
import { factory, type Factory } from './factories.js';
import { expectedFor, type Who } from './p2-access-rules.js';

/**
 * Phase 2: staff sign-in (T2-05), uploaded files (T2-10) and strange input everywhere (T2-11).
 */

describe('phase 2: staff sign-in (T2-05)', () => {
  let f: Factory;
  beforeAll(async () => { await resetDb(); f = await factory(); }, 60_000);
  beforeEach(() => loginLimiter.reset());
  const login = (body: object) => api().post('/v1/auth/staff/login').send(body);

  it('an admin: the password alone is a prompt for the code; a wrong, old or made-up code is refused', async () => {
    const m = await f.manager();
    const base = { login: m.email, password: 'password123' };
    expect((await login(base)).body).toMatchObject({ code: 'UNAUTHENTICATED', reason: 'totp_required' });
    expect((await login({ ...base, totp: '000000' === totpCode(m.secret, Date.now()) ? '111111' : '000000' })).body.reason).toBe('totp_invalid');
    expect((await login({ ...base, totp: totpCode(m.secret, Date.now() - 5 * 60_000) })).body.reason).toBe('totp_invalid');
    expect((await login({ ...base, totp: 'abcdef' })).body.reason).toBe('totp_invalid');
    expect((await login({ ...base, totp: totpCode(m.secret, Date.now()) })).status).toBe(200);
  });

  it('a wrong password says the same as an unknown person, and a right password never helps a suspended one', async () => {
    const c = await f.cashier('gate');
    const unknown = await login({ login: 'nobody@test.local', password: 'x' });
    const wrong = await login({ login: c.phone, password: 'wrong-pass', device_id: c.deviceId, device_secret: c.secret });
    expect(unknown.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(wrong.body.detail).toBe(unknown.body.detail);
    await owner.query(`UPDATE users SET status = 'suspended' WHERE id = $1`, [c.id]);
    const r = await login({ login: c.phone, password: 'scannerpass1', device_id: c.deviceId, device_secret: c.secret });
    expect(r.status).toBe(403);
    expect(r.body.access_token).toBeUndefined();
  });

  it('a cashier: a wrong tablet secret, a cancelled tablet, or another cashier tablet does not sign in', async () => {
    const c = await f.cashier('gate');
    const c2 = await f.cashier('gate');
    const as = (device_id: string, device_secret: string) => login({ login: c.phone, password: 'scannerpass1', device_id, device_secret });
    expect((await as(c.deviceId, 'not-the-secret')).status).toBe(401);
    expect((await as(c2.deviceId, c2.secret)).status).toBe(401);
    await f.must(await api().post(`/v1/admin/scanner-devices/${c.deviceId}/revoke`).set(f.B).send({}), 200);
    expect((await as(c.deviceId, c.secret)).body.code).toBe('DEVICE_REVOKED');
  });

  it('the account locks after 5 wrong tries, also for the right password, and the lock is kept in the database', async () => {
    const m = await f.manager();
    for (let i = 0; i < 5; i++) await login({ login: m.email, password: 'wrong-pass' });
    expect((await login({ login: m.email, password: 'password123', totp: totpCode(m.secret, Date.now()) })).status).toBe(429);
    expect((await owner.query(`SELECT locked_until > now() AS locked FROM users WHERE id = $1`, [m.id])).rows[0].locked).toBe(true);
  });
});

describe('phase 2: uploaded files (T2-10)', () => {
  let f: Factory;
  beforeAll(async () => { await resetDb(); f = await factory(); }, 60_000);
  const sig = (op: string, key: string, exp: number) => createHmac('sha256', config.hashPepper).update(`${op}:${key}:${exp}`).digest('base64url');
  const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  const urlOf = (u: string) => u.replace(config.publicBaseUrl, '');

  it('an upload link cannot read, a reading link cannot write, and a link fits one file only', async () => {
    const d = await f.driver({ approved: false });
    const u = (await api().post('/v1/driver/uploads/license').set(bearer(d.token)).send({ content_type: 'image/jpeg' })).body;
    const put = urlOf(u.upload_url);
    expect((await api().put(put).set('Content-Type', 'image/jpeg').send(JPG)).status).toBe(201);
    expect((await api().get(put.replace('/upload?', '/download?'))).status).toBe(403);
    const other = put.replace(/key=[^&]+/, `key=${encodeURIComponent(u.key.replace(/[A-Za-z0-9_-]+\.jpg$/, 'abcdefabcdefabcd.jpg'))}`);
    expect((await api().put(other).set('Content-Type', 'image/jpeg').send(JPG)).status).toBe(403);
  });

  it('a file name that climbs out of the folder is refused even with a right signature', async () => {
    const exp = Math.floor(Date.now() / 1000) + 300;
    for (const key of ['../../etc/passwd.jpg', 'license/2026-01-01/../../../x.jpg', 'license/2026-01-01/a.jpg/../../b.jpg', '/etc/x.jpg', 'license\\..\\x.jpg']) {
      const q = `key=${encodeURIComponent(key)}&exp=${exp}&sig=${sig('put', key, exp)}`;
      expect((await api().put(`/v1/files/upload?${q}`).set('Content-Type', 'image/jpeg').send(JPG)).status, key).toBe(403);
      const g = `key=${encodeURIComponent(key)}&exp=${exp}&sig=${sig('get', key, exp)}`;
      expect((await api().get(`/v1/files/download?${g}`)).status, key).toBe(403);
    }
  });

  it('a file whose content is not the picture its name says is refused (a script named .jpg, a PNG named .jpg)', async () => {
    const d = await f.driver({ approved: false });
    for (const body of [Buffer.from('<script>alert(1)</script>'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2]), Buffer.alloc(0)]) {
      const u = (await api().post('/v1/driver/uploads/license').set(bearer(d.token)).send({ content_type: 'image/jpeg' })).body;
      expect((await api().put(urlOf(u.upload_url)).set('Content-Type', 'image/jpeg').send(body)).status).toBe(400);
    }
    for (const ct of ['image/gif', 'application/pdf', 'text/html', 'image/svg+xml']) {
      expect((await api().post('/v1/driver/uploads/license').set(bearer(d.token)).send({ content_type: ct })).status, ct).toBe(400);
    }
  });

  it('a driver registers only with a license photo really uploaded, never another file or path', async () => {
    const d = await f.driver({ approved: false });
    const card = (await api().post('/v1/driver/uploads/id-card').set(bearer(d.token)).send({ content_type: 'image/jpeg' })).body;
    await api().put(urlOf(card.upload_url)).set('Content-Type', 'image/jpeg').send(JPG);
    const reg = (key: string) => api().post('/v1/driver/register').set(bearer(d.token))
      .send({ member_type: 'driver', name: 'سائق', license_no: `L-${uuid().slice(0, 8)}`, plate: `ق ${uuid().slice(0, 6)}`, license_image_key: key });
    for (const key of ['../../etc/passwd', card.key, 'license/2026-01-01/doesnotexist.jpg', '']) {
      const r = await reg(key);
      expect(r.status, key).toBe(400);
    }
    const lic = (await api().post('/v1/driver/uploads/license').set(bearer(d.token)).send({ content_type: 'image/jpeg' })).body;
    await api().put(urlOf(lic.upload_url)).set('Content-Type', 'image/jpeg').send(JPG);
    expect((await reg(lic.key)).status).toBe(201);
  });
});

describe('phase 2: strange input on every route never breaks the server (T2-11)', () => {
  let tokens: Partial<Record<Who, string>>;
  beforeAll(async () => {
    await resetDb();
    const f = await factory();
    const tokensOf = async () => ({
      owner: f.boss.token, gate: (await f.cashier('gate')).token, food: (await f.cashier('food')).token,
      driver: (await f.driver()).token, pending_driver: (await f.driver({ approved: false })).token,
    });
    tokens = await tokensOf();
  }, 120_000);

  const NASTY: unknown[] = [
    'x'.repeat(20_000), "'; DROP TABLE users; --", '<script>alert(1)</script>', 'a\u0000b', '\u202eمرحبا', '١٢٣', '🙂'.repeat(50),
    -1, 0, 1.5, 1e308, Number.MAX_SAFE_INTEGER + 2, true, null, [], {}, [1, 2], { $gt: '' }, '__proto__',
  ];
  const FIELDS = ['name', 'name_ar', 'reason', 'note', 'title', 'label_ar', 'amount', 'amount_minor', 'qty', 'points', 'cash_minor', 'phone', 'code',
    'pin', 'qr', 'driver_id', 'client_key', 'client_event_id', 'asset', 'station', 'status', 'settings', 'lines', 'items', 'kind', 'outcome',
    'branch_id', 'branch_ids', 'driver_ids', 'login', 'password', 'refresh_token', 'confirm', 'context', 'content_type', 'destination', 'method'];

  function routes(): { method: string; path: string }[] {
    const out: { method: string; path: string }[] = [];
    const walk = (stack: any[], prefix: string) => {
      for (const l of stack) {
        if (l.route) for (const m of Object.keys(l.route.methods)) out.push({ method: m, path: (prefix + l.route.path).replace(/\/$/, '') });
        else if (l.name === 'router' && l.handle?.stack) {
          walk(l.handle.stack, prefix + l.regexp.source.replace(/^\^/, '').replace('\\/?(?=\\/|$)', '').replace(/\\\//g, '/'));
        }
      }
    };
    walk((app as any)._router.stack, '');
    return out.filter((r) => !r.path.includes('staging-reset') && !r.path.endsWith('/logout'));
  }

  it('every route, as a caller it lets in, with junk in every usual field and in the address: an answer, never a server error', async () => {
    const broken: string[] = [];
    let sent = 0;
    for (const r of routes()) {
      const allowed = expectedFor(`${r.method.toUpperCase()} ${r.path}`) ?? [];
      const who = (allowed.find((w) => w in tokens) ?? (allowed.includes('anonymous') ? 'anonymous' : null)) as Who | null;
      if (!who) continue;
      const t = who === 'anonymous' ? null : tokens[who]!;
      const paths = [r.path.replace(/:[a-zA-Z_]+/g, () => uuid()), r.path.replace(/:[a-zA-Z_]+/g, "1' OR '1'='1"), r.path.replace(/:[a-zA-Z_]+/g, '..%2F..%2Fetc')];
      for (let i = 0; i < NASTY.length; i++) {
        const v = NASTY[i];
        const body = Object.fromEntries(FIELDS.map((k) => [k, v]));
        const path = paths[i % paths.length]!;
        const query = `?status=${encodeURIComponent(String(v).slice(0, 200))}&branch_id=x&limit=-5&cursor=abc&from=yesterday&q=${encodeURIComponent("' OR 1=1 --")}`;
        let q = (api() as any)[r.method](path + query);
        if (t) q = q.set(bearer(t));
        const res = await q.send(body);
        sent++;
        if (res.status >= 500 && res.body?.code !== 'PUSH_NOT_CONFIGURED') broken.push(`${r.method.toUpperCase()} ${r.path} [${i}] → ${res.status} ${JSON.stringify(res.body).slice(0, 200)}`);
      }
    }
    expect(sent).toBeGreaterThan(2_500);
    expect(broken).toEqual([]);
    // and the tables are still there
    expect((await owner.query(`SELECT count(*)::int AS n FROM users`)).rows[0].n).toBeGreaterThan(0);
  }, 600_000);

  it('a name with quotes, tags and Arabic is stored exactly as typed and comes back as text', async () => {
    loginLimiter.reset();
    const f = await factory();
    const name = `شاي "خاص" '; DROP TABLE catalog_items; -- <b>x</b>`;
    const id = await f.item(name, 5);
    const items = (await api().get('/v1/admin/catalog-items').set(f.B)).body as { id: string; name_ar?: string; name?: string }[];
    const it = items.find((x) => x.id === id)!;
    expect(it.name_ar ?? it.name).toBe(name);
  });
});
