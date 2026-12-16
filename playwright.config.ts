import { defineConfig } from '@playwright/test';

const ci = !!process.env.CI;

// Extension tests share one browser profile per test and the downloads folder: one worker, no retries.
export default defineConfig({
  testDir: 'tests/e2e',
  workers: 1,
  retries: 0,
  forbidOnly: ci,
  timeout: 60_000,
  reporter: ci ? [['list'], ['github']] : 'list',
  globalSetup: './tests/e2e/global-setup.ts',
  outputDir: 'test-results',
});
