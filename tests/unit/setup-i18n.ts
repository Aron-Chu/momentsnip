// Unit tests run without chrome.i18n, and several replace globalThis.chrome wholesale. So t() is
// mocked here with the English catalog. A test file's own vi.mock of the module still wins.
import { vi } from 'vitest';

vi.mock('../../src/shared/i18n', async () => {
  const { getMessage } = await import('./i18n-catalog');
  return {
    t: (key: string, subs?: string | string[], fallback?: string) => getMessage(key, subs) || (fallback ?? key),
  };
});
