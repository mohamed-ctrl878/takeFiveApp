import { beforeEach, describe, expect, it } from 'vitest';
import { api, bearer, makeAdmin, makeDriver, makeItem, makeScanner, makeVehicleClass, owner, resetDb, setSettings, trip, uuid } from './helpers.js';

/** A driver who came without phone and without card: phone number → their own PIN → a token used like a scan. */
async function world(settings: Record<string, unknown> = {}) {
  await resetDb({ cooldownMinutes: 0, ...settings });
  const boss = await makeAdmin();
  await makeVehicleClass(boss.token, 50, 20000, 'BUS');
  const gate = await makeScanner(boss.token, 'البوابة');
  const gate2 = await makeScanner(boss.token, 'البوابة 2');
  const cook = await makeScanner(boss.token, 'المطبخ');
  await api().patch(`/v1/admin/staff/${cook.id}`).set(bearer(boss.token)).send({ station: 'food' }).expect(200);
  const d = await makeDriver(boss.token);
  const setPin = (pin: string, old_pin?: string) => api().put('/v1/driver/pin').set(bearer(d.token)).send({ pin, old_pin });
  const lookup = (phone = d.phone, token = gate.token) => api().post('/v1/scanner/manual/lookup').set(bearer(token)).send({ phone });
  const identify = (pin: string, token = gate.token) => api().post('/v1/scanner/manual/identify').set(bearer(token)).send({ driver_id: d.id, pin });
  const reward = (qr: string, token = gate.token) =>
    api().post('/v1/scanner/rewards').set(bearer(token)).send({ client_event_id: uuid(), qr, outcome: 'POINTS_AND_CASH', ...trip() });
  const token = () => `TFMAN-${uuid().replace(/-/g, '')}`;
  const ask = (t: string, reason = 'نسي الرقم السري', by = gate.token) =>
    api().post('/v1/scanner/manual/requests').set(bearer(by)).send({ client_key: uuid(), token: t, driver_id: d.id, reason });
  const notes = async () => (await api().get('/v1/driver/notifications').set(bearer(d.token))).body;
  return { boss, gate, gate2, cook, d, setPin, lookup, identify, reward, token, ask, notes };
}
type W = Awaited<ReturnType<typeof world>>;

describe('driver without phone or card', () => {
  let w: W;
  beforeEach(async () => { w = await world(); });

  it('the driver sets a PIN (never shown back); changing it needs the old one; easy PINs are refused', async () => {
    expect((await api().get('/v1/driver/pin').set(bearer(w.d.token))).body).toMatchObject({ has_pin: false });
    expect((await w.setPin('1111')).body.code).toBe('VALIDATION_FAILED');
    expect((await w.setPin('1234')).body.code).toBe('VALIDATION_FAILED');
    expect((await w.setPin('12a4')).body.code).toBe('VALIDATION_FAILED');
    const ok = await w.setPin('4826');
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({ has_pin: true });
    expect(JSON.stringify(ok.body)).not.toContain('4826');
    expect((await w.setPin('5937')).body.code).toBe('PIN_WRONG');
    expect((await w.setPin('5937', '0000')).body).toMatchObject({ code: 'PIN_WRONG', attempts_left: 3 });
    expect((await w.setPin('5937', '4826')).status).toBe(200);
    expect((await owner.query(`SELECT pin_hash FROM driver_profiles WHERE user_id = $1`, [w.d.id])).rows[0].pin_hash).not.toContain('5937');
  });

  it('the cashier finds them by the full phone number and sees the card with the photo; the lookup is audited', async () => {
    const r = await w.lookup();
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ driver_id: w.d.id, member_type: 'driver', has_pin: false, pin_locked_until: null });
    expect(r.body.name).toBeTruthy();
    expect((await w.lookup(w.d.phone.slice(0, 8))).status).toBe(400); // part of a number is not a search
    expect((await w.lookup('+201000000000')).status).toBe(404);
    const a = await owner.query(`SELECT actor_id FROM audit_logs WHERE action = 'driver.manual_lookup' AND entity_id = $1`, [w.d.id]);
    expect(a.rows).toEqual([{ actor_id: w.gate.id }]);
    const pending = await makeDriver(w.boss.token, undefined, false);
    expect((await w.lookup(pending.phone)).body.code).toBe('DRIVER_NOT_ACTIVE');
  });

  it('the right PIN gives a token that works like a scan at the gate: card, reward, visit marked manual, driver told', async () => {
    await w.setPin('4826');
    expect((await w.identify('4826')).status).toBe(201);
    const id = await w.identify('4826');
    expect(id.body).toMatchObject({ status: 'active' });
    expect(id.body.token).toMatch(/^TFMAN-/);
    const card = await api().post('/v1/scanner/scan').set(bearer(w.gate.token)).send({ qr: id.body.token });
    expect(card.status, JSON.stringify(card.body)).toBe(200);
    expect(card.body).toMatchObject({ manual: true });
    const r = await w.reward(id.body.token);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.granted).toEqual({ points: 50, cash_minor: 20000 });
    const v = await owner.query(`SELECT manual_id FROM visits WHERE id = $1`, [r.body.visit_id]);
    expect(v.rows[0].manual_id).toBe(id.body.id);
    const audit = await owner.query(`SELECT diff FROM audit_logs WHERE action = 'visit.record' AND entity_id = $1`, [r.body.visit_id]);
    expect(audit.rows[0].diff.manual_id).toBe(id.body.id);
    expect((await w.notes()).some((n: any) => n.kind === 'manual_id.used')).toBe(true);
  });

  it('the token is only for the cashier it was made for, only for giving, and only for a short time', async () => {
    await w.setPin('4826');
    const t = (await w.identify('4826')).body.token as string;
    expect((await api().post('/v1/scanner/scan').set(bearer(w.gate2.token)).send({ qr: t })).body.code).toBe('MANUAL_ID_EXPIRED');
    expect((await w.reward(t, w.gate2.token)).body.code).toBe('MANUAL_ID_EXPIRED');
    const out = await api().post('/v1/scanner/cash-outs').set(bearer(w.gate.token)).send({ client_event_id: uuid(), qr: t, amount_minor: 100, method: 'cash' });
    expect(out.body.code).toBe('MANUAL_ID_NOT_ALLOWED');
    const item = await makeItem(w.boss.token, 10, 500);
    const buy = await api().post('/v1/scanner/orders').set(bearer(w.gate.token)).send({ client_event_id: uuid(), qr: t, pay_asset: 'EGP', items: [{ item_id: item, qty: 1 }] });
    expect(buy.body.code).toBe('MANUAL_ID_NOT_ALLOWED');
    await owner.query(`UPDATE manual_identifications SET expires_at = now() - interval '1 second'`);
    expect((await w.reward(t)).body.code).toBe('MANUAL_ID_EXPIRED');
    expect((await w.reward('TFMAN-' + 'x'.repeat(40))).body.code).toBe('MANUAL_ID_EXPIRED');
  });

  it('works at the kitchen too (gate-only routes stay closed to the kitchen)', async () => {
    await w.setPin('4826');
    const t = (await w.identify('4826', w.cook.token)).body.token as string;
    const k = await api().post('/v1/scanner/kitchen/scan').set(bearer(w.cook.token)).send({ qr: t });
    expect(k.status, JSON.stringify(k.body)).toBe(200);
    expect(k.body).toMatchObject({ manual: true, person: { driver_id: w.d.id } });
    expect((await w.lookup(w.d.phone, w.cook.token)).status).toBe(200);
    expect((await w.reward(t, w.cook.token)).status).toBe(403);
  });

  it('5 wrong PINs lock it and tell the driver; the count survives the failed requests; the admin clears it', async () => {
    await w.setPin('4826');
    for (let i = 4; i >= 1; i--) expect((await w.identify('0000')).body).toMatchObject({ code: 'PIN_WRONG', attempts_left: i });
    expect((await w.identify('0000')).body.code).toBe('PIN_LOCKED');
    expect((await w.identify('4826')).body.code).toBe('PIN_LOCKED'); // even the right one, while locked
    expect((await w.lookup()).body.pin_locked_until).toBeTruthy();
    expect((await w.notes()).some((n: any) => n.kind === 'pin.locked')).toBe(true);
    expect((await api().get(`/v1/admin/drivers/${w.d.id}`).set(bearer(w.boss.token))).body.pin).toMatchObject({ has_pin: true });
    expect((await api().post(`/v1/admin/drivers/${w.d.id}/pin-clear`).set(bearer(w.gate.token)).send({})).status).toBe(403);
    expect((await api().post(`/v1/admin/drivers/${w.d.id}/pin-clear`).set(bearer(w.boss.token)).send({})).body).toMatchObject({ has_pin: false, locked_until: null });
    expect((await w.identify('4826')).body.code).toBe('PIN_NOT_SET');
    expect((await w.setPin('7351')).status).toBe(200); // a new one without the old
  });

  it('an admin can set the PIN of a driver without a smartphone (typed in person); the driver is told', async () => {
    expect((await api().put(`/v1/admin/drivers/${w.d.id}/pin`).set(bearer(w.gate.token)).send({ pin: '4826' })).status).toBe(403);
    expect((await api().put(`/v1/admin/drivers/${w.d.id}/pin`).set(bearer(w.boss.token)).send({ pin: '1234' })).body.code).toBe('VALIDATION_FAILED');
    const r = await api().put(`/v1/admin/drivers/${w.d.id}/pin`).set(bearer(w.boss.token)).send({ pin: '4826' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ has_pin: true });
    expect((await w.identify('4826')).status).toBe(201);
    expect((await w.notes()).some((n: any) => n.kind === 'pin.set')).toBe(true);
  });

  it('forgotten PIN: a request with a reason from the list; the token works only after the administration approves', async () => {
    const t = w.token();
    expect((await w.ask(t, 'ذكر سبب')).status).toBe(201); // «أخرى» is on by default
    await api().post('/v1/admin/reasons').set(bearer(w.boss.token)).send({ context: 'identify', label_ar: 'نسي الرقم السري' }).expect(201);
    await setSettings({ cooldownMinutes: 0, reasonOther: { identify: false } });
    expect((await w.ask(w.token(), 'أي كلام هنا')).body.code).toBe('REASON_NOT_ALLOWED');
    const t2 = w.token();
    const key = uuid();
    const r = await api().post('/v1/scanner/manual/requests').set(bearer(w.gate.token)).send({ client_key: key, token: t2, driver_id: w.d.id, reason: 'نسي الرقم السري' });
    expect(r.body).toMatchObject({ status: 'pending' });
    const again = await api().post('/v1/scanner/manual/requests').set(bearer(w.gate.token)).send({ client_key: key, token: t2, driver_id: w.d.id, reason: 'نسي الرقم السري' });
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(r.body.id);

    expect((await w.reward(t2)).body.code).toBe('MANUAL_ID_PENDING');
    const list = (await api().get('/v1/admin/identify-requests?status=pending').set(bearer(w.boss.token))).body;
    expect(list.map((x: any) => x.id)).toContain(r.body.id);
    expect(list.find((x: any) => x.id === r.body.id)).toMatchObject({ driver_id: w.d.id, reason: 'نسي الرقم السري', cashier_name: 'البوابة', method: 'approval' });

    const ok = await api().post(`/v1/admin/identify-requests/${r.body.id}/approve`).set(bearer(w.boss.token)).send({});
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.status).toBe('active');
    expect((await api().get(`/v1/scanner/manual/${r.body.id}`).set(bearer(w.gate.token))).body.status).toBe('active');
    expect((await w.reward(t2)).status).toBe(201);
    expect((await api().post(`/v1/admin/identify-requests/${r.body.id}/approve`).set(bearer(w.boss.token)).send({})).body.code).toBe('INVALID_STATE');

    // Rejected: the token never works, and the reason is required.
    const first = list.find((x: any) => x.id !== r.body.id);
    expect((await api().post(`/v1/admin/identify-requests/${first.id}/reject`).set(bearer(w.boss.token)).send({})).body.code).toBe('VALIDATION_FAILED');
    await api().post(`/v1/admin/identify-requests/${first.id}/reject`).set(bearer(w.boss.token)).send({ reason: 'غير معروف' }).expect(200);
    expect((await w.reward(t)).body.code).toBe('MANUAL_ID_EXPIRED');
  });

  it('a request left undecided for 2 hours ends', async () => {
    const t = w.token();
    const r = await w.ask(t);
    await owner.query(`UPDATE manual_identifications SET created_at = now() - interval '121 minutes' WHERE id = $1`, [r.body.id]);
    expect((await w.reward(t)).body.code).toBe('MANUAL_ID_EXPIRED');
    expect((await api().post(`/v1/admin/identify-requests/${r.body.id}/approve`).set(bearer(w.boss.token)).send({})).body.code).toBe('INVALID_STATE');
    expect((await api().get('/v1/admin/identify-requests?status=expired').set(bearer(w.boss.token))).body.map((x: any) => x.id)).toEqual([r.body.id]);
  });

  it("the administration's daily count per cashier, and the off switch (owner only)", async () => {
    await w.setPin('4826');
    await setSettings({ cooldownMinutes: 0, manualIdentify: { dailyCap: 2 } });
    expect((await w.identify('4826')).status).toBe(201);
    expect((await w.identify('4826')).status).toBe(201);
    expect((await w.identify('4826')).body.code).toBe('MANUAL_ID_LIMIT');
    expect((await w.identify('4826', w.gate2.token)).status).toBe(201); // per cashier

    const admin = await makeAdmin('admin');
    expect((await api().patch('/v1/admin/settings').set(bearer(admin.token)).send({ settings: { manualIdentify: { enabled: false } } })).status).toBe(403);
    const off = await api().patch('/v1/admin/settings').set(bearer(w.boss.token)).send({ settings: { manualIdentify: { enabled: false } } });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    expect(off.body.settings.manualIdentify).toEqual({ enabled: false, dailyCap: 2 });
    expect((await w.lookup()).body.code).toBe('MANUAL_ID_OFF');
    expect((await w.identify('4826', w.gate2.token)).body.code).toBe('MANUAL_ID_OFF');
  });

  it('direct: the cashier finds them, confirms, and serves them like a scan, no PIN and no administration', async () => {
    const direct = (token = w.gate.token, id = w.d.id) => api().post('/v1/scanner/manual/direct').set(bearer(token)).send({ driver_id: id });
    expect((await w.lookup()).status).toBe(200);
    const r = await direct();
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ status: 'active' });
    const card = await api().post('/v1/scanner/scan').set(bearer(w.gate.token)).send({ qr: r.body.token });
    expect(card.body).toMatchObject({ driver_id: w.d.id, manual: true });
    const g = await w.reward(r.body.token);
    expect(g.status, JSON.stringify(g.body)).toBe(201);
    expect(g.body.granted).toEqual({ points: 50, cash_minor: 20000 });
    // Only for this cashier, only for giving.
    expect((await w.reward(r.body.token, w.gate2.token)).body.code).toBe('MANUAL_ID_EXPIRED');
    expect((await api().post('/v1/scanner/cash-outs').set(bearer(w.gate.token)).send({ client_event_id: uuid(), qr: r.body.token, amount_minor: 100, method: 'cash' })).status).toBeGreaterThanOrEqual(400);
    // Recorded and listed for the administration as direct.
    const list = (await api().get('/v1/admin/identify-requests?method=direct&status=active').set(bearer(w.boss.token))).body;
    expect(list.map((x: any) => x.method)).toEqual(['direct']);
    // Not for an unknown or suspended account.
    expect((await direct(w.gate.token, uuid())).status).toBe(404);
    await api().post(`/v1/admin/drivers/${w.d.id}/suspend`).set(bearer(w.boss.token)).send({ reason: 'اختبار' }).expect(200);
    expect((await direct()).body.code).toBe('DRIVER_NOT_ACTIVE');
  });

  it('direct counts in the daily count with the PIN; above it the administration approves; off means off', async () => {
    const direct = (token = w.gate.token) => api().post('/v1/scanner/manual/direct').set(bearer(token)).send({ driver_id: w.d.id });
    await w.setPin('4826');
    await setSettings({ cooldownMinutes: 0, manualIdentify: { dailyCap: 2 } });
    expect((await direct()).status).toBe(201);
    expect((await w.identify('4826')).status).toBe(201);
    expect((await direct()).body.code).toBe('MANUAL_ID_LIMIT');
    expect((await direct(w.gate2.token)).status).toBe(201); // per cashier
    const t = w.token();
    expect((await w.ask(t, 'وصل للحد اليومي')).status).toBe(201); // the way left
    await setSettings({ cooldownMinutes: 0, manualIdentify: { enabled: false, dailyCap: 2 } });
    expect((await direct(w.gate2.token)).body.code).toBe('MANUAL_ID_OFF');
  });
});
