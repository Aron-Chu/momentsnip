// Demo server: the fixture server (/pages/, /media/, /opaque/) plus /demo/ and /dist/.
//   node scripts/demo-server.mjs        (PORT env overrides 5199)
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFixtureServer } from '../tests/fixtures/server.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.PORT || 5199);

// Bundle every demo/*.ts to demo/build/*.js (gitignored) so the demo pages can load the real modules.
import { build } from 'esbuild';
import { readdirSync, existsSync } from 'node:fs';
const demoDir = join(root, 'demo');
const entries = existsSync(demoDir) ? readdirSync(demoDir).filter((f) => f.endsWith('.ts')) : [];
if (entries.length) {
  await build({
    entryPoints: entries.map((f) => join(demoDir, f)),
    outdir: join(demoDir, 'build'),
    bundle: true,
    format: 'iife',
    target: 'chrome120',
    sourcemap: 'inline',
    logLevel: 'warning',
    // No chrome.i18n outside the extension: serve the English catalog.
    inject: [join(root, 'scripts', 'demo-i18n.ts')],
    define: {
      __PC_TARGET__: JSON.stringify('dev'),
      __PC_BLOCKED_HOSTS__: JSON.stringify(['blocked.localhost']),
      __PC_E2E__: 'false',
      __PC_HANDOFF__: 'true',
    },
  });
}

const server = await startFixtureServer({
  port,
  mounts: { '/demo/': join(root, 'demo'), '/dist/': join(root, 'dist') },
});
console.log(`Momentsnip demo: ${server.url}/demo/`);
console.log(`fixture pages: ${server.url}/pages/mp4.html (run "npm run fixtures" once for media)`);

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  await server.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
