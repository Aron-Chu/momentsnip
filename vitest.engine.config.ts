import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/engine/**/*.engine.test.ts'],
    environment: 'node',
    globalSetup: ['tests/engine/global-setup.ts'],
    testTimeout: 120_000,
    hookTimeout: 600_000,
    // One fixture server and ffmpeg at a time keeps the request logs and timings readable.
    fileParallelism: false,
  },
  define: {
    __PC_TARGET__: JSON.stringify('dev'),
    __PC_BLOCKED_HOSTS__: JSON.stringify([]),
    __PC_E2E__: 'false',
    __PC_HANDOFF__: 'true',
  },
});
