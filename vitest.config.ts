import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/unit/**/*.test.ts'],
    environment: 'node',
    // t() reads the English catalog (there is no chrome.i18n in unit tests).
    setupFiles: ['tests/unit/setup-i18n.ts'],
    // Files that need a DOM opt in with: // @vitest-environment jsdom
  },
  define: {
    __PC_TARGET__: JSON.stringify('dev'),
    __PC_BLOCKED_HOSTS__: JSON.stringify(['blocked.localhost']),
    __PC_E2E__: 'false',
    __PC_HANDOFF__: 'true',
  },
});
