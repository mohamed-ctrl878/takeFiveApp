// Runs in each test worker before the test file is loaded: with TF_TEST_WORKERS > 1, the worker uses its own database copy.
const n = Math.max(1, Number(process.env.TF_TEST_WORKERS ?? 1) || 1);
if (n > 1) {
  const id = process.env.VITEST_POOL_ID ?? '1';
  process.env.DATABASE_URL = `postgres://tf_app:tf_app_dev@localhost:5434/takefive_test_${id}`;
  process.env.DATABASE_OWNER_URL = `postgres://tf_owner:tf_owner_dev@localhost:5434/takefive_test_${id}`;
  process.env.STORAGE_DIR = `./.test-storage-${id}`;
}
