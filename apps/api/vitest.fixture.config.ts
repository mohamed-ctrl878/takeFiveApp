import { defineConfig } from 'vitest/config';
import base from './vitest.config';

/** Builds test/fixtures/realistic.json (see test/fixtures/realistic.build.ts). Not part of the normal test run. */
export default defineConfig({ ...base, test: { ...base.test, include: ['test/fixtures/*.build.ts'] } });
