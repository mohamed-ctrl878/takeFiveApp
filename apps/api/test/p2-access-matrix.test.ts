import { writeFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { app, api, bearer, owner, resetDb, uuid } from './helpers.js';
import { factory } from './factories.js';
import { expectedFor, NAMED, type Who } from './p2-access-rules.js';

/**
 * Phase 2, T2-01: every route of the server × every kind of caller.
 * The routes are read from the running app, so a new route that is missing from p2-access-rules.ts fails here.
 * A caller is "let in" when the answer is anything but 401, or a 403 that says the caller may not be there
 * (a refusal for the data itself, like a bad body or an unknown id, means the door was open).
 */

type Route = { method: string; path: string };

function routesOf(): Route[] {
  const out: Route[] = [];
  const walk = (stack: any[], prefix: string) => {
    for (const layer of stack) {
      if (layer.route) {
        for (const m of Object.keys(layer.route.methods)) if (m !== '_all') out.push({ method: m.toUpperCase(), path: prefix + layer.route.path });
      } else if (layer.name === 'router' && layer.handle?.stack) {
        const src: string = layer.regexp.source;
        const mount = src === '^\\/?(?=\\/|$)' ? '' : src.replace(/^\^/, '').replace('\\/?(?=\\/|$)', '').replace(/\\\//g, '/');
        walk(layer.handle.stack, prefix + mount);
      }
    }
  };
  walk((app as any)._router.stack, '');
  const seen = new Set<string>();
  return out.filter((r) => { const k = `${r.method} ${r.path}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .map((r) => ({ ...r, path: r.path.replace(/\/$/, '') || '/' }));
}

const ROUTES = routesOf();
const key = (r: Route) => `${r.method} ${r.path}`;
const fill = (path: string) => path.replace(/:nonce/g, 'x').replace(/:[a-zA-Z_]+/g, () => uuid());

const AUTH_CODES = new Set(['UNAUTHENTICATED', 'FORBIDDEN', 'DEVICE_REVOKED', 'BRANCH_INACTIVE']);
const letIn = (status: number, body: any) => !(status === 401 || (status === 403 && AUTH_CODES.has(body?.code)));

describe('phase 2: who may call each route', () => {
  let tokens: Record<Who, string | null>;

  beforeAll(async () => {
    await resetDb();
    const f = await factory();
    const tor = await f.branch('طور');
    const manager = await f.manager();
    const branchManager = await f.manager();
    await owner.query(`UPDATE users SET branch_id = $1 WHERE id = $2`, [tor.id, branchManager.id]);
    const gate = await f.cashier('gate');
    const food = await f.cashier('food');
    const drinks = await f.cashier('drinks');
    const driver = await f.driver();
    const pending = await f.driver({ approved: false });
    const companion = await f.companion();
    tokens = {
      anonymous: null, owner: f.boss.token, admin: manager.token, branch_admin: branchManager.token,
      gate: gate.token, food: food.token, drinks: drinks.token,
      driver: driver.token, pending_driver: pending.token, companion: companion.token,
    };
  }, 120_000);

  it('every route of the app has a rule, and every route a rule names still exists', () => {
    const actual = ROUTES.map(key).sort();
    expect({ missing_from_rules: actual.filter((k) => !expectedFor(k)), gone_from_app: NAMED.filter((k) => !actual.includes(k)) })
      .toEqual({ missing_from_rules: [], gone_from_app: [] });
    expect(actual.length).toBeGreaterThan(150);
  });

  it('every caller is let in exactly where the rules say, and kept out everywhere else', async () => {
    const who = Object.keys(tokens) as Who[];
    const observed: Record<string, Who[]> = {};
    const wrong: string[] = [];
    for (const r of ROUTES) {
      const path = fill(r.path);
      const allowed: Who[] = [];
      for (const w of who) {
        const t = tokens[w];
        let q = (api() as any)[r.method.toLowerCase()](path);
        if (t) q = q.set(bearer(t));
        const res = await q.send({});
        if (res.status >= 500 && res.body?.code !== 'PUSH_NOT_CONFIGURED') wrong.push(`${key(r)} as ${w}: server error ${res.status} ${JSON.stringify(res.body)}`);
        if (letIn(res.status, res.body)) allowed.push(w);
      }
      observed[key(r)] = allowed;
      const exp = expectedFor(key(r));
      if (exp && [...exp].sort().join() !== [...allowed].sort().join()) wrong.push(`${key(r)}: expected [${exp.join(', ')}] got [${allowed.join(', ')}]`);
    }
    if (process.env.TF_MATRIX_DUMP) writeFileSync(process.env.TF_MATRIX_DUMP, JSON.stringify(observed, null, 1));
    expect(wrong).toEqual([]);
  }, 600_000);
});
