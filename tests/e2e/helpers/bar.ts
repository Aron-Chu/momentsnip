/** Reading and driving the clip bar like a user (tests/e2e/default). Shadow root is open in e2e builds. */
import { expect, type Download, type Frame, type Page } from '@playwright/test';
import { handles } from './extension';

export interface SliderState {
  now: number;
  min: number;
  max: number;
  text: string;
  label: string;
}

export async function slider(page: Page, which: 'start' | 'end'): Promise<SliderState> {
  const h = handles(page).nth(which === 'start' ? 0 : 1);
  const [now, min, max, text, label] = await Promise.all(
    ['aria-valuenow', 'aria-valuemin', 'aria-valuemax', 'aria-valuetext', 'aria-label'].map((a) => h.getAttribute(a)),
  );
  return { now: Number(now), min: Number(min), max: Number(max), text: text ?? '', label: label ?? '' };
}

export async function selectedRange(page: Page): Promise<{ start: number; end: number }> {
  const [s, e] = await Promise.all([slider(page, 'start'), slider(page, 'end')]);
  return { start: s.now, end: e.now };
}

/** A short description of the focused element inside the bar's shadow root ('' when focus is elsewhere). */
export function focusedInBar(page: Page): Promise<string> {
  return page.evaluate(() => {
    const host = document.querySelector('momentsnip-bar');
    const el = host?.shadowRoot?.activeElement as HTMLElement | null | undefined;
    if (!el || document.activeElement !== host) return '';
    return el.getAttribute('aria-label') || el.title || el.className || el.localName;
  });
}

/** Page x of time `t` on the (unzoomed) bar field: x0 = 16 px canvas padding, linear over the window. */
export async function fieldX(page: Page, t: number, window: [number, number]): Promise<{ x: number; y: number }> {
  const box = await page.locator('momentsnip-bar .tl canvas').boundingBox();
  if (!box) throw new Error('bar canvas has no box');
  const pad = 16;
  const x = box.x + pad + ((t - window[0]) / (window[1] - window[0])) * (box.width - 2 * pad);
  // Below the 16 px overview rail, in the bar field.
  return { x, y: box.y + box.height * 0.7 };
}

/** Draws a new range on the field with real mouse moves (press, several moves, release). */
export async function dragRange(page: Page, from: number, to: number, window: [number, number]): Promise<void> {
  const a = await fieldX(page, from, window);
  const b = await fieldX(page, to, window);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 12 });
  await page.mouse.up();
}

/** The sentence in the bar's message row (notice / rights line). */
export const message = (page: Page) => page.locator('momentsnip-bar .msg');
export const stopMessage = (page: Page) => page.locator('momentsnip-bar .stopm');
/** Notice / toast action buttons, by visible label. */
export const actionButton = (page: Page, label: string) => page.locator('momentsnip-bar .acts button', { hasText: label });
export const modeChip = (page: Page) => page.locator('momentsnip-bar .qw');

/** Collects every download of the page. */
export function collectDownloads(page: Page): Download[] {
  const list: Download[] = [];
  page.on('download', (d) => list.push(d));
  return list;
}

/** The video's player state, as a user would notice it. */
export function playerState(page: Page, selector = 'video') {
  return page.evaluate((sel) => {
    const v = document.querySelector<HTMLVideoElement>(sel)!;
    return { currentTime: v.currentTime, paused: v.paused, volume: v.volume, muted: v.muted, playbackRate: v.playbackRate };
  }, selector);
}

/** Every element Momentsnip could have left behind, in the document and in open shadow roots. */
export function momentsnipNodes(target: Page | Frame): Promise<number> {
  return target.evaluate(() => {
    let n = 0;
    const walk = (root: Document | ShadowRoot): void => {
      for (const el of root.querySelectorAll('*')) {
        if (el.localName.startsWith('momentsnip-')) n++;
        if (el.shadowRoot && !el.localName.startsWith('momentsnip-')) walk(el.shadowRoot);
      }
    };
    walk(document);
    return n;
  });
}

export async function expectReadyBar(page: Page): Promise<void> {
  await expect(page.locator('momentsnip-bar section.bar[data-kind="ready"]')).toBeVisible();
}

/**
 * True when a click at the centre of `selector` (inside the bar's shadow root) would land on that very
 * control: the host is the top element there and the shadow root's own hit test finds the control.
 */
export function hitTestable(page: Page, selector: string): Promise<{ ok: boolean; hit: string; box: DOMRect | null }> {
  return page.evaluate((sel) => {
    const host = document.querySelector('momentsnip-bar');
    const el = host?.shadowRoot?.querySelector<HTMLElement>(sel);
    if (!host || !el) return { ok: false, hit: 'missing', box: null };
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const top = document.elementFromPoint(x, y);
    const inner = host.shadowRoot!.elementFromPoint(x, y);
    const ok = top === host && !!inner && (inner === el || el.contains(inner));
    return { ok, hit: `${top?.localName ?? "none"} > ${inner?.parentElement?.getAttribute("aria-label") ?? inner?.parentElement?.className ?? ""} > ${inner?.localName ?? "none"}.${inner?.className ?? ""}`, box: r.toJSON() as DOMRect };
  }, selector);
}
