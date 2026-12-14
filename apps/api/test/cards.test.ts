import { beforeEach, describe, expect, it } from 'vitest';
import { cardLinkMessage } from '@tf/qr-protocol';
import { api, bearer, makeAdmin, makeDriver, makeItem, makeScanner, makeVehicleClass, resetDb, trip, uuid } from './helpers.js';

describe('printed cards', () => {
  let boss: Awaited<ReturnType<typeof makeAdmin>>, gate: Awaited<ReturnType<typeof makeScanner>>;
  let d: Awaited<ReturnType<typeof makeDriver>>, other: Awaited<ReturnType<typeof makeDriver>>;
  beforeEach(async () => {
    await resetDb();
    boss = await makeAdmin(); gate = await makeScanner(boss.token);
    d = await makeDriver(boss.token); other = await makeDriver(boss.token);
  });
  const admin = (path: string, body: object = {}) => api().post(`/v1/admin/${path}`).set(bearer(boss.token)).send(body);
  const cashier = (path: string, body: object, token = gate.token) => api().post(`/v1/scanner/${path}`).set(bearer(token)).send(body);
  const blank = async () => {
    const [k] = (await admin('cards', { count: 1 }).expect(201)).body;
    return (await admin('cards/print', { ids: [k.id] }).expect(200)).body[0] as { id: string; serial: number; code: string };
  };
  const linkSelf = async (who: typeof d, code: string, sig?: string) =>
    api().post('/v1/driver/card').set(bearer(who.token)).send({ code, kid: who.kid, signature: sig ?? await who.sign(cardLinkMessage(code)) });
  const grant = (asset: string, amount: number) =>
    admin(`drivers/${d.id}/grants`, { asset, amount }).set('Idempotency-Key', uuid()).then((r) => expect(r.status).toBeLessThan(300));

  it('works again and again for rewards, kitchen, sales and withdrawals', async () => {
    const k = await blank();
    expect((await cashier('scan', { qr: k.code })).body.code).toBe('CARD_NOT_LINKED');
    expect((await linkSelf(d, k.code)).status).toBe(201);
    for (let i = 0; i < 2; i++) {
      const s = await cashier('scan', { qr: k.code }).expect(200);
      expect(s.body).toMatchObject({ driver_id: d.id, card_serial: k.serial });
    }
    await makeVehicleClass(boss.token, 50, 20000, 'V1');
    const reward = () => cashier('rewards', { client_event_id: uuid(), qr: k.code, outcome: 'POINTS_AND_CASH', ...trip() });
    expect((await reward()).body.granted).toEqual({ points: 50, cash_minor: 20000 });
    expect((await reward()).body.code).toBe('COOLDOWN_ACTIVE');

    const item = await makeItem(boss.token, 10, 1000);
    const cook = await makeScanner(boss.token, 'مطبخ');
    await api().patch(`/v1/admin/staff/${cook.id}`).set(bearer(boss.token)).send({ station: 'kitchen' }).expect(200);
    const sale = { client_event_id: uuid(), qr: k.code, items: [{ item_id: item, qty: 1 }], expected_total: 10 };
    expect((await cashier('kitchen/sales', sale, cook.token)).body.balance_after).toBe(40);
    expect((await cashier('kitchen/sales', sale, cook.token)).status).toBe(200); // a retry charges nothing more

    const order = { client_event_id: uuid(), qr: k.code, pay_asset: 'EGP', items: [{ item_id: item, qty: 1 }] };
    expect((await cashier('orders', order)).body.status).toBe('paid'); // no phone needed
    await cashier('orders', order).expect(200);

    const out = { client_event_id: uuid(), qr: k.code, amount_minor: 6000, method: 'cash' };
    await cashier('cash-outs', out).expect(201);
    await cashier('cash-outs', out).expect(200);
    const w = await api().get('/v1/driver/wallet').set(bearer(d.token));
    expect(w.body).toMatchObject({ points: 40, cash_minor: 13000 });

    const log = (await api().get('/v1/admin/audit-logs?entity_type=withdrawal').set(bearer(boss.token))).body.items;
    expect(log[0].diff.card_serial).toBe(k.serial);
  });

  it('belongs to one account, and an account has one working card', async () => {
    const a = await blank(), b = await blank();
    expect((await linkSelf(d, a.code)).status).toBe(201);
    expect((await linkSelf(d, a.code)).status).toBe(201); // same card, same account
    expect((await linkSelf(other, a.code)).body.code).toBe('CARD_TAKEN');
    expect((await admin(`drivers/${other.id}/card`, { serial: a.serial })).body.code).toBe('CARD_TAKEN');
    expect((await linkSelf(d, b.code)).body.code).toBe('CARD_EXISTS');
    const [x, y] = await Promise.all([linkSelf(other, b.code), admin(`drivers/${d.id}/card`, { serial: b.serial })]);
    expect([x.status, y.status].filter((s) => s === 201)).toHaveLength(1);
  });

  it('once cancelled it is dead for everyone, and a new card can be linked', async () => {
    const k = await blank();
    await linkSelf(d, k.code);
    await api().post(`/v1/driver/card/${k.id}/cancel`).set(bearer(other.token)).send({}).expect(404);
    await api().post(`/v1/driver/card/${k.id}/cancel`).set(bearer(d.token)).send({}).expect(200);
    await grant('EGP', 10000);
    expect((await cashier('scan', { qr: k.code })).body.code).toBe('CARD_CANCELLED');
    expect((await cashier('cash-outs', { client_event_id: uuid(), qr: k.code, amount_minor: 5000, method: 'cash' })).body.code).toBe('CARD_CANCELLED');
    expect((await linkSelf(other, k.code)).body.code).toBe('CARD_CANCELLED');
    expect((await admin('cards/print', { ids: [k.id] })).body.code).toBe('CARD_CANCELLED');
    // admin: make a new card for this account in one step, then cancel it
    const n = (await admin(`drivers/${d.id}/card`).expect(201)).body;
    expect((await api().get('/v1/driver/card').set(bearer(d.token))).body.serial).toBe(n.serial);
    expect((await admin('cards/print', { ids: [n.id] })).body[0].name).toBeTruthy();
    await admin(`cards/${n.id}/cancel`, { reason: 'تالف' }).expect(200);
    expect((await api().get('/v1/driver/card').set(bearer(d.token))).body).toBeNull();
    const log = (await api().get('/v1/admin/audit-logs?entity_type=card').set(bearer(boss.token))).body.items;
    expect(log[0]).toMatchObject({ action: 'card.cancel', target: { id: d.id }, diff: { reason: 'تالف', serial: n.serial } });
  });

  it('refuses made-up codes, wrong signatures, unapproved and suspended accounts', async () => {
    const k = await blank();
    expect((await cashier('scan', { qr: `T5C1.${'A'.repeat(22)}` })).body.code).toBe('CARD_UNKNOWN');
    expect((await linkSelf(d, k.code, await d.sign('x'))).body.code).toBe('QR_SIGNATURE_INVALID');
    const p = await makeDriver(boss.token, undefined, false);
    expect((await admin(`drivers/${p.id}/card`, { serial: k.serial })).body.code).toBe('DRIVER_NOT_ACTIVE');
    expect((await admin(`drivers/${d.id}/card`, { serial: 999999 })).body.code).toBe('CARD_UNKNOWN');
    await linkSelf(d, k.code);
    await admin(`drivers/${d.id}/suspend`, { reason: 'اختبار' }).expect(200);
    expect((await cashier('scan', { qr: k.code })).body.code).toBe('DRIVER_NOT_ACTIVE');
    await api().get('/v1/admin/cards').set(bearer(gate.token)).expect(403);
  });
});
