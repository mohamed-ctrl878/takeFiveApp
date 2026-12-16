// Performance budget for the three apps: the JavaScript + CSS a phone downloads (gzip), after `vite build`.
// Fails when an app grows past its budget, so a heavy library does not slip in unnoticed on slow mobile networks.
//   node scripts/ci/bundle-budget.mjs
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

const BUDGET_KB = { 'web-driver': 220, 'web-scanner': 260, 'web-admin': 260 }; // today: ~155, ~188, ~184 KB
let failed = false;
const rows = [];
for (const [app, budget] of Object.entries(BUDGET_KB)) {
  const dir = `apps/${app}/dist/assets`;
  if (!existsSync(dir)) { console.error(`✘ ${dir} missing: run the build first`); process.exit(1); }
  let total = 0, largest = 0;
  for (const f of readdirSync(dir)) {
    if (!/\.(js|css)$/.test(f)) continue;
    const gz = gzipSync(readFileSync(`${dir}/${f}`)).length;
    total += gz; largest = Math.max(largest, gz);
  }
  const kb = Math.round(total / 1024);
  const ok = kb <= budget;
  failed ||= !ok;
  rows.push({ app, 'gzip KB': kb, 'budget KB': budget, 'largest file KB': Math.round(largest / 1024), result: ok ? 'ok' : 'OVER BUDGET' });
}
console.table(rows);
if (process.env.GITHUB_STEP_SUMMARY) {
  const { appendFileSync } = await import('node:fs');
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Bundle size\n\n| app | gzip KB | budget KB | result |\n|---|---|---|---|\n${rows.map((r) => `| ${r.app} | ${r['gzip KB']} | ${r['budget KB']} | ${r.result} |`).join('\n')}\n`);
}
process.exit(failed ? 1 : 0);
