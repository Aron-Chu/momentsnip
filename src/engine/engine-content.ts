// Entry for content/engine.js. The page's isolated world gets it on the first Save, and the
// offscreen document loads it as a script, so the extension ships one copy of the engine.
import { ENGINE_GLOBAL, type MomentsnipEngine } from '../shared/contracts';
import { clipSection } from './clip';

const host = globalThis as unknown as Record<string, unknown>;
if (!host[ENGINE_GLOBAL]) {
  const engine: MomentsnipEngine = { clip: (req, opts) => clipSection(req, opts) };
  Object.defineProperty(host, ENGINE_GLOBAL, { value: Object.freeze(engine), configurable: false, writable: false });
}
