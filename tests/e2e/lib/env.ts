import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Where the three apps run. CI: the freshly built images on this runner; staging: the server. */
export const URLS = {
  driver: need('E2E_DRIVER_URL'),
  cashier: need('E2E_CASHIER_URL'),
  admin: need('E2E_ADMIN_URL'),
};
/** "ci" (throw-away stack on the GitHub runner) or "staging" (the real server). */
export const TARGET = process.env.E2E_TARGET ?? 'ci';

function need(name: string): string {
  const v = process.env[name]?.replace(/\/+$/, '');
  if (!v) throw new Error(`Missing ${name} (see tests/e2e/README.md)`);
  return v;
}

export interface Seed { run: string; role: 'owner' | 'admin'; email: string; password: string; totp_secret: string; test_phone_prefix: string }
export interface Cashier { name: string; phone: string; password: string; pair: string; id: string; deviceId: string }
export interface RunState {
  seed: Seed;
  token: string;
  tokenAt: number;
  vehicle: { id: string; name: string };
  food: { kindId: string; kindName: string; itemId: string; itemName: string };
  /** A counted material of the food counter, for the materials report. */
  material: { id: string; name: string };
  gate: Cashier;
  kitchen: Cashier;
  driver: { phone: string; name: string; plate: string; license: string };
  /**
   * What the driver app may show, as the target had it at the start (Settings → what the driver sees). Staging keeps
   * the owner's choice and the test admin there may not change it, so checks of a hidden part expect it hidden.
   */
  view: { points: boolean; cash: boolean; food: boolean; rank: boolean; rankList: boolean };
}

const STATE = join(dirname(fileURLToPath(import.meta.url)), '..', '.state', 'run.json');
export function saveState(s: RunState) {
  if (!existsSync(dirname(STATE))) mkdirSync(dirname(STATE), { recursive: true });
  writeFileSync(STATE, JSON.stringify(s, null, 2));
}
export function loadState(): RunState {
  return JSON.parse(readFileSync(STATE, 'utf8'));
}
export const hasState = () => existsSync(STATE);
