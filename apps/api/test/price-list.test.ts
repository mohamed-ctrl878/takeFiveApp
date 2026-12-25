import { beforeEach, describe, expect, it } from 'vitest';
import { tx } from '../src/db.js';
import { loadPriceList } from '../src/services/price-list.js';
import { api, bearer, makeAdmin, makeDriver, makeItem, makeScanner, resetDb, uuid } from './helpers.js';

const load = () => tx((c) => loadPriceList(c));

describe('tips list of 18/8/2026', () => {
  beforeEach(() => resetDb());

  it('enters vehicles, 20 trip prices and item points; a second run changes nothing', async () => {
    const boss = await makeAdmin();
    const r = await load();
    expect(r.notInList).toEqual([]);
    const get = async (p: string) => (await api().get(`/v1/admin/${p}`).set(bearer(boss.token))).body as any[];
    const vehicles = await get('vehicle-classes');
    expect(vehicles).toHaveLength(10); // 6 vehicles + 3 companion types + the place worker row
    expect(vehicles.find((v) => v.member_type === 'worker')).toMatchObject({ reward_points: 0 }); // the list gives a worker nothing
    expect(new Set(vehicles.filter((v) => v.member_type !== 'worker').map((v) => v.reward_points))).toEqual(new Set([50]));
    const rates = await get('vehicle-rates');
    expect(rates).toHaveLength(20);
    expect(rates.find((x) => x.vehicle === 'أتوبيس سياحي' && x.nationality === 'عرب 48').cash_minor).toBe(50000);
    expect(rates.find((x) => x.vehicle === 'هايس' && x.nationality === 'متعدد الجنسيات').cash_minor).toBe(10000);
    expect((await get('catalog-items')).map((i) => i.price_points).sort((a, b) => a - b)).toEqual([5, 15, 30]);
    expect((await load()).changes).toEqual([]);
  });

  it('updates what exists under a similar name, keeps the rest and reports it', async () => {
    const boss = await makeAdmin();
    const add = (path: string, body: object) => api().post(`/v1/admin/${path}`).set(bearer(boss.token)).send(body).expect(201);
    await add('vehicle-classes', { code: 'MMM', name_ar: 'ميكروباص', reward_points: 90 });
    await add('vehicle-classes', { code: 'HIACE', name_ar: 'هايس', reward_points: 90 });
    await add('vehicle-classes', { code: 'B', name_ar: 'اوتوبيس', reward_points: 50 });
    await add('nationalities', { name_ar: 'ايطالي' });
    await makeItem(boss.token, 20, null, 'سندوتش');
    await makeItem(boss.token, 10, null, 'كوباية شاي');
    await makeItem(boss.token, 12, null, 'مياه غازية');
    const r = await load();
    expect(r.changes).toEqual(expect.arrayContaining(['هايس: 90 ← 50 نقطة', 'سندوتش: 20 ← 30 نقطة', 'كوباية شاي: 10 ← 15 نقطة', 'صنف جديد: مياه 1 لتر (5 نقطة)']));
    expect(r.changes).not.toContain('جنسية جديدة: إيطالي');
    expect(r.changes).toContain('سعر جديد: اوتوبيس + عرب 48 = 500 ج.م'); // not a second bus
    expect(r.notInList).toEqual(['مركبة: ميكروباص (90 نقطة)', 'صنف: مياه غازية (12 نقطة)']);
  });

  it('a Hiace trip pays the listed cash and points that buy exactly one meal', async () => {
    const boss = await makeAdmin();
    await load();
    const s = await makeScanner(boss.token), cook = await makeScanner(boss.token, 'مطبخ');
    await api().patch(`/v1/admin/staff/${cook.id}`).set(bearer(boss.token)).send({ station: 'food' }).expect(200);
    const d = await makeDriver(boss.token);
    const rate = (await api().get('/v1/admin/vehicle-rates').set(bearer(boss.token))).body.find((x: any) => x.vehicle === 'هايس' && x.nationality === 'عرب 48');
    const g = await api().post('/v1/scanner/rewards').set(bearer(s.token)).send({ client_event_id: uuid(), qr: await d.qr(), outcome: 'POINTS_AND_CASH',
      vehicle_class_id: rate.vehicle_class_id, nationality_id: rate.nationality_id });
    expect(g.body.granted).toEqual({ points: 50, cash_minor: 15000 });
    const items = (await api().get('/v1/admin/catalog-items').set(bearer(boss.token))).body.map((i: any) => ({ item_id: i.id, qty: 1 }));
    const sale = await api().post('/v1/scanner/kitchen/sales').set(bearer(cook.token)).send({ client_event_id: uuid(), qr: await d.qr(), items, expected_total: 50 });
    expect(sale.body).toMatchObject({ total: 50, balance_after: 0 });
  });
});
