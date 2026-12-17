// At 16 px use the optically corrected eyes. Larger sizes use the full artwork.
//   node scripts/make-icons.mjs
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'static', 'icons');
const browser = await chromium.launch({ channel: 'chromium', headless: true });
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  for (const size of [16, 48, 128]) {
    const source = size === 16 ? new URL('./icon-16.svg', import.meta.url) : join(dir, 'icon.svg');
    const svg = await readFile(source, 'utf8');
    const src = 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(
      `<html><body style="margin:0;background:transparent"><img src="${src}" width="${size}" height="${size}" style="display:block"></body></html>`,
    );
    await page.locator('img').evaluate((img) => img.decode());
    const png = await page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
    await writeFile(join(dir, `icon-${size}.png`), png);
    console.log(`icon-${size}.png ${png.length} bytes`);
  }
} finally {
  await browser.close();
}
