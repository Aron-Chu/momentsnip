// Localized text from chrome.i18n. Every context that ships has it: the worker, the content
// scripts, the settings page and the offscreen document. No catalog is bundled.

/**
 * Localized text for `key`. An unknown key, or a page script whose extension context is gone,
 * gives `fallback`, or else the key itself. Never throws.
 */
export function t(key: string, subs?: string | string[], fallback?: string): string {
  const list = subs === undefined ? [] : Array.isArray(subs) ? subs.map(String) : [String(subs)];
  try {
    return chrome.i18n.getMessage(key, list) || (fallback ?? key);
  } catch {
    return fallback ?? key;
  }
}
