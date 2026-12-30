import {
  api, bearer, makeAdmin, makeCompanion, makeDriver, makeItem, makeScanner, makeVehicleClass, otp, trip, uuid,
} from './helpers.js';

/**
 * Shared builders for the test campaign (T0-02): one line per thing a test needs, so each test says only what matters to it.
 * Every builder goes through the real API, as the apps do. Start a test with `const f = await factory()` after resetDb().
 */
export type Station = 'gate' | 'food' | 'drinks';
type Who = { token: string };

export async function factory() {
  const boss = await makeAdmin();
  const B = bearer(boss.token);
  const must = async (r: any, status = 201) => {
    if (r.status !== status) throw new Error(`${r.req?.method} ${r.req?.path} → ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  };

  const f = {
    boss, B, must,
    /** The main branch (made by the migrations). */
    mainBranch: async () => (await api().get('/v1/admin/branches').set(B)).body[0] as { id: string; name_ar: string },
    branch: async (name_ar = `فرع ${uuid().slice(0, 4)}`, settings?: object) => {
      const b = await must(await api().post('/v1/admin/branches').set(B).send({ name_ar }));
      if (settings) await f.branchSettings(b.id, settings);
      return b as { id: string; name_ar: string };
    },
    branchSettings: async (branchId: string, settings: object) => must(await api().put(`/v1/admin/branches/${branchId}/settings`).set(B).send({ settings }), 200),
    settings: async (settings: object) => must(await api().patch('/v1/admin/settings').set(B).send({ settings }), 200),

    /** A vehicle with its points and, when cash is given, a nationality priced for it. */
    vehicle: async (points = 30, cash = 100_00, code = `V${uuid().slice(0, 6).toUpperCase()}`) => {
      const id = await makeVehicleClass(boss.token, points, cash, code);
      return { id, nationalityId: trip().nationality_id };
    },
    /** A cashier at a station (and branch). */
    cashier: async (station: Station = 'gate', branchId?: string, name = `كاشير ${station}`) => {
      const c = await makeScanner(boss.token, name, branchId);
      if (station !== 'gate') await must(await api().patch(`/v1/admin/staff/${c.id}`).set(B).send({ station }), 200);
      return c;
    },
    manager: () => makeAdmin('admin'),
    /** An approved driver, with points and cash added by the administration when asked. */
    driver: async (opts: { points?: number; cashMinor?: number; approved?: boolean } = {}) => {
      const d = await makeDriver(boss.token, undefined, opts.approved ?? true);
      if (opts.points) await must(await api().post(`/v1/admin/drivers/${d.id}/grants`).set(B).set('Idempotency-Key', uuid()).send({ asset: 'POINTS', amount: opts.points }));
      if (opts.cashMinor) await must(await api().post(`/v1/admin/drivers/${d.id}/grants`).set(B).set('Idempotency-Key', uuid()).send({ asset: 'EGP', amount: opts.cashMinor }));
      return d;
    },
    companion: (type: 'security' | 'photographer' | 'trip_leader' = 'security') => makeCompanion(boss.token, type),

    /** A meal kind handed out at a counter, with one item linked to it. */
    foodKind: async (name_ar = 'مشروب ساخن', station: 'food' | 'drinks' = 'drinks', extra_max = 0) => {
      const code = `K${uuid().slice(0, 6).toUpperCase()}`;
      const id = (await must(await api().post('/v1/admin/food/kinds').set(B).send({ code, name_ar, station, extra_max, sort: 1 }))).id as string;
      const itemId = await makeItem(boss.token, 10, null, name_ar);
      await must(await api().patch(`/v1/admin/catalog-items/${itemId}`).set(B).send({ food_kind_id: id }), 200);
      return { id, itemId };
    },
    item: (name = 'مياه', points: number | null = 10, cashMinor: number | null = null) => makeItem(boss.token, points, cashMinor, name),
    meal: async (vehicleId: string, items: { food_kind_id: string; qty: number }[]) =>
      must(await api().put(`/v1/admin/vehicle-classes/${vehicleId}/food`).set(B).send({ items }), 200),
    material: async (name_ar: string, station: 'food' | 'drinks' = 'drinks', measure: 'weight' | 'count' = 'weight') =>
      (await must(await api().post('/v1/admin/stock-materials').set(B).send({ name_ar, station, measure, ...(measure === 'count' ? { unit_ar: 'قطعة' } : {}) }))).id as string,
    recipe: async (itemId: string, lines: { material_id: string; qty: number }[]) =>
      must(await api().put(`/v1/admin/catalog-items/${itemId}/recipe`).set(B).send({ lines }), 200),

    // ── What happens ──
    /** A gate reward; `body` is the request's own fields (outcome, nationality_id, extra, reduce, manual, cash_out...). */
    reward: async (gate: Who, d: { qr: () => Promise<string> }, body: object) =>
      api().post('/v1/scanner/rewards').set(bearer(gate.token)).send({ client_event_id: uuid(), qr: await d.qr(), ...body }),
    scan: async (gate: Who, d: { qr: () => Promise<string> }) => api().post('/v1/scanner/scan').set(bearer(gate.token)).send({ qr: await d.qr() }),
    redeem: async (counter: Who, d: { qr: () => Promise<string> }, lines: { item_id: string; qty: number }[]) =>
      api().post('/v1/scanner/kitchen/redeem').set(bearer(counter.token)).send({ client_event_id: uuid(), qr: await d.qr(), lines }),
    report: async (who: Who, body: object) => api().post('/v1/scanner/reports').set(bearer(who.token)).send({ client_key: uuid(), ...body }),
    approveReport: async (id: string) => must(await api().post(`/v1/admin/staff-reports/${id}/approve`).set(B).send({}), 200),
    gift: async (body: object) => must(await api().post('/v1/admin/bonuses').set(B).send({ title: 'هدية', target: 'list', ...body })),
    withdraw: async (d: { token: string; phone: string }, amount_minor: number, method = 'instapay', destination = 'driver@instapay') =>
      api().post('/v1/driver/withdrawals').set(bearer(d.token)).set('Idempotency-Key', uuid())
        .send({ amount_minor, method, destination, otp: await otp(d.phone, 'withdrawal') }),

    // ── What it shows ──
    wallet: async (d: Who) => (await api().get('/v1/driver/wallet').set(bearer(d.token))).body as { points: number; cash_minor: number },
    food: async (d: Who) => (await api().get('/v1/driver/food').set(bearer(d.token))).body.wallet,
    reconcile: async () => (await api().post('/v1/admin/reconcile').set(B)).body as { ok: boolean; violations: unknown[] },
  };
  return f;
}
export type Factory = Awaited<ReturnType<typeof factory>>;
