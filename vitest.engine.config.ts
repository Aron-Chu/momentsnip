import { defineConfig } from 'vitest/config';
import { LEAN_FILES, lean } from './scripts/lean-media.mjs';

export default defineConfig({
  // The same trimmed Mediabunny as the bundle ships.
  plugins: [{ name: 'lean-media', enforce: 'pre', transform: (code, id) => (LEAN_FILES.test(id) ? lean(id, code) : null) }],
  test: {
    server: { deps: { inline: ['mediabunny'] } },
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
    __PC_HANDOFF__: 'false',
  },
});
