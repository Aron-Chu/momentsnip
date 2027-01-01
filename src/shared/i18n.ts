// Localized text from chrome.i18n. Every context that ships has it: the worker, the content
// scripts, the settings page and the offscreen document. No catalog is bundled.

/** Stand in for what goes into a message, so that one reading serves every later use. */
const MARKS = ['\u0001', '\u0002', '\u0003', '\u0004'];
/** Messages already read, for a page that outlives the extension it was opened with. */
let words: Map<string, string> | undefined;

/**
 * Localized text for `key`. An unknown key, or a page script whose extension context is gone,
 * gives the words read before (`keepWords`), then `fallback`, or else the key itself. Never throws.
 */
export function t(key: string, subs?: string | string[], fallback?: string): string {
  const list = [subs ?? []].flat().map(String);
  try {
    const text = chrome.i18n.getMessage(key, list);
    if (text) {
      if (words && !words.has(key)) words.set(key, chrome.i18n.getMessage(key, MARKS));
      return text;
    }
  } catch {
    // Updated or removed meanwhile.
  }
  return words?.get(key)?.replace(/[\u0001-\u0004]/g, (mark) => list[mark.charCodeAt(0) - 1] ?? '') ?? fallback ?? key;
}

/** An update takes the messages away from pages that are open. From here on they are remembered, these at once. */
export function keepWords(...keys: string[]): void {
  words ??= new Map();
  for (const key of keys) t(key);
}
