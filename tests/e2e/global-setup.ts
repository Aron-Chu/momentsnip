// Fixture media and both e2e builds must exist before any spec launches Chromium.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

export default async function setup(): Promise<void> {
  const gen = (await import(new URL('../fixtures/gen-media.mjs', import.meta.url).href)) as { ensureFixtures(): Promise<string> };
  await gen.ensureFixtures();
  for (const target of ['e2e', 'e2e-power']) {
    execFileSync(process.execPath, ['scripts/build.mjs', `--target=${target}`], { cwd: root, stdio: 'inherit' });
  }
}
