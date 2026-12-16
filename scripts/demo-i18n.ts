// Injected into the demo bundles by scripts/demo-server.mjs: the demo pages run outside the
// extension, so chrome.i18n.getMessage is served from the English catalog.
import { getMessage } from '../tests/unit/i18n-catalog';

const g = globalThis as { chrome?: { i18n?: Partial<typeof chrome.i18n> } };
g.chrome ??= {};
g.chrome.i18n ??= { getMessage: (key: string, subs?: string | string[]) => getMessage(key, subs) };
