// The English catalog read the way chrome.i18n.getMessage reads it. Unit tests and the offline
// demo have no chrome.i18n, so they use this instead (tests/unit/setup-i18n.ts, scripts/demo-i18n.ts).
import catalog from '../../static/_locales/en/messages.json';

export interface Entry {
  message: string;
  placeholders?: Record<string, { content: string }>;
}

// Chrome treats message keys and placeholder names case-insensitively.
const byLowerKey = new Map<string, Entry>(
  Object.entries(catalog as Record<string, Entry>).map(([k, v]) => [k.toLowerCase(), v]),
);

/** Fill a message the way chrome.i18n.getMessage does: named placeholders, then $1..$9, then $$. */
export function format(entry: Entry, subs: string[]): string {
  const named = new Map<string, string>();
  for (const [name, p] of Object.entries(entry.placeholders ?? {})) named.set(name.toLowerCase(), p.content);
  const withNamed = entry.message.replace(/\$([A-Za-z_][A-Za-z0-9_@]*)\$/g, (whole, name: string) => {
    const content = named.get(name.toLowerCase());
    return content === undefined ? whole : content;
  });
  return withNamed.replace(/\$(\$|[1-9])/g, (_m, c: string) => (c === '$' ? '$' : subs[Number(c) - 1] ?? ''));
}

/** Like chrome.i18n.getMessage: the filled English message, or '' for an unknown key. */
export function getMessage(key: string, subs?: string | string[]): string {
  const list = subs === undefined ? [] : Array.isArray(subs) ? subs.map(String) : [String(subs)];
  const entry = byLowerKey.get(key.toLowerCase());
  return entry ? format(entry, list) : '';
}
