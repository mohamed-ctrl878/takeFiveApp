import { beforeEach, describe, expect, it } from 'vitest';
import { tx } from '../src/db.js';
import { runDueBonuses } from '../src/services/bonuses.js';
import { api, bearer, makeAdmin, makeCompanion, makeDriver, makeItem, makeNationality, makeRate, makeScanner, makeVehicleClass, owner, resetDb, uuid } from './helpers.js';

/** Drivers a (2 arrivals with a group), b (1), c (none, approved), p (pending); a security companion. */
async function world() {
  await resetDb({ cooldownMinutes: 0 });
  const boss = await makeAdmin();
  const bus = await makeVehicleClass(boss.token, 10, 0, 'BUS');
  const ru = await makeNationality(boss.token, 'روسي');
  await makeRate(boss.token, bus, ru, 1_000);
  const gate = await makeScanner(boss.token, 'البوابة');
  const [a, b, c] = [await makeDriver(boss.token), await makeDriver(boss.token), await makeDriver(boss.token)];
  const p = await makeDriver(boss.token, undefined, false);
  const guard = await makeCompanion(boss.token, 'security');
  const arrive = async (d: typeof a) => {
    const r = await api().post('/v1/scanner/rewards').set(bearer(gate.token)).send({ client_event_id: uuid(), qr: await d.qr(), outcome: 'POINTS_AND_CASH', vehicle_class_id: bus, nationality_id: ru });
    if (r.status !== 201) throw new Error(JSON.stringify(r.body));
  };
  await arrive(a); await arrive(a); await arrive(b);
  const create = (body: object, token = boss.token) => api().post('/v1/admin/bonuses').set(bearer(token)).send(body);
  const wallet = async (d: { token: string }) => (await api().get('/v1/driver/wallet').set(bearer(d.token))).body;
  // What each person got from bonuses (the visits gave 10 points / 10 EGP each).
  const got = async (d: { id: string }) => Number((await owner.query(`SELECT COALESCE(sum(amount), 0) AS s FROM bonus_payouts WHERE driver_id = $1`, [d.id])).rows[0].s);
  return { boss, gate, a, b, c, p, guard, arrive, create, wallet, got };
}
type W = Awaited<ReturnType<typeof world>>;
const due = () => tx((c) => runDueBonuses(c));
const reconcile = async (w: W) => expect((await api().post('/v1/admin/reconcile').set(bearer(w.boss.token))).body).toEqual({ ok: true, violations: [] });

describe('bonuses from the administration', () => {
  let w: W;
  beforeEach(async () => { w = await world(); });

  it('once, to one person, now: paid at once, the person is told, and the bonus ends', async () => {
    const r = await w.create({ title: 'سائق الشهر', asset: 'EGP', amount: 250_00, target: 'list', driver_ids: [w.c.id] });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ status: 'ended', next_run_at: null, runs: 1, driver_names: [expect.any(String)] });
    expect(Number(r.body.paid_total)).toBe(250_00);
    expect(await w.wallet(w.c)).toMatchObject({ points: 0, cash_minor: 250_00 });
    const [n] = (await api().get('/v1/driver/notifications').set(bearer(w.c.token))).body;
    expect(n).toMatchObject({ kind: 'grant', title: 'مكافأة: سائق الشهر', body: 'تمت إضافة 250.00 ج.م إلى رصيدك' });
    const tx0 = (await api().get('/v1/driver/transactions').set(bearer(w.c.token))).body.items[0];
    expect(tx0).toMatchObject({ source_type: 'bonus', asset: 'EGP' });
    expect(await due()).toBe(0); // nothing left to pay
    expect(await w.got(w.c)).toBe(250_00);
    await reconcile(w);
  });

  it('all drivers: approved drivers only; cash never to companions; points to chosen account types', async () => {
    await w.create({ title: 'عيد', asset: 'EGP', amount: 50_00, target: 'drivers' }).expect(201);
    expect([await w.got(w.a), await w.got(w.b), await w.got(w.c), await w.got(w.p), await w.got(w.guard)]).toEqual([50_00, 50_00, 50_00, 0, 0]);
    await w.create({ title: 'أمن', asset: 'POINTS', amount: 7, target: 'types', member_types: ['security'] }).expect(201);
    expect(await w.got(w.guard)).toBe(7);
    // Cash to companions is refused when it is made.
    const bad = await w.create({ title: 'خطأ', asset: 'EGP', amount: 1, target: 'types', member_types: ['driver', 'security'] });
    expect(bad.status).toBe(400);
    expect(bad.body.field ?? bad.body.code).toBeTruthy();
  });

  it('the top of the group ranking this month', async () => {
    const r = await w.create({ title: 'الأول', asset: 'POINTS', amount: 100, target: 'top', top_n: 1 });
    expect(r.body.last_run.recipients).toBe(1);
    expect(await w.got(w.a)).toBe(100);
    await w.create({ title: 'الأوائل', asset: 'POINTS', amount: 5, target: 'top', top_n: 10 }).expect(201);
    // Only those with a group arrival are ranked: c has none.
    expect([await w.got(w.a), await w.got(w.b), await w.got(w.c)]).toEqual([105, 5, 0]);
  });

  it('repeating: paid now and then every period, once per due time; missed times are not paid twice', async () => {
    const r = await w.create({ title: 'يومي', asset: 'POINTS', amount: 3, target: 'list', driver_ids: [w.b.id], every_n: 1, every_unit: 'day' });
    expect(r.body.status).toBe('active');
    const next = new Date(r.body.next_run_at).getTime();
    expect(next - new Date(r.body.starts_at).getTime()).toBe(24 * 3600_000);
    expect(await w.got(w.b)).toBe(3);
    expect(await due()).toBe(0);

    // The next day comes: paid once more.
    await owner.query(`UPDATE bonuses SET next_run_at = now() - interval '1 minute' WHERE id = $1`, [r.body.id]);
    expect(await due()).toBe(1);
    expect(await due()).toBe(0);
    expect(await w.got(w.b)).toBe(6);

    // The worker was down three days: one payment, then the next time is in the future.
    await owner.query(`UPDATE bonuses SET next_run_at = now() - interval '3 days 1 minute' WHERE id = $1`, [r.body.id]);
    expect(await due()).toBe(1);
    expect(await w.got(w.b)).toBe(9);
    const after = (await owner.query(`SELECT next_run_at FROM bonuses WHERE id = $1`, [r.body.id])).rows[0].next_run_at;
    expect(new Date(after).getTime()).toBeGreaterThan(Date.now());
    const runs = (await api().get(`/v1/admin/bonuses/${r.body.id}/runs`).set(bearer(w.boss.token))).body;
    expect(runs).toHaveLength(3);
    expect(runs[0].people.map((x: any) => x.driver_id)).toEqual([w.b.id]);
    await reconcile(w);
  });

  it('repeating, only for those who came in the period', async () => {
    await w.create({ title: 'للزائرين', asset: 'POINTS', amount: 2, target: 'drivers', only_visited: true, every_n: 1, every_unit: 'week' }).expect(201);
    expect([await w.got(w.a), await w.got(w.b), await w.got(w.c)]).toEqual([2, 2, 0]);
    // Only a repeating bonus can depend on visits.
    expect((await w.create({ title: 'خطأ', asset: 'POINTS', amount: 1, target: 'drivers', only_visited: true })).status).toBe(400);
  });

  it('starts later: nothing until its time; ends: no payment after the end', async () => {
    const later = new Date(Date.now() + 3600_000);
    const r = await w.create({ title: 'لاحقاً', asset: 'POINTS', amount: 4, target: 'list', driver_ids: [w.a.id], every_n: 1, every_unit: 'day', starts_at: later, ends_at: new Date(later.getTime() + 3600_000) });
    expect(r.body).toMatchObject({ status: 'active', runs: 0 });
    expect(await w.got(w.a)).toBe(0);
    await owner.query(`UPDATE bonuses SET next_run_at = now() - interval '1 minute', ends_at = now() + interval '1 hour' WHERE id = $1`, [r.body.id]);
    expect(await due()).toBe(1);
    expect(await w.got(w.a)).toBe(4);
    expect((await owner.query(`SELECT status, next_run_at FROM bonuses WHERE id = $1`, [r.body.id])).rows[0]).toEqual({ status: 'ended', next_run_at: null });
  });

  it('food: N of a kind per person, valid for its own time, received at the counter like the meal', async () => {
    const hot = (await api().post('/v1/admin/food/kinds').set(bearer(w.boss.token)).send({ code: 'HOT', name_ar: 'مشروب ساخن', extra_max: 0, sort: 1 }).expect(201)).body.id;
    const tea = await makeItem(w.boss.token, 10, null, 'شاي');
    await api().patch(`/v1/admin/catalog-items/${tea}`).set(bearer(w.boss.token)).send({ food_kind_id: hot }).expect(200);
    const r = await w.create({ title: 'شاي الجمعة', asset: 'FOOD', amount: 2, food_kind_id: hot, food_valid_hours: 168, target: 'list', driver_ids: [w.c.id] });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ asset: 'FOOD', food_kind_name: 'مشروب ساخن', food_valid_hours: 168, runs: 1 });

    const food = (await api().get('/v1/driver/food').set(bearer(w.c.token))).body.wallet;
    const k = food.kinds.find((x: any) => x.id === hot);
    expect(k.available).toBe(2);
    const left = new Date(k.expires_at).getTime() - Date.now();
    expect(left).toBeGreaterThan(167 * 3600_000);
    const [n] = (await api().get('/v1/driver/notifications').set(bearer(w.c.token))).body;
    expect(n).toMatchObject({ kind: 'food', title: 'مكافأة: شاي الجمعة' });
    expect(n.body).toContain('مشروب ساخن × 2');
    expect((await api().get('/v1/driver/food/history').set(bearer(w.c.token))).body[0]).toMatchObject({ qty: 2, reason: 'bonus' });
    // No money moved: the ledger is untouched by a food bonus.
    expect(await w.wallet(w.c)).toMatchObject({ points: 0, cash_minor: 0 });

    // The kitchen sees it and gives it with the person's code.
    {
      const cook = await makeScanner(w.boss.token, 'المطبخ');
      await api().patch(`/v1/admin/staff/${cook.id}`).set(bearer(w.boss.token)).send({ station: 'food' }).expect(200);
      const qr = await w.c.qr();
      const scan = await api().post('/v1/scanner/kitchen/scan').set(bearer(cook.token)).send({ qr }).expect(200);
      expect(scan.body.wallet.kinds.find((x: any) => x.id === hot).available).toBe(2);
      await api().post('/v1/scanner/kitchen/redeem').set(bearer(cook.token)).send({ client_event_id: uuid(), qr, lines: [{ item_id: tea, qty: 1 }] }).expect(201);
      expect((await api().get('/v1/driver/food').set(bearer(w.c.token))).body.wallet.kinds.find((x: any) => x.id === hot).available).toBe(1);
    }

    // Place workers may get food (only food); a food bonus needs its kind and a sane count.
    expect((await w.create({ title: 'عمال', asset: 'FOOD', amount: 1, food_kind_id: hot, food_valid_hours: 24, target: 'types', member_types: ['worker'] })).status).toBe(201);
    expect((await w.create({ title: 'عمال', asset: 'POINTS', amount: 1, target: 'types', member_types: ['worker'] })).status).toBe(400);
    expect((await w.create({ title: 'بلا صنف', asset: 'FOOD', amount: 1, food_valid_hours: 24, target: 'drivers' })).status).toBe(400);
    expect((await w.create({ title: 'كثير', asset: 'FOOD', amount: 101, food_kind_id: hot, food_valid_hours: 24, target: 'drivers' })).status).toBe(400);
    expect((await w.create({ title: 'نقاط بصنف', asset: 'POINTS', amount: 1, food_kind_id: hot, target: 'drivers' })).status).toBe(400);
    await reconcile(w);
  });

  it('pause, resume and end; only the owner makes or stops them; the preview counts who would get it', async () => {
    const r = await w.create({ title: 'أسبوعي', asset: 'POINTS', amount: 1, target: 'drivers', every_n: 1, every_unit: 'week' });
    const id = r.body.id;
    const act = (a: string, token = w.boss.token) => api().post(`/v1/admin/bonuses/${id}/${a}`).set(bearer(token)).send({});
    expect((await act('pause')).body.status).toBe('paused');
    await owner.query(`UPDATE bonuses SET next_run_at = now() - interval '1 day' WHERE id = $1`, [id]);
    expect(await due()).toBe(0); // paused: not paid
    const resumed = (await act('resume')).body;
    expect(resumed.status).toBe('active');
    expect(new Date(resumed.next_run_at).getTime()).toBeGreaterThan(Date.now()); // the paused time is not paid
    expect((await act('end')).body).toMatchObject({ status: 'ended', next_run_at: null });
    expect((await act('resume')).status).toBe(409);

    const manager = await makeAdmin('admin');
    expect((await w.create({ title: 'مدير', asset: 'POINTS', amount: 1, target: 'drivers' }, manager.token)).status).toBe(403);
    expect((await act('pause', manager.token)).status).toBe(403);
    expect((await api().get('/v1/admin/bonuses').set(bearer(manager.token))).body).toHaveLength(1);

    const pre = await api().post('/v1/admin/bonuses/preview').set(bearer(manager.token)).send({ title: 'معاينة', asset: 'EGP', amount: 10_00, target: 'drivers' });
    expect(pre.body).toMatchObject({ recipients: 3, total: 30_00 });
    const log = (await api().get('/v1/admin/audit-logs?entity_type=bonus').set(bearer(w.boss.token))).body.items.map((l: any) => l.action);
    expect(log).toEqual(expect.arrayContaining(['bonus.create', 'bonus.run', 'bonus.pause', 'bonus.resume', 'bonus.end']));
  });
});
