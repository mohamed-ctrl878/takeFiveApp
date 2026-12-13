import { beforeEach, describe, expect, it } from 'vitest';
import { tx } from '../src/db.js';
import { runAnomalyDetection } from '../src/worker/anomaly.js';
import { cleanup, expireOrders, processOutbox, rebuildDailySummary, runReconciliation, setPushSender } from '../src/worker/jobs.js';
import { api, bearer, makeAdmin, makeDriver, makeItem, makeScanner, makeVehicleClass, otp, owner, resetDb, trip, uuid } from './helpers.js';

describe('worker jobs', () => {
  beforeEach(() => resetDb({ cooldownMinutes: 0, minWithdrawalMinor: 100 }));

  it('delivers outbox notifications and retries failures with backoff', async () => {
    const admin = await makeAdmin();
    const vc = await makeVehicleClass(admin.token);
    await makeDriver(admin.token, vc, false); // registration notifies admins
    const sent: string[] = [];
    setPushSender({ async send(_u, title) { sent.push(title); } });
    expect(await tx((c) => processOutbox(c))).toBeGreaterThan(0);
    expect(sent).toContain('سائق جديد بانتظار المراجعة');
    expect(Number((await owner.query(`SELECT count(*) FROM outbox_events WHERE processed_at IS NULL`)).rows[0].count)).toBe(0);

    await owner.query(`INSERT INTO outbox_events (topic, payload) VALUES ('notify.push', '{"user_id":"x","title":"t","body":"b"}')`);
    setPushSender({ async send() { throw new Error('provider down'); } });
    await tx((c) => processOutbox(c));
    const row = (await owner.query(`SELECT attempts, last_error, available_at > now() AS deferred FROM outbox_events WHERE processed_at IS NULL`)).rows[0];
    expect(row).toMatchObject({ attempts: 1, last_error: 'provider down', deferred: true });
  });

  it('expires pending orders', async () => {
    const admin = await makeAdmin();
    const vc = await makeVehicleClass(admin.token);
    const s = await makeScanner(admin.token);
    const d = await makeDriver(admin.token, vc);
    const item = await makeItem(admin.token, 5, null);
    await api().post('/v1/scanner/rewards').set(bearer(s.token)).send({ client_event_id: uuid(), qr: await d.qr(), outcome: 'POINTS', ...trip() });
    const o = await api().post('/v1/scanner/orders').set(bearer(s.token))
      .send({ client_event_id: uuid(), qr: await d.qr(), pay_asset: 'POINTS', items: [{ item_id: item, qty: 1 }] });
    await owner.query(`UPDATE orders SET expires_at = now() - interval '1 second'`);
    expect(await tx((c) => expireOrders(c))).toBe(1);
    expect((await api().get(`/v1/scanner/orders/${o.body.order_id}`).set(bearer(s.token))).body.status).toBe('expired');
  });

  it('detects a high cash-grant ratio, cooldown-edge abuse and a fast withdrawal', async () => {
    const admin = await makeAdmin();
    const vc = await makeVehicleClass(admin.token, 10, 1000);
    const honest = await makeScanner(admin.token, 'أمين');
    const shady = await makeScanner(admin.token, 'مشبوه');
    const drivers = await Promise.all(Array.from({ length: 4 }, () => makeDriver(admin.token, vc)));
    for (let i = 0; i < 20; i++) {
      const d = drivers[i % 4]!;
      await api().post('/v1/scanner/rewards').set(bearer(honest.token)).send({ client_event_id: uuid(), qr: await d.qr(), outcome: 'POINTS', ...trip() });
      await api().post('/v1/scanner/rewards').set(bearer(shady.token)).send({ client_event_id: uuid(), qr: await d.qr(), outcome: 'POINTS_AND_CASH', ...trip() });
    }
    // cooldown-edge pattern for driver 0 (cooldown is 0 here, so any short gap qualifies)
    const w = await api().post('/v1/driver/withdrawals').set(bearer(drivers[0]!.token)).set('Idempotency-Key', uuid())
      .send({ amount_minor: 5000, method: 'wallet', destination: '01011112222', otp: await otp(drivers[0]!.phone, 'withdrawal') });
    expect(w.status).toBe(201);

    const created = await tx((c) => runAnomalyDetection(c));
    expect(created).toBeGreaterThan(0);
    const rules = (await owner.query(`SELECT rule, subject_id FROM anomaly_alerts`)).rows;
    expect(rules).toContainEqual({ rule: 'CASH_RATIO_HIGH', subject_id: shady.id });
    expect(rules.some((r) => r.rule === 'CASH_RATIO_HIGH' && r.subject_id === honest.id)).toBe(false);
    expect(rules).toContainEqual({ rule: 'COOLDOWN_EDGE', subject_id: drivers[0]!.id });
    expect(rules).toContainEqual({ rule: 'FAST_WITHDRAWAL', subject_id: drivers[0]!.id });
    // idempotent per window
    expect(await tx((c) => runAnomalyDetection(c))).toBe(0);
  });

  it('reconciliation passes on a healthy ledger; daily summary matches the ledger; cleanup runs', async () => {
    const admin = await makeAdmin();
    const vc = await makeVehicleClass(admin.token, 30, 8000);
    const s = await makeScanner(admin.token);
    const d = await makeDriver(admin.token, vc);
    await api().post('/v1/scanner/rewards').set(bearer(s.token)).send({ client_event_id: uuid(), qr: await d.qr(), outcome: 'POINTS_AND_CASH', ...trip() });
    expect(await tx((c) => runReconciliation(c))).toEqual([]);
    await tx((c) => rebuildDailySummary(c));
    const sum = (await owner.query(`SELECT issued_points, issued_cash_minor, visits FROM daily_summary ORDER BY day DESC LIMIT 1`)).rows[0];
    expect(sum).toEqual({ issued_points: 30, issued_cash_minor: 8000, visits: 1 });
    await tx((c) => cleanup(c));
  });
});
