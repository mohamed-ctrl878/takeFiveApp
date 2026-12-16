import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 30000,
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
