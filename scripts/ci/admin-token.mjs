// Prints an access token for a fresh test admin: runs the seed command (SEED_CMD), then signs in with the
// authenticator code. Used by the performance test.   SEED_CMD="..." ADMIN_URL=https://... node scripts/ci/admin-token.mjs
import { execSync } from 'node:child_process';
import { createHmac } from 'node:crypto';

const out = execSync(process.env.SEED_CMD, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
const seed = JSON.parse(out.trim().split(/\r?\n/).filter((l) => l.trim().startsWith('{')).pop());
const totp = (secret) => {
  const a = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = 0, v = 0; const key = [];
  for (const ch of secret) { v = (v << 5) | a.indexOf(ch); bits += 5; if (bits >= 8) { key.push((v >>> (bits - 8)) & 255); bits -= 8; } }
  const m = Buffer.alloc(8); m.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const h = createHmac('sha1', Buffer.from(key)).update(m).digest(); const o = h[19] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0');
};
if (Date.now() % 30000 > 28000) await new Promise((r) => setTimeout(r, 2500));
const r = await fetch(`${process.env.ADMIN_URL.replace(/\/+$/, '')}/v1/auth/staff/login`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ login: seed.email, password: seed.password, totp: totp(seed.totp_secret) }),
});
if (!r.ok) { console.error(`login failed: ${r.status} ${await r.text()}`); process.exit(1); }
process.stdout.write((await r.json()).access_token);
