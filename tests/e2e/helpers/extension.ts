/**
 * Playwright helpers for the unpacked Momentsnip extension (dist/e2e, dist/e2e-power).
 * Extensions need a persistent context; Playwright's bundled Chromium (channel
 * 'chromium') loads them headless. Set
 * PC_E2E_HEADED=1 to watch.
 *
 * The bar lives under a shadow root that e2e builds create open (src/ui/pill.ts),
 * so ordinary locators reach it; store builds keep it closed.
 */
import { chromium, type BrowserContext, type Locator, type Page, type Worker } from '@playwright/test';
import { access, cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type E2eTarget = 'e2e' | 'e2e-power';

export const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
export const distDir = (target: E2eTarget): string => join(ROOT, 'dist', target);

export interface ExtensionSession {
  context: BrowserContext;
  /** The extension's service worker. */
  worker: Worker;
  extensionId: string;
  /** Closes the browser and deletes its temporary profile. */
  close(): Promise<void>;
}

/**
 * A private copy of dist/<target> for one browser. scripts/build.mjs wipes dist/<target> before writing it,
 * so a build started by a parallel run (each run's global setup builds) would otherwise pull the extension
 * out from under a browser that is starting.
 */
async function privateCopy(target: E2eTarget): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'momentsnip-ext-'));
  for (let attempt = 0; ; attempt++) {
    await rm(dir, { recursive: true, force: true });
    try {
      await cp(distDir(target), dir, { recursive: true });
      await Promise.all(['manifest.json', 'sw.js', 'content/picker.js', 'content/engine.js'].map((f) => access(join(dir, f))));
      return dir;
    } catch (e) {
      if (attempt >= 50) throw e;
      // A build is rewriting dist/<target> right now; it takes about a second.
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

/** How the browser's screen looks to the page: its size, zoom (device pixels per CSS pixel) and input. */
export interface Screen {
  viewport?: { width: number; height: number };
  /** 4 with a 320 x 200 viewport is a 1280 x 800 window at 400 % zoom. */
  deviceScaleFactor?: number;
  /** A touch screen: "(pointer: coarse)" matches and locator.tap() works. */
  hasTouch?: boolean;
}

export async function launchWithExtension(target: E2eTarget, screen: Screen = {}): Promise<ExtensionSession> {
  const ext = await privateCopy(target);
  let userDataDir: string | undefined;
  let context: BrowserContext | undefined;
  /** Closes the browser, then deletes the profile and the extension copy. */
  const release = async (): Promise<void> => {
    await context?.close();
    // Chromium's helper processes can hold profile files for a moment after close (EBUSY on Windows,
    // seen after failed tests): retry so no profile is left behind.
    const gone = { recursive: true, force: true, maxRetries: 20, retryDelay: 100 };
    if (userDataDir) await rm(userDataDir, gone).catch(() => undefined);
    await rm(ext, gone).catch(() => undefined);
  };
  try {
    userDataDir = await mkdtemp(join(tmpdir(), 'momentsnip-e2e-'));
    context = await chromium.launchPersistentContext(userDataDir, {
      channel: 'chromium',
      headless: process.env.PC_E2E_HEADED !== '1',
      args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--autoplay-policy=no-user-gesture-required'],
      acceptDownloads: true,
      viewport: screen.viewport ?? { width: 1280, height: 800 },
      deviceScaleFactor: screen.deviceScaleFactor,
      hasTouch: screen.hasTouch,
    });
    const worker = await serviceWorker(context);
    return { context, worker, extensionId: extensionIdOf(worker), close: release };
  } catch (e) {
    // No session reaches the caller, so nothing else would close the browser or delete its folders.
    await release().catch(() => undefined);
    throw e;
  }
}

export async function serviceWorker(context: BrowserContext): Promise<Worker> {
  const isExt = (w: Worker): boolean => w.url().startsWith('chrome-extension://');
  return (
    context.serviceWorkers().find(isExt) ??
    (await context.waitForEvent('serviceworker', { predicate: isExt, timeout: 30_000 }))
  );
}

export const extensionIdOf = (worker: Worker): string => new URL(worker.url()).host;

/**
 * Invokes Momentsnip on `page`'s tab exactly like the toolbar/shortcut path does:
 * the worker's e2e hook `globalThis.__pc.activate(tabId, { frameId?, srcUrl? })`
 * (src/background/sw.ts) injects content/picker.js and sends 'pc/activate'.
 */
export async function activate(
  session: Pick<ExtensionSession, 'worker'>,
  page: Page,
  opts: { frameId?: number; srcUrl?: string } = {},
): Promise<{ ok: boolean; error?: string }> {
  await page.bringToFront();
  return session.worker.evaluate(
    async ({ url, opts }) => {
      const tabs = await chrome.tabs.query({});
      const tab = tabs.find((t) => t.url === url) ?? tabs.find((t) => t.active);
      if (tab?.id === undefined) throw new Error(`no tab for ${url}`);
      const pc = (globalThis as unknown as { __pc?: { activate: Function } }).__pc;
      if (!pc) throw new Error('globalThis.__pc is missing: is this an e2e build?');
      return pc.activate(tab.id, opts);
    },
    { url: page.url(), opts },
  );
}

/** The clip bar's host (`<momentsnip-bar>`); its open shadow root is pierced by the locators below. */
export const barHost = (page: Page): Locator => page.locator('momentsnip-bar');
/** The bar's <section>; `data-kind` is the BarState kind (ready, saving, recording, saved, notice, stop). */
export const bar = (page: Page): Locator => page.locator('momentsnip-bar section.bar');
export const saveButton = (page: Page): Locator => page.locator('momentsnip-bar button.save');
export const closeButton = (page: Page): Locator => page.locator('momentsnip-bar button.close');
export const cancelButton = (page: Page): Locator => page.locator('momentsnip-bar button.cancel');
/** The two range sliders, [start, end]. */
export const handles = (page: Page): Locator => page.locator('momentsnip-bar [role="slider"]');
export const toast = (page: Page): Locator => page.locator('momentsnip-bar .toast');
/** Clip pills shown by the picker (several videos) or boot.js. */
export const pills = (page: Page): Locator => page.locator('momentsnip-pill');

/** Waits until the bar shows `kind` (BarState kind). */
export async function waitForBarKind(page: Page, kind: string, timeout = 30_000): Promise<void> {
  await page.locator(`momentsnip-bar section.bar[data-kind="${kind}"]`).waitFor({ state: 'attached', timeout });
}

/**
 * Waits until a <video> on the page has metadata (duration known) and, on the
 * fixture MSE pages, until every segment is appended: tiny-hls-player.js (its
 * MediaSource duration grows as it appends, unlike hls.js which sets it up front)
 * and blob-only.html (after its init segment the duration is Infinity with nothing
 * seekable, which Momentsnip rightly does not offer as a video yet).
 */
export async function waitForVideo(page: Page, selector = 'video'): Promise<void> {
  await page.waitForFunction(
    (sel) => {
      const v = document.querySelector<HTMLVideoElement>(sel);
      const tinyHls = v?.dataset.tinyHls !== undefined && v.dataset.tinyHlsAppended !== 'true';
      const loading = tinyHls || v?.dataset.blobOnly === 'loading';
      return !!v && !loading && v.readyState >= 1 && (v.duration > 0 || v.duration === Infinity);
    },
    selector,
    { timeout: 30_000 },
  );
}
