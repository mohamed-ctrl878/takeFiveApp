import { defineConfig } from 'vitest/config';

const workers = Math.max(1, Number(process.env.TF_TEST_WORKERS ?? 1) || 1);
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    setupFiles: ['test/worker-db.ts'],
    // TF_TEST_WORKERS=N: N files at a time, each worker on its own database copy (see test/global-setup.ts).
    fileParallelism: workers > 1,
    maxWorkers: workers,
    minWorkers: 1,
    testTimeout: 30000,
    // `pnpm test:coverage`: which server code the tests run (T0-01). Off in the normal run.
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/cli/**', 'src/**/*.d.ts'],
      reporter: ['text-summary', 'json-summary', 'html'],
      reportsDirectory: './coverage',
    },
    hookTimeout: 60000,
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: 'postgres://tf_app:tf_app_dev@localhost:5434/takefive_test',
      DATABASE_OWNER_URL: 'postgres://tf_owner:tf_owner_dev@localhost:5434/takefive_test',
      STORAGE_DIR: './.test-storage',
      OTP_DEV_ECHO: '1',
      // Never use real providers from a developer's .env during tests.
      OTP_PROVIDER: 'console',
      VAPID_PUBLIC_KEY: '',
      VAPID_PRIVATE_KEY: '',
      // Staging test numbers (test/staging.test.ts); no other test uses this prefix.
      TEST_PHONE_PREFIX: '+2010999',
    },
  },
});
