import { execSync } from 'node:child_process';
import { adminLogin, call } from './lib/api.js';
import { hasState, loadState } from './lib/env.js';

/** After the tests, pass or fail: switch the test vehicle and meal off, then close every test account (E2E_CLEANUP_CMD). */
export default async function globalTeardown() {
  if (hasState()) {
    const s = loadState();
    try {
      const token = Date.now() - s.tokenAt < 12 * 60_000 ? s.token : await adminLogin(s.seed);
      await call(token, 'PATCH', `/v1/admin/vehicle-classes/${s.vehicle.id}`, { active: false });
      await call(token, 'PATCH', `/v1/admin/catalog-items/${s.food.itemId}`, { active: false });
      await call(token, 'PATCH', `/v1/admin/food/kinds/${s.food.kindId}`, { active: false });
      if (s.material) await call(token, 'PATCH', `/v1/admin/stock-materials/${s.material.id}`, { active: false });
    } catch (e) {
      console.warn('[e2e] could not switch the test vehicle/meal off:', String(e));
    }
  }
  const cmd = process.env.E2E_CLEANUP_CMD;
  if (cmd) console.log('[e2e] cleanup:', execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 120_000 }).trim().split('\n').pop());
}
