import { createQr, generateDeviceKeyPair } from '@tf/qr-protocol';
import { beforeEach, describe, expect, it } from 'vitest';
import { PhoneClock } from '../../../packages/web-common/src/clock.js';
import { pool } from '../src/db.js';
import { runDueBonuses } from '../src/services/bonuses.js';
import { bus } from '../src/services/notify.js';
import { cleanup } from '../src/worker/jobs.js';
import { api, bearer, owner, resetDb, uuid } from './helpers.js';
import { factory, type Factory } from './factories.js';

/**
 * Test campaign phase 2b: time and clocks. Three clocks may disagree: the driver's phone (makes the QR),
 * the cashier's tablet (scans, sometimes offline) and the server.
 */

const nowSec = () => Date.now() / 1000;
const nonceOf = (qr: string) => JSON.parse(Buffer.from(qr.split('.')[0]!, 'base64url').toString()).n as string;
type Who = { token: string; id: string; deviceId: string };
type Drv = Awaited<ReturnType<Factory['driver']>>;

async function world(settings: Record<string, unknown> = {}) {
  await resetDb({ cooldownMinutes: 0, ...settings });
  const f = await factory();
  const v = await f.vehicle(30, 100_00);
  const gate = await f.cashier('gate', undefined, 'بوابة 1');
  const gate2 = await f.cashier('gate', undefined, 'بوابة 2');
  const d = await f.driver();
  const trip = { vehicle_class_id: v.id, nationality_id: v.nationalityId };
  const scan = (s: Who, qr: string) => api().post('/v1/scanner/scan').set(bearer(s.token)).send({ qr });
  const reward = (s: Who, qr: string, outcome = 'POINTS') => api().post('/v1/scanner/rewards').set(bearer(s.token)).send({ client_event_id: uuid(), qr, outcome, ...trip });
  return { f, v, gate, gate2, d, trip, scan, reward };
}

describe('phase 2b: the driver phone clock, as the server sees it', () => {
  beforeEach(async () => { await resetDb({ cooldownMinutes: 0 }); });

  it('T2T-02/03/07: ahead up to 2 minutes and up to the QR life old are taken; beyond, refused', async () => {
    const w = await world();
    const at = async (offsetSec: number) => (await w.scan(w.gate, await w.d.qr(nowSec() + offsetSec))).body.code ?? 'OK';
    expect(await at(0)).toBe('OK');
    expect(await at(60)).toBe('OK');
    expect(await at(117)).toBe('OK');
    expect(await at(123)).toBe('QR_EXPIRED');
    expect(await at(3600)).toBe('QR_EXPIRED'); // a phone clock turned forward to stretch a code: no
    expect(await at(-3597)).toBe('OK');
    expect(await at(-3603)).toBe('QR_EXPIRED');
  });

  it('the support table: a phone clock wrong by any amount works once the app has met the server; without that, only within the limits', async () => {
    const w = await world();
    const cases: [string, number][] = [
      ['right', 0], ['30 s ahead', 30], ['3 min ahead', 180], ['30 min behind', -1800], ['2 h behind', -7200],
      ['a wrong time zone, 3 h ahead', 10_800], ['a day ahead', 86_400], ['a year behind', -31_536_000],
    ];
    const table: Record<string, { never_synced: string; synced: string }> = {};
    for (const [name, skew] of cases) {
      const phoneNow = () => Date.now() + skew * 1000;
      const raw = (await w.scan(w.gate, await w.d.qr(phoneNow() / 1000))).body.code ?? 'OK';
      const clock = new PhoneClock({ get: () => null, set: () => undefined },
        async () => (await api().get('/v1/driver/server-time')).body.server_time, phoneNow);
      await clock.sync();
      const synced = (await w.scan(w.gate, await w.d.qr(clock.nowSec()))).body.code ?? 'OK';
      table[name] = { never_synced: raw, synced };
    }
    expect(table).toEqual({
      right: { never_synced: 'OK', synced: 'OK' },
      '30 s ahead': { never_synced: 'OK', synced: 'OK' },
      '3 min ahead': { never_synced: 'QR_EXPIRED', synced: 'OK' },
      '30 min behind': { never_synced: 'OK', synced: 'OK' },
      '2 h behind': { never_synced: 'QR_EXPIRED', synced: 'OK' },
      'a wrong time zone, 3 h ahead': { never_synced: 'QR_EXPIRED', synced: 'OK' },
      'a day ahead': { never_synced: 'QR_EXPIRED', synced: 'OK' },
      'a year behind': { never_synced: 'QR_EXPIRED', synced: 'OK' },
    });
  });

  it('a code refused for its time tells that phone at once with the server clock; a code from another phone tells nobody', async () => {
    const w = await world();
    const events: any[] = [];
    const on = (e: any) => events.push(e);
    bus.on('realtime', on);
    try {
      const qr = await w.d.qr(nowSec() + 3 * 3600);
      expect((await w.scan(w.gate, qr)).body.code).toBe('QR_EXPIRED');
      const told = events.filter((e) => e.event === 'qr.refused');
      expect(told).toHaveLength(1);
      expect(told[0]).toMatchObject({ userId: w.d.id, data: { n: nonceOf(qr), reason: 'time' } });
      expect(Math.abs(Date.parse(told[0].data.server_time) - Date.now())).toBeLessThan(5_000);
      expect(told[0].data.age_sec).toBeLessThan(-10_000);
      // the same driver id signed by a key that is not theirs: nothing is sent
      const k = await generateDeviceKeyPair();
      const forged = await createQr(k.privateKey, { memberId: w.d.id, kid: w.d.kid, nowSec: nowSec() + 3 * 3600 });
      await w.scan(w.gate, forged);
      expect(events.filter((e) => e.event === 'qr.refused')).toHaveLength(1);
    } finally { bus.off('realtime', on); }
  });
});

describe('phase 2b: the life of a code and the scan', () => {
  it('T2T-10/11/12: scanned in its last seconds, the cashier finishes within 10 minutes of the end, not after', async () => {
    const w = await world();
    const add = (qr: string) => owner.query(`INSERT INTO qr_scans (driver_id, nonce, scanner_id) VALUES ($1,$2,$3)`, [w.d.id, nonceOf(qr), w.gate.id]);
    const inTime = await w.d.qr(nowSec() - 3600 - 600 + 5); await add(inTime);
    expect((await w.reward(w.gate, inTime)).status).toBe(201);
    const late = await w.d.qr(nowSec() - 3600 - 600 - 5); await add(late);
    expect((await w.reward(w.gate, late)).body.code).toBe('QR_EXPIRED');
    // another cashier gets no finish time at all
    const other = await w.d.qr(nowSec() - 3600 - 60); await add(other);
    expect((await w.reward(w.gate2, other)).body.code).toBe('QR_EXPIRED');
  });

  it('T2T-17: a used code is remembered as long as any code could still be accepted (offline included)', async () => {
    const w = await world();
    // the oldest an offline event may be, carrying a code as old as it may be at that moment
    const occurred = new Date(Date.now() - 24 * 3600_000 + 60_000);
    const qrTs = occurred.getTime() / 1000 - 3600 - 600 + 60;
    const qr = await w.d.qr(qrTs);
    await owner.query(`UPDATE user_status_events SET at = at - interval '3 days'`);
    await owner.query(`UPDATE driver_devices SET approved_at = approved_at - interval '3 days'`);
    const ev = (id = uuid()) => ({
      client_event_id: id, type: 'REWARD', device_id: w.gate.deviceId, scanner_member_id: w.gate.id, occurred_at: occurred.toISOString(),
      rules_version: 1, driver_proof: { qr }, payload: { outcome: 'POINTS', ...w.trip },
    });
    const first = await api().post('/v1/sync/events').set(bearer(w.gate.token)).send({ events: [ev()] });
    expect(first.body.results[0].status, JSON.stringify(first.body)).toBe('accepted');
    // the code was in fact used right when it was made (online, a day ago): the memory of it is that old
    await owner.query(`UPDATE qr_nonce_uses SET used_at = to_timestamp($1)`, [qrTs + 60]);
    const c = await pool.connect();
    try { await cleanup(c); } finally { c.release(); }
    expect((await owner.query(`SELECT count(*)::int AS n FROM qr_nonce_uses`)).rows[0].n).toBe(1);
    const again = await api().post('/v1/sync/events').set(bearer(w.gate.token)).send({ events: [ev()] });
    expect(again.body.results[0].status).toBe('flagged');
    expect(again.body.results[0].reason_code).toBe('QR_REPLAYED');
  });
});

describe('phase 2b: the cashier tablet clock and offline work', () => {
  const offline = async (w: Awaited<ReturnType<typeof world>>, occurred: Date, qrAt = occurred.getTime() / 1000, d: Drv = w.d) => {
    const r = await api().post('/v1/sync/events').set(bearer(w.gate.token)).send({ events: [{
      client_event_id: uuid(), type: 'REWARD', device_id: w.gate.deviceId, scanner_member_id: w.gate.id, occurred_at: occurred.toISOString(),
      rules_version: 1, driver_proof: { qr: await d.qr(qrAt) }, payload: { outcome: 'POINTS', ...w.trip },
    }] });
    return r.body.results[0] as { status: string; reason_code?: string };
  };
  let w: Awaited<ReturnType<typeof world>>;
  beforeEach(async () => {
    w = await world();
    await owner.query(`UPDATE user_status_events SET at = at - interval '3 days'`);
    await owner.query(`UPDATE driver_devices SET approved_at = approved_at - interval '3 days'`);
  });

  it('T2T-22: an event up to 2 minutes in the future is taken; more is flagged', async () => {
    expect((await offline(w, new Date(Date.now() + 110_000))).status).toBe('accepted');
    const r = await offline(w, new Date(Date.now() + 130_000), nowSec());
    expect(r).toMatchObject({ status: 'flagged', reason_code: 'CLOCK_SUSPECT' });
  });

  it('T2T-21/23: judged by the time of the scan, up to the offline window old; older is flagged', async () => {
    expect((await offline(w, new Date(Date.now() - 2 * 3600_000))).status).toBe('accepted');
    expect((await offline(w, new Date(Date.now() - 24 * 3600_000 - 100_000))).status).toBe('accepted');
    expect(await offline(w, new Date(Date.now() - 24 * 3600_000 - 140_000))).toMatchObject({ status: 'flagged', reason_code: 'CLOCK_SUSPECT' });
  });

  it('T2T-25: a tablet clock turned back by hand: the driver codes carry the real time, so its events are flagged', async () => {
    const r = await offline(w, new Date(Date.now() - 3 * 3600_000), nowSec());
    expect(r).toEqual({ ...r, status: 'flagged', reason_code: 'QR_PROOF_INVALID' }); // the code is from the future of that tablet
  });

  it('T2T-26: events that arrive out of order: the wait between visits is judged by when they happened', async () => {
    await owner.query(`UPDATE rest_settings SET settings = jsonb_set(settings, '{cooldownMinutes}', '60')`);
    const later = await offline(w, new Date(Date.now() - 30 * 60_000));
    const earlier = await offline(w, new Date(Date.now() - 100 * 60_000));
    expect(later.status).toBe('accepted');
    expect(earlier.status).toBe('accepted'); // 70 minutes before the other: outside the wait
    const between = await offline(w, new Date(Date.now() - 60 * 60_000));
    expect(between.status).toBe('flagged'); // 30 minutes from each: inside the wait
    expect(between.reason_code).toBe('COOLDOWN_CONFLICT');
  });
});

describe('phase 2b: days, months and summer time', () => {
  it('T2T-31: a cashier daily cap starts again at midnight in Cairo, not in UTC', async () => {
    const w = await world({ scannerDailyGrantCap: 1 });
    const d2 = await w.f.driver();
    const d3 = await w.f.driver();
    expect((await w.reward(w.gate, await w.d.qr())).status).toBe(201);
    const cairoMidnight = `(date_trunc('day', now() AT TIME ZONE 'Africa/Cairo') AT TIME ZONE 'Africa/Cairo')`;
    // yesterday 23:59 in Cairo: not today
    await owner.query(`UPDATE visits SET occurred_at = ${cairoMidnight} - interval '1 minute' WHERE driver_id = $1`, [w.d.id]);
    expect((await w.reward(w.gate, await d2.qr())).status).toBe(201);
    // today 00:30 in Cairo, which is still yesterday in UTC: it counts for today
    await owner.query(`UPDATE visits SET occurred_at = ${cairoMidnight} + interval '30 minutes' WHERE driver_id = $1`, [d2.id]);
    const r = await w.reward(w.gate, await d3.qr());
    expect(r.body.code).toBe('LIMIT_EXCEEDED');
  });

  it('T2T-32: summer time in Egypt: the day changes at local midnight on both change days, and the books know a 23 and a 25 hour day', async () => {
    const q = async (sql: string) => (await owner.query(sql)).rows[0];
    // 2026: summer time starts on Friday 24 April (00:00 → 01:00) and ends on Thursday 29 October (24:00 → 23:00)
    expect(await q(`SELECT ('2026-04-23T21:59:59Z'::timestamptz AT TIME ZONE 'Africa/Cairo')::date::text AS d`)).toEqual({ d: '2026-04-23' });
    expect(await q(`SELECT ('2026-04-23T22:00:00Z'::timestamptz AT TIME ZONE 'Africa/Cairo')::text AS d`)).toEqual({ d: '2026-04-24 01:00:00' });
    expect(await q(`SELECT ('2026-07-01T12:00:00Z'::timestamptz AT TIME ZONE 'Africa/Cairo')::text AS d`)).toEqual({ d: '2026-07-01 15:00:00' });
    const len = async (day: string) => (await q(
      `SELECT extract(epoch FROM (('${day}'::date + 1)::timestamp AT TIME ZONE 'Africa/Cairo') - ('${day}'::date::timestamp AT TIME ZONE 'Africa/Cairo'))::int / 3600 AS h`)).h;
    expect(await len('2026-04-24')).toBe(23);
    expect(await len('2026-10-29')).toBe(25);
    expect(await len('2026-06-15')).toBe(24);
  });

  it('T2T-35: a monthly bonus on the 31st is paid on the last day of a short month and comes back to the 31st', async () => {
    const w = await world();
    await w.f.gift({ asset: 'POINTS', amount: 1, driver_ids: [w.d.id], every_n: 1, every_unit: 'month' });
    // made on 31 January (10:00 Cairo); the last run was the end of February, as the old way would leave it
    await owner.query(`UPDATE bonuses SET starts_at = '2026-01-31T08:00:00Z', next_run_at = '2026-02-28T08:00:00Z'`);
    const c = await pool.connect();
    try { await runDueBonuses(c); } finally { c.release(); }
    const r = (await owner.query(
      `SELECT to_char(next_run_at AT TIME ZONE 'Africa/Cairo', 'YYYY-MM-DD HH24:MI') AS at,
              extract(day FROM next_run_at AT TIME ZONE 'Africa/Cairo')::int AS day,
              extract(day FROM (date_trunc('month', next_run_at AT TIME ZONE 'Africa/Cairo') + interval '1 month - 1 day'))::int AS last_day
       FROM bonuses`)).rows[0];
    expect(new Date(`${r.at}Z`).getTime()).toBeGreaterThan(Date.now() - 4 * 3600_000);
    expect(r.day, r.at).toBe(Math.min(31, r.last_day)); // the 31st, or the last day of a shorter month
    expect(r.at.slice(11)).toBe('10:00'); // the same hour in Cairo, summer time or not
  });

  it('T2T-36: a refresh token is good until its end and not a second after', async () => {
    const w = await world();
    const p = `+2010${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;
    const code = (await api().post('/v1/auth/otp/request').send({ phone: p })).body.dev_code;
    const login = (await api().post('/v1/auth/otp/verify').send({ phone: p, code })).body;
    await owner.query(`UPDATE refresh_tokens SET expires_at = now() - interval '1 second' WHERE user_id = $1`, [login.user.id]);
    const r = await api().post('/v1/auth/refresh').send({ refresh_token: login.refresh_token });
    expect(r.status).toBe(401);
    expect(r.body.detail).toMatch(/expired/);
    void w;
  });
});
