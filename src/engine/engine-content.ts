// Entry for content/engine.js. The page's isolated world gets it on the first Save, and the
// offscreen document loads it as a script, so the extension ships one copy of the engine.
import { ENGINE_GLOBAL, type MomentsnipEngine } from '../shared/contracts';
import { saveBlob } from '../content/save';
import { findDash } from '../detect/dash';
import { readHls } from '../detect/hls-probe';
import { openFrames } from './clip';
import { createQueue } from './queue';
import { gaps } from './requests';
import { clip, look } from './same';

const host = globalThis as unknown as Record<string, unknown>;
if (!host[ENGINE_GLOBAL]) {
  const engine: MomentsnipEngine = {
    clip,
    readHls,
    findDash,
    frames: openFrames,
    look,
    gaps,
    save: (blob, filename) => saveBlob(blob, filename),
    queue: createQueue(),
  };
  Object.defineProperty(host, ENGINE_GLOBAL, { value: Object.freeze(engine), configurable: false, writable: false });
}
