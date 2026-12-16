// Throwaway: minified + gzipped size of the content engine bundle (budget 150 KB gzip).
import { build } from 'esbuild';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
for (const entry of ['src/engine/engine-content.ts', 'src/offscreen/offscreen.ts']) {
  const r = await build({
    entryPoints: [root + entry], bundle: true, format: 'iife', minify: true, target: 'chrome120',
    platform: 'browser', write: false, absWorkingDir: root, logLevel: 'error',
    define: { __PC_TARGET__: '"store"', __PC_BLOCKED_HOSTS__: '[]', __PC_E2E__: 'false' },
  });
  const code = r.outputFiles[0].contents;
  console.log(entry, 'min', code.length, 'gzip', gzipSync(code, { level: 9 }).length);
}
