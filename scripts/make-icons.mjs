// At 16 px use the optically corrected eyes. Larger sizes use the full artwork.
// The 128 px store icon is 96 x 96 artwork centred on a clear 128 x 128 canvas (16 px on every
// side), as the Chrome Web Store asks; the toolbar sizes (16, 32) and 48 fill their canvas.
//   node scripts/make-icons.mjs
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'static', 'icons');
const browser = await chromium.launch({ channel: 'chromium', headless: true });
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  for (const size of [16, 32, 48, 128]) {
    const source = size === 16 ? new URL('./icon-16.svg', import.meta.url) : join(dir, 'icon.svg');
    const svg = await readFile(source, 'utf8');
    const src = 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
    const pad = size === 128 ? 16 : 0;
    const art = size - 2 * pad;
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(
      `<html><body style="margin:0;background:transparent"><img src="${src}" width="${art}" height="${art}" style="display:block;margin:${pad}px"></body></html>`,
    );
    await page.locator('img').evaluate((img) => img.decode());
    const png = await page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
    await writeFile(join(dir, `icon-${size}.png`), png);
    console.log(`icon-${size}.png ${png.length} bytes`);
  }
} finally {
  await browser.close();
}
