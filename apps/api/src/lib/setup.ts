import { randomInt } from 'node:crypto';
import { pool, type Db } from '../db.js';

type Queryable = Db | typeof pool;

/**
 * First-run owner setup. While no owner exists, the API prints a one-time setup code in its terminal; the admin
 * console asks for it, so only someone with access to the server (not whoever opens the page first) can become owner.
 * SETUP_CODE in the environment overrides the random code (headless deployments).
 */
let setupCode: string | null = null;

export async function ownerExists(db: Queryable = pool): Promise<boolean> {
  return ((await db.query(`SELECT 1 FROM users WHERE role = 'owner' LIMIT 1`)).rowCount ?? 0) > 0;
}

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => Array.from({ length: 3 }, () => Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')).join('-');

/** Ensures a code exists while there is no owner and (re)prints it, so it is never lost in scrolled-away logs. */
export async function prepareSetup(print = true): Promise<void> {
  if (await ownerExists()) { setupCode = null; return; }
  setupCode ??= process.env.SETUP_CODE?.trim() || newCode();
  if (print) {
    const line = '═'.repeat(58);
    process.stdout.write(`\n╔${line}╗\n║  FIRST-RUN SETUP: no owner account yet.${' '.repeat(18)}║\n║  Open the admin console and enter this setup code:${' '.repeat(7)}║\n║      ${setupCode}${' '.repeat(52 - setupCode.length)}║\n╚${line}╝\n\n`);
  }
}

export const getSetupCode = () => setupCode;
export const clearSetupCode = () => { setupCode = null; };
/** Tests only. */
export const setSetupCodeForTests = (c: string | null) => { setupCode = c; };
