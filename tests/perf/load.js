// Performance test (k6). Two profiles:
//   PROFILE=ci       load on the throw-away CI stack: up to 30 users for ~1.5 min, strict limits
//   PROFILE=staging  light check on the staging server after each deploy: 5 users for 30 s, read-only
// Env: BASE (admin URL, e.g. https://admin.localhost), TOKEN (admin access token), PROFILE.
// Run:  k6 run -e BASE=... -e TOKEN=... -e PROFILE=ci tests/perf/load.js
import http from 'k6/http';
import { check, group, sleep } from 'k6';

const PROFILE = __ENV.PROFILE || 'ci';
const BASE = (__ENV.BASE || 'https://admin.localhost').replace(/\/+$/, '');
const TOKEN = __ENV.TOKEN || '';
const day = (d) => new Date(Date.now() - d * 86400000).toISOString().slice(0, 10);
const auth = { headers: { Authorization: `Bearer ${TOKEN}` }, tags: { kind: 'admin' } };

const profiles = {
  ci: {
    stages: [{ duration: '20s', target: 10 }, { duration: '40s', target: 30 }, { duration: '20s', target: 30 }, { duration: '10s', target: 0 }],
    p95: 800, p99: 2000,
  },
  staging: { stages: [{ duration: '10s', target: 5 }, { duration: '20s', target: 5 }], p95: 1500, p99: 3000 },
};
const P = profiles[PROFILE];

export const options = {
  scenarios: { browse: { executor: 'ramping-vus', startVUs: 1, stages: P.stages, gracefulRampDown: '5s' } },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
    'http_req_duration{kind:public}': [`p(95)<${P.p95}`, `p(99)<${P.p99}`],
    'http_req_duration{kind:admin}': [`p(95)<${P.p95}`, `p(99)<${P.p99}`],
    'http_req_duration{kind:static}': [`p(95)<${Math.round(P.p95 / 2)}`],
  },
  insecureSkipTLSVerify: PROFILE === 'ci',
  // CI stack: *.localhost is this machine (LOCAL_IP overrides it when k6 itself runs in a container).
  hosts: PROFILE === 'ci' ? Object.fromEntries(['admin', 'driver', 'cashier'].map((h) => [`${h}.localhost`, __ENV.LOCAL_IP || '127.0.0.1'])) : {},
  summaryTrendStats: ['avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

export function setup() {
  if (!TOKEN) throw new Error('TOKEN is required');
  const r = http.get(`${BASE}/v1/admin/reports/summary`, auth);
  if (r.status !== 200) throw new Error(`admin token does not work: ${r.status} ${r.body}`);
}

export default function () {
  group('public', () => {
    const page = http.get(`${BASE}/`, { tags: { kind: 'static' } });
    check(page, { 'app page 200': (r) => r.status === 200 });
    const st = http.get(`${BASE}/v1/setup/status`, { tags: { kind: 'public' } });
    check(st, { 'status 200': (r) => r.status === 200 });
  });
  group('admin', () => {
    const responses = http.batch([
      ['GET', `${BASE}/v1/admin/reports/summary`, null, auth],
      ['GET', `${BASE}/v1/admin/drivers?status=approved`, null, auth],
      ['GET', `${BASE}/v1/admin/reports/flow?from=${day(7)}&to=${day(0)}`, null, auth],
      ['GET', `${BASE}/v1/admin/vehicle-classes`, null, auth],
    ]);
    for (const r of responses) check(r, { 'admin 200': (x) => x.status === 200 });
  });
  sleep(1);
}
