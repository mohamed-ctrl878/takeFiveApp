import { execSync } from 'node:child_process';
import { adminLogin, call, lastJson, testPhone } from './lib/api.js';
import { saveState, TARGET, type Cashier, type Seed } from './lib/env.js';

/**
 * Before the browser tests: a fresh test admin (E2E_SEED_CMD runs `e2e-seed` on the target), then everything the
 * journey needs, made through the admin API: a test vehicle with a one-item meal, a material, a gate and a food cashier with
 * their devices, and the phone number the test driver will sign up with. All of it is marked E2E and closed afterwards.
 */
export default async function globalSetup() {
  const cmd = process.env.E2E_SEED_CMD;
  if (!cmd) throw new Error('Missing E2E_SEED_CMD (the command that prints the test admin as JSON)');
  const seed = lastJson<Seed>(execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 180_000 }));
  console.log(`[e2e] target=${TARGET} run=${seed.run} role=${seed.role}`);
  const token = await adminLogin(seed);
  const t = <T = any>(m: string, p: string, b?: unknown) => call<T>(token, m, p, b);

  // One food kind and one kitchen item for it (reused between runs, switched off at the end).
  const food = await t<{ kinds: any[] }>('GET', '/v1/admin/food');
  let kind = food.kinds.find((k) => k.code === 'E2E_MEAL');
  kind = kind
    ? await t('PATCH', `/v1/admin/food/kinds/${kind.id}`, { active: true, extra_max: 1 })
    : await t('POST', '/v1/admin/food/kinds', { code: 'E2E_MEAL', name_ar: 'وجبة اختبار', sort: 900, extra_max: 1 });
  const itemName = 'صنف اختبار E2E';
  let item = (await t<any[]>('GET', '/v1/admin/catalog-items')).find((i) => i.name_ar === itemName);
  item = item
    ? await t('PATCH', `/v1/admin/catalog-items/${item.id}`, { active: true, food_kind_id: kind.id })
    : await t('POST', '/v1/admin/catalog-items', { name_ar: itemName, category: 'E2E', price_cash_minor: 100, food_kind_id: kind.id });

  const vehicleName = 'مركبة اختبار E2E';
  let vc = (await t<any[]>('GET', '/v1/admin/vehicle-classes')).find((v) => v.code === 'E2E_VAN');
  vc = vc
    ? await t('PATCH', `/v1/admin/vehicle-classes/${vc.id}`, { active: true, name_ar: vehicleName, reward_points: 10 })
    : await t('POST', '/v1/admin/vehicle-classes', { code: 'E2E_VAN', name_ar: vehicleName, reward_points: 10 });
  await t('PUT', `/v1/admin/vehicle-classes/${vc.id}/food`, { items: [{ food_kind_id: kind.id, qty: 1 }] });

  const materialName = 'خامة اختبار E2E';
  let material = (await t<any[]>('GET', '/v1/admin/stock-materials')).find((m) => m.name_ar === materialName && m.station === 'food');
  material = material
    ? await t('PATCH', `/v1/admin/stock-materials/${material.id}`, { active: true })
    : await t('POST', '/v1/admin/stock-materials', { name_ar: materialName, station: 'food', measure: 'count', unit_ar: 'علبة', sort: 900 });

  const cashier = async (station: 'gate' | 'food'): Promise<Cashier> => {
    const password = `e2e-${seed.run}-${station}`;
    const name = `E2E ${station === 'gate' ? 'كاشير بوابة' : 'كاشير مطبخ'} ${seed.run}`;
    for (let attempt = 0; ; attempt++) {
      const phone = testPhone(seed.test_phone_prefix);
      try {
        const s = await t('POST', '/v1/admin/staff', { name, role: 'scanner', station, phone, password });
        const d = await t('POST', '/v1/admin/scanner-devices', { name: `E2E ${station} ${seed.run}`, staff_ids: [s.id] });
        return { name, phone, password, id: s.id, deviceId: d.id, pair: `tf-device:v1:${d.id}:${d.device_secret}` };
      } catch (e) {
        if (attempt < 3 && /DUPLICATE/.test(String(e))) continue; // the random number was taken
        throw e;
      }
    }
  };

  const view = (await t<{ settings: { driverView?: Partial<Record<'points' | 'cash' | 'food' | 'rank' | 'rankList', boolean>> } }>('GET', '/v1/admin/settings')).settings.driverView ?? {};
  const shown = { points: true, cash: true, food: true, rank: true, rankList: true, ...view };
  const hidden = Object.entries(shown).filter(([, on]) => !on).map(([k]) => k);
  if (hidden.length) console.log(`[e2e] the driver app hides: ${hidden.join(', ')} (checks of those expect them hidden)`);

  saveState({
    seed, token, tokenAt: Date.now(), view: shown,
    vehicle: { id: vc.id, name: vehicleName },
    food: { kindId: kind.id, kindName: 'وجبة اختبار', itemId: item.id, itemName },
    gate: await cashier('gate'),
    kitchen: await cashier('food'),
    material: { id: material.id, name: materialName },
    driver: { phone: testPhone(seed.test_phone_prefix), name: `سائق اختبار آلي ${seed.run}`, plate: `E2E ${seed.run.slice(0, 4)}`, license: `E2E${seed.run}` },
  });
}
