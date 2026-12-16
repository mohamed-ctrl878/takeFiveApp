import { expect, test } from '@playwright/test';
import { http } from '../lib/api.js';
import { TARGET, URLS } from '../lib/env.js';

/**
 * Read-only checks, safe on any server: the three apps and the API answer, are installable (manifest, service worker),
 * and send the security and cache headers they should. Non-functional: security headers, HTTPS, caching.
 */
const apps = Object.entries(URLS) as [keyof typeof URLS, string][];

for (const [name, url] of apps) {
  test(`${name}: the app loads in Arabic, right to left, and is installable`, async () => {
    const r = await http(url + '/');
    expect(r.status).toBe(200);
    const html = r.text;
    expect(html).toMatch(/<html[^>]*lang="ar"/);
    expect(html).toMatch(/<html[^>]*dir="rtl"/);
    const manifest = html.match(/<link[^>]+rel="manifest"[^>]+href="([^"]+)"/)?.[1];
    expect(manifest, 'manifest link').toBeTruthy();
    expect((await http(new URL(manifest!, url + '/').href)).status).toBe(200);
    expect((await http(url + '/sw.js')).status).toBe(200);
  });

  test(`${name}: security headers`, async () => {
    const h = (await http(url + '/')).headers;
    expect(h['x-content-type-options']).toBe('nosniff');
    expect(h['x-frame-options']).toBe('DENY');
    expect(h['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(h['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(h['server'], 'server header hidden').toBeUndefined();
    if (url.startsWith('https://')) expect(h['strict-transport-security']).toContain('max-age=');
    // index.html must always be revalidated, so an update reaches phones at once
    expect(h['cache-control']).toBe('no-cache');
  });

  test(`${name}: the API answers through this host`, async () => {
    const r = await http(url + '/v1/setup/status');
    expect(r.status).toBe(200);
    expect(r.json()).toEqual({ needs_setup: false });
  });
}

test('hashed build files are cached for a year; app routes fall back to the app', async () => {
  const html = (await http(URLS.admin + '/')).text;
  const asset = html.match(/(?:src|href)="(\/assets\/[^"]+\.js)"/)?.[1];
  expect(asset).toBeTruthy();
  const a = await http(URLS.admin + asset);
  expect(a.status).toBe(200);
  expect(a.headers['cache-control']).toContain('immutable');
  const deep = await http(URLS.admin + '/drivers?status=all');
  expect(deep.status).toBe(200);
  expect(deep.text).toContain('<div id="root">');
  expect((await http(URLS.admin + '/assets/does-not-exist.js')).status).toBe(404);
});

test('API: protected routes need a login, unknown routes are 404, errors never leak internals', async () => {
  const anon = await http(URLS.admin + '/v1/admin/reports/summary');
  expect(anon.status).toBe(401);
  const bad = await http(URLS.admin + '/v1/admin/reports/summary', { headers: { authorization: 'Bearer not-a-token' } });
  expect(bad.status).toBe(401);
  const missing = await http(URLS.admin + '/v1/nothing-here');
  expect(missing.status).toBe(404);
  expect(missing.headers['content-type']).toContain('application/problem+json');
  const broken = await http(URLS.admin + '/v1/auth/staff/login', { method: 'POST', body: '{"login":', headers: { 'content-type': 'application/json' } });
  expect(broken.status).toBeGreaterThanOrEqual(400);
  expect(broken.status).toBeLessThan(500);
  expect(broken.text).not.toMatch(/at \w+ \(|node_modules|SyntaxError: /);
});

test('API: CORS only for the three apps', async () => {
  const evil = await http(URLS.admin + '/v1/setup/status', { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET' } });
  expect(evil.headers['access-control-allow-origin']).toBeUndefined();
  const own = await http(URLS.admin + '/v1/setup/status', { method: 'OPTIONS', headers: { origin: URLS.driver, 'access-control-request-method': 'GET' } });
  expect(own.headers['access-control-allow-origin']).toBe(URLS.driver);
});

test(`HTTPS ${TARGET === 'staging' ? 'is required' : 'is used'}: plain http redirects`, async () => {
  test.skip(!URLS.admin.startsWith('https://'), 'served over http');
  const r = await http(URLS.admin.replace('https://', 'http://') + '/');
  expect([301, 302, 307, 308]).toContain(r.status);
  expect(r.headers['location']).toMatch(/^https:\/\//);
});
