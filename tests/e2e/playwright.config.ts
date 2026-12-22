import { defineConfig, devices } from '@playwright/test';

/**
 * Browser tests of the three apps. The same tests run twice in the pipeline:
 *   1. E2E_TARGET=ci       against the images just built, on the GitHub runner (throw-away database)
 *   2. E2E_TARGET=staging  against the staging server right after it is deployed
 * See tests/e2e/README.md for the environment variables and how to run them from a PC.
 */
const target = process.env.E2E_TARGET ?? 'ci';
export default defineConfig({
  testDir: './specs',
  globalSetup: './global-setup.ts',
  globalTeardown: './global-teardown.ts',
  // One journey through shared accounts: run in order, never in parallel, never retried (a retry would sign up again).
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: [['list'], ['html', { outputFolder: `playwright-report/${target}`, open: 'never' }], ['junit', { outputFile: `test-results/${target}.xml` }]],
  outputDir: `test-results/${target}`,
  use: {
    ...devices['Desktop Chrome'],
    // On a PC with Google Chrome installed: E2E_BROWSER_CHANNEL=chrome (no browser download needed)
    channel: process.env.E2E_BROWSER_CHANNEL || undefined,
    locale: 'ar-EG',
    timezoneId: 'Africa/Cairo',
    ignoreHTTPSErrors: target === 'ci', // the CI stack uses Caddy's local certificates; staging must have a real one
    // Service workers refuse a local certificate even with ignoreHTTPSErrors: without this the cashier could not be
    // tested offline in CI (the app files would never be saved on the device).
    launchOptions: target === 'ci' ? { args: ['--ignore-certificate-errors'] } : undefined,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
  },
});
