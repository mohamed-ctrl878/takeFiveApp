import { createHmac } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns';
import { Agent, request } from 'undici';
import { TARGET, URLS, type Seed } from './env.js';

/**
 * HTTP for the tests. *.localhost (the CI stack) always means this machine, even where the system resolver does not
 * know it (Windows). Caddy's local certificate is accepted only for the CI target; staging needs a real certificate.
 */
const agent = new Agent({
  connect: {
    rejectUnauthorized: TARGET !== 'ci',
    lookup: (host, opts, cb) => (host.endsWith('.localhost') ? (opts as any).all ? cb(null, [{ address: '127.0.0.1', family: 4 }] as any, 4) : cb(null, '127.0.0.1', 4) : dnsLookup(host, opts, cb)),
  },
});

export interface HttpResult { status: number; headers: Record<string, string | undefined>; text: string; json: () => any }
export async function http(url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<HttpResult> {
  const r = await request(url, { method: (init.method ?? 'GET') as any, headers: init.headers, body: init.body, dispatcher: agent, maxRedirections: 0 });
  const text = await r.body.text();
  const headers: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(r.headers)) headers[k] = Array.isArray(v) ? v.join(', ') : v;
  return { status: r.statusCode, headers, text, json: () => JSON.parse(text) };
}

/** RFC 6238 code from a base32 secret, as the authenticator app shows it. */
export function totp(secret: string, at = Date.now()): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, value = 0; const bytes: number[] = [];
  for (const ch of secret.replace(/=+$/, '').toUpperCase()) {
    value = (value << 5) | alphabet.indexOf(ch); bits += 5;
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const h = createHmac('sha1', Buffer.from(bytes)).update(counter).digest();
  const o = h[19]! & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** The API through the admin host (Caddy proxies /v1), exactly as the admin console calls it. */
export async function call<T = any>(token: string | null, method: string, path: string, body?: unknown): Promise<T> {
  const r = await http(URLS.admin + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let j: unknown = null; try { j = r.json(); } catch { /* not JSON */ }
  if (r.status >= 400) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(j ?? r.text.slice(0, 300))}`);
  return j as T;
}

export async function adminLogin(seed: Seed): Promise<string> {
  // A code is valid for 30 s; avoid the last 2 s of a window so it does not expire on the way.
  if (Date.now() % 30_000 > 28_000) await new Promise((r) => setTimeout(r, 2_500));
  const r = await call<{ access_token: string }>(null, 'POST', '/v1/auth/staff/login', { login: seed.email, password: seed.password, totp: totp(seed.totp_secret) });
  return r.access_token;
}

/** A local Egyptian number (01xxxxxxxxx) under the server's test prefix (+2010999 → 010999xxxxx). */
export function testPhone(prefix: string): string {
  if (!prefix.startsWith('+20')) throw new Error(`TEST_PHONE_PREFIX ${prefix} must be an Egyptian +20 prefix`);
  const local = '0' + prefix.slice(3);
  let digits = '';
  while (local.length + digits.length < 11) digits += Math.floor(Math.random() * 10);
  return local + digits;
}

/** The last JSON object a command printed (docker compose may print other lines first). */
export function lastJson<T>(out: string): T {
  const line = out.trim().split(/\r?\n/).reverse().find((l) => l.trim().startsWith('{'));
  if (!line) throw new Error(`No JSON in output:\n${out}`);
  return JSON.parse(line) as T;
}
