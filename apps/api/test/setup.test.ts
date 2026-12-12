import { beforeEach, describe, expect, it } from 'vitest';
import { setSetupCodeForTests } from '../src/lib/setup.js';
import { setupLimiter } from '../src/routes/setup.js';
import { api, owner, resetDb } from './helpers.js';

const body = { name: 'مالك الاستراحة', email: 'Owner@Rest.example', password: 'a-long-password' };

describe('first-run owner setup', () => {
  beforeEach(async () => { await resetDb(); setSetupCodeForTests('ABCD-EFGH-JKLM'); (setupLimiter as any).hits.clear(); });

  it('creates the owner once with the setup code, then closes', async () => {
    expect((await api().get('/v1/setup/status')).body).toEqual({ needs_setup: true });

    const wrong = await api().post('/v1/setup/owner').send({ ...body, code: 'WRONG-CODE-0000' });
    expect(wrong.status).toBe(403);
    expect((await owner.query(`SELECT count(*)::int AS n FROM users`)).rows[0].n).toBe(0);

    const ok = await api().post('/v1/setup/owner').send({ ...body, code: 'abcd-efgh-jklm' });
    expect(ok.status).toBe(201);
    expect((await api().get('/v1/setup/status')).body).toEqual({ needs_setup: false });

    // the new owner logs in and is sent to authenticator enrolment
    const login = await api().post('/v1/auth/staff/login').send({ login: 'owner@rest.example', password: body.password });
    expect(login.status).toBe(200);
    expect(login.body.scope).toBe('mfa_setup');

    // the code is single-use and a second owner is refused
    setSetupCodeForTests('ABCD-EFGH-JKLM');
    const again = await api().post('/v1/setup/owner').send({ ...body, email: 'other@rest.example', code: 'ABCD-EFGH-JKLM' });
    expect(again.status).toBe(409);
  });

  it('refuses when no setup code is active and validates input', async () => {
    setSetupCodeForTests(null);
    expect((await api().post('/v1/setup/owner').send({ ...body, code: 'ABCD-EFGH-JKLM' })).status).toBe(403);
    setSetupCodeForTests('ABCD-EFGH-JKLM');
    expect((await api().post('/v1/setup/owner').send({ ...body, password: 'short', code: 'ABCD-EFGH-JKLM' })).status).toBe(400);
  });

  it('rate limits guessing', async () => {
    let last = 0;
    for (let i = 0; i < 11; i++) last = (await api().post('/v1/setup/owner').send({ ...body, code: `GUESS-${i}` })).status;
    expect(last).toBe(429);
  });
});
