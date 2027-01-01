// Synthetic feed with a 648px player, a replaceable click layer and a neighbouring post.
import { expect, test, type Page } from '@playwright/test';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import {
  activate,
  bar,
  launchWithExtension,
  pills,
  waitForBarKind,
  waitForVideo,
  type ExtensionSession,
} from '../helpers/extension';
import { FrameProbe, registeredScripts } from '../helpers/power';
let server: FixtureServer, session: ExtensionSession, ext: string;
test.beforeAll(async () => {
  server = await startFixtureServer();
});
test.afterAll(async () => {
  await server?.close();
});
test.beforeEach(async () => {
  session = await launchWithExtension('e2e-power');
  ext = 'chrome-extension://' + session.extensionId + '/';
  await expect.poll(async () => (await registeredScripts(session.worker)).length).toBe(1);
});
test.afterEach(async () => {
  await session?.close();
});

async function feed(shadow = false) {
  const p = await session.context.newPage();
  await p.setViewportSize({ width: 1198, height: 904 });
  await p.goto(server.url + '/pages/mp4.html');
  await waitForVideo(p);
  await p.evaluate((shadow) => {
    const v = document.querySelector('video')!;
    const host = document.createElement('main');
    document.body.replaceChildren(host);
    document.body.style.cssText = 'background:#121215;padding:0;margin:0;color:white;font:18px system-ui;height:1800px';
    host.style.cssText = 'position:absolute;left:138px;top:70px;width:650px';
    const root = shadow ? host.attachShadow({ mode: 'open' }) : host;
    root.innerHTML =
      '<div id="scroll" style="height:760px;overflow:auto"><div style="height:184px;box-sizing:border-box;padding:20px">Post with an embedded player</div><div id="player" style="position:relative;height:364px;width:648px;overflow:hidden;border-radius:14px;background:#071620"><div id="layer" style="position:absolute;inset:0;z-index:1"></div></div><div id="next" style="height:970px;padding:20px">Next post</div></div>';
    v.style.cssText = 'width:648px;max-width:none;height:364px;display:block;object-fit:cover';
    const player = root.querySelector('#player')!;
    player.prepend(v);
    // SPA players often discard just the click layer while keeping the video node.
    root.querySelector('#layer')!.addEventListener('click', (e) => (e.target as HTMLElement).remove());
  }, shadow);
  await expect
    .poll(() => p.locator('video').evaluate((v) => (v as HTMLVideoElement).readyState))
    .toBeGreaterThanOrEqual(1);
  return p;
}
async function show(p: Page) {
  await p.locator('#layer').hover();
  await expect(p.locator('momentsnip-pill button')).toBeVisible();
}
const scroll = (p: Page) =>
  p.locator('#scroll').evaluate((e) => {
    e.scrollTop += 125;
  });
const mismatch = (p: Page) =>
  p.evaluate(() => {
    const host = document.querySelector('momentsnip-pill');
    const v = (document.querySelector('main')?.shadowRoot || document).querySelector('video');
    return host && v ? Math.round(host.getBoundingClientRect().top - v.getBoundingClientRect().top) : null;
  });
test('a discarded video layer and 125px of scrolling cannot leave Clip over the next post', async () => {
  const p = await feed();
  await show(p);
  await p.locator('#layer').click();
  await scroll(p);
  await p.waitForTimeout(120);
  console.log('hover after click and scroll, top displacement in pixels', await mismatch(p));
  // Look before the picture: the pointer still rests on the player, so Clip rightly comes back there in about 0.4 s.
  await expect(pills(p)).toHaveCount(0, { timeout: 1100 });
  await p.screenshot({ path: test.info().outputPath('after-scroll.png') });
});
test('the feed shifts without a scroll event, then replaces the player', async () => {
  const p = await feed();
  await show(p);
  await p.locator('#player').evaluate((e) => {
    e.style.transform = 'translateY(-125px)';
  });
  await p.waitForTimeout(110);
  console.log('transformed feed, top displacement in pixels', await mismatch(p));
  await expect(pills(p)).toHaveCount(0, { timeout: 1000 });
  await p.mouse.move(1, 1);
  await show(p);
  await p.locator('#player').evaluate((e) => e.remove());
  await expect(pills(p)).toHaveCount(0, { timeout: 1000 });
});
test('an inner scroll in an open shadow tree dismisses the floating control', async () => {
  const p = await feed(true);
  await show(p);
  await scroll(p);
  await p.waitForTimeout(110);
  console.log('shadow scroller, top displacement in pixels', await mismatch(p));
  await expect(pills(p)).toHaveCount(0, { timeout: 1100 });
});
test('scroll during hover cancels the delay and a stale button cannot start a clip', async () => {
  const p = await feed();
  await p.locator('#layer').hover();
  await p.waitForTimeout(160);
  await scroll(p);
  // Check after the first rest delay but before a new rest can complete.
  await p.waitForTimeout(185);
  expect(await pills(p).count()).toBe(0);
  await expect(p.locator('momentsnip-pill button')).toBeVisible();
  expect(await mismatch(p)).toBe(10);
  await p.mouse.move(1, 1);
  await show(p);
  await p.evaluate(() => {
    const player = document.getElementById('player')!;
    player.style.transform = 'translateY(130px)';
    document.querySelector('momentsnip-pill')!.shadowRoot!.querySelector('button')!.click();
  });
  await p.waitForTimeout(510);
  await expect(bar(p)).toHaveCount(0);
});

test('shrinking a video dismisses the button, and toolbar activation replaces it', async () => {
  const p = await feed();
  await show(p);
  await p.locator('video').evaluate((v) => {
    v.style.width = '540px';
  });
  await expect(pills(p)).toHaveCount(0);
  await p.mouse.move(10, 10);
  await show(p);
  await activate(session, p);
  await waitForBarKind(p, 'ready');
  await expect(pills(p)).toHaveCount(0);
});

async function optionsPage() {
  const options = await session.context.newPage();
  await options.goto(ext + 'popup/popup.html');
  await expect(options.locator('#all')).toHaveAttribute('aria-checked', 'true');
  await expect(options.locator('#quiet')).toBeEnabled();
  return options;
}
test('hover can be switched off live, persists across reloads and uses no pointer listener or hover timer', async () => {
  const options = await optionsPage();
  const p = await feed();
  const probe = await FrameProbe.attach(session.context, p);
  const listeners = async () => (await probe.listeners(ext)).filter((l) => l.world !== 'main').map((l) => l.type).sort();
  await show(p);
  await options.locator('#hover').uncheck();
  await expect(pills(p)).toHaveCount(0);
  await expect.poll(listeners).toEqual(['contextmenu']);
  await expect(options.locator('#side')).toBeDisabled();
  await expect(options.locator('#all')).toHaveAttribute('aria-checked', 'true');
  await options.reload();
  await expect(options.locator('#hover')).toBeEnabled();
  await expect(options.locator('#hover')).not.toBeChecked();
  const before = probe.timersFrom(ext);
  await p.bringToFront();
  await p.mouse.move(1, 1);
  await p.locator('#layer').hover();
  await p.waitForTimeout(540);
  await expect(pills(p)).toHaveCount(0);
  expect(probe.timersFrom(ext)).toEqual(before);
  await options.locator('#hover').check();
  await options.locator('#side').selectOption('right');
  // The page hears of the change a moment later: only then does a resting pointer count.
  await expect.poll(listeners).toContain('pointerover');
  await probe.detach();
  await p.bringToFront();
  await p.mouse.move(1, 1);
  await show(p);
  const button = p.locator('momentsnip-pill button');
  const b = (await button.boundingBox())!,
    video = (await p.locator('video').boundingBox())!;
  // A classic scrollbar crops the right edge of this fixed-width video.
  // Test the inset from the visible part, independently of the extension.
  const portRight = await p.locator('#scroll').evaluate((e) => e.getBoundingClientRect().left + e.clientWidth);
  expect(Math.min(video.x + video.width, portRight) - b.x - b.width).toBeCloseTo(10, 0);
  expect(b.y - video.y).toBeCloseTo(10, 0);
  await p.screenshot({ path: test.info().outputPath('feed-right.png') });
  await button.click();
  await waitForBarKind(p, 'ready');
});
test('Quiet mode removes the passive control, preserves the corner and keeps toolbar clipping functional', async () => {
  const options = await optionsPage();
  await options.locator('#side').selectOption('right');
  const p = await feed();
  await show(p);
  await options.locator('#quiet').check();
  await expect(pills(p)).toHaveCount(0);
  await expect(options.locator('#hover')).toBeDisabled();
  await expect(options.locator('#hover')).not.toBeChecked();
  await expect(options.locator('#side')).toBeDisabled();
  await expect(options.locator('#all')).toHaveAttribute('aria-checked', 'true');
  await options.reload();
  await expect(options.locator('#quiet')).toBeChecked();
  await p.bringToFront();
  await p.mouse.move(1, 1);
  await p.locator('#layer').hover();
  await p.waitForTimeout(510);
  await expect(pills(p)).toHaveCount(0);
  await activate(session, p);
  await waitForBarKind(p, 'ready');
  await expect(bar(p)).toHaveAttribute('data-quiet', '');
  expect(
    await bar(p).evaluate((el) => {
      const css = getComputedStyle(el);
      return [css.animationName, css.backdropFilter, css.transitionDuration];
    }),
  ).toEqual(['none', 'none', '0s']);
  await p.keyboard.press('Escape');
  await expect(bar(p)).toHaveCount(0);
  await options.locator('#quiet').uncheck();
  await expect(options.locator('#hover')).toBeChecked();
  await expect(options.locator('#side')).toHaveValue('right');
  await options.locator('#hover').uncheck();
  await options.locator('#quiet').check();
  await options.locator('#quiet').uncheck();
  await expect(options.locator('#hover')).not.toBeChecked();
  await expect(options.locator('#side')).toBeDisabled();
});

async function chooseFromFeed() {
  const p = await feed(true);
  await p.evaluate(() => {
    const second = document
      .querySelector('main')!
      .shadowRoot!.querySelector('video')!
      .cloneNode(true) as HTMLVideoElement;
    second.style.cssText = 'position:fixed;top:20px;right:10px;width:288px;height:162px';
    document.body.append(second);
  });
  await waitForVideo(p, 'body>video');
  await activate(session, p);
  await expect(pills(p)).toHaveCount(2);
  const picked = p.locator('momentsnip-pill').filter({ has: p.getByRole('button', { name: /2 of 2/ }) });
  await expect(picked).toHaveCount(1);
  const displacement = async () =>
    Math.round(((await picked.boundingBox())?.y ?? 0) - (await p.locator('main video').boundingBox())!.y);
  await expect.poll(displacement).toBe(0);
  // Let the first placement pass settle before a feed moves a card.
  await p.waitForTimeout(250);
  return { p, picked, displacement };
}
test('the explicit picker follows a transformed post without spilling an outline into the next one', async () => {
  const { p, picked, displacement } = await chooseFromFeed();
  await p.locator('#player').evaluate((e) => {
    e.style.transform = 'translateY(-125px)';
  });
  await expect.poll(displacement, { timeout: 1300 }).toBe(0);
  const top = (await p.locator('#scroll').boundingBox())!.y;
  await picked.evaluate((pill, top) => {
    // A later IntersectionObserver callback must not briefly let the outline
    // draw over a post above the scroll container while the feed is moving.
    const guard = new MutationObserver(() => {
      const rect = pill.getBoundingClientRect();
      if (rect.height && rect.top < top - 1) pill.dataset.crossed = String(rect.top);
    });
    guard.observe(pill, { attributes: true, attributeFilter: ['style'] });
  }, top);
  await scroll(p);
  const visibleTop = async () => Math.round((await picked.boundingBox())!.y - top);
  await expect.poll(visibleTop, { timeout: 1300 }).toBe(0);
  await p.locator('#scroll').evaluate((e) => {
    e.scrollTop = 240;
  });
  await expect.poll(visibleTop).toBe(0);
  await p.waitForTimeout(170);
  expect(await picked.getAttribute('data-crossed')).toBeNull();
  await p.locator('#scroll').evaluate((e) => {
    e.scrollTop = 645;
  });
  await expect(picked.locator('button')).toBeHidden();
  await p.keyboard.press('Escape');
  await expect(pills(p)).toHaveCount(0);
});
test('the explicit picker ignores a recycled post on the same event turn', async () => {
  const { p, picked } = await chooseFromFeed();
  await picked.evaluate((el) => {
    const player = document.querySelector('main')!.shadowRoot!.querySelector<HTMLElement>('#player')!;
    player.style.transform = 'translateY(-125px)';
    el.shadowRoot!.querySelector('button')!.click();
  });
  await p.waitForTimeout(330);
  await expect(bar(p)).toHaveCount(0);
});

test('an explicit domain exception hides Clip on subdomains and embedded players, leaving other sites and manual use alone', async () => {
  const options = await optionsPage();
  const affected = await session.context.newPage();
  const normal = await feed();
  const host = new URL(server.url);
  host.hostname = 'video.localhost';
  await affected.goto(host.origin + '/pages/mp4.html');
  await waitForVideo(affected);
  await affected.locator('video').hover();
  await expect(pills(affected)).toHaveCount(1);
  const field = options.locator('#except');
  await field.fill('localhost, not_a_site');
  await field.press('Enter');
  await expect(options.locator('#siteMsg')).toContainText('“not_a_site” is not a site address.');
  await expect(field).toHaveValue('localhost, not_a_site');
  await field.fill('https://LOCALHost/watch?private=1,   localhost');
  await field.press('Enter');
  await expect(field).toHaveValue('');
  await expect(options.locator('#sites li')).toHaveCount(1);
  await expect
    .poll(() => session.worker.evaluate(async () => (await chrome.storage.local.get('barView')).barView?.skip))
    .toEqual(['localhost']);
  await expect(pills(affected)).toHaveCount(0);
  await expect(options.locator('#all')).toHaveAttribute('aria-checked', 'true');
  await normal.bringToFront();
  await show(normal);
  await activate(session, affected);
  await waitForBarKind(affected, 'ready');
  await affected.keyboard.press('Escape');
  await expect(bar(affected)).toHaveCount(0);
  host.hostname = 'localhost';
  const top = await session.context.newPage();
  await top.goto(host.origin + '/pages/iframe.html?embed=' + encodeURIComponent(server.url));
  const player = top.frameLocator('#player');
  await player.locator('video').waitFor();
  const child = top.frames().find((f) => f.url().startsWith(server.url))!;
  const probe = await FrameProbe.attach(session.context, child);
  const events = async () => (await probe.listeners(ext)).filter((l) => l.world !== 'main').map((l) => l.type).sort();
  await expect.poll(events).toEqual(['contextmenu']);
  await player.locator('video').hover();
  await top.waitForTimeout(550);
  await expect(player.locator('momentsnip-pill')).toHaveCount(0);
  await options.reload();
  await options.getByRole('button', { name: 'Remove localhost' }).click();
  await expect
    .poll(() => session.worker.evaluate(async () => (await chrome.storage.local.get('barView')).barView?.skip))
    .toBeUndefined();
  await top.bringToFront();
  await expect.poll(events).toEqual(['contextmenu', 'pause', 'pointerover']);
  await probe.detach();
  // A fresh pointerover in the child frame. Moving on the parent alone may
  // leave the embedded renderer's pointer over the same video.
  await player.locator('h1').hover();
  await player.locator('video').hover();
  await expect(player.locator('momentsnip-pill button')).toBeVisible();
});

async function croppedFeed() {
  const p = await feed();
  // Test an already cropped video. Scrolling *during* hover deliberately
  // cancels it and has its own test. Avoid injecting input into that scroll.
  await p.locator('#scroll').evaluate(
    (e) =>
      new Promise<void>((resolve) => {
        e.addEventListener('scroll', () => requestAnimationFrame(() => resolve()), { once: true });
        e.scrollTop = 270;
      }),
  );
  return p;
}

test('the corner stays within a cropped feed, below the scroll container’s real top edge', async () => {
  const p = await croppedFeed();
  const top = (await p.locator('#scroll').boundingBox())!.y;
  await p.mouse.move(404, 152);
  const pill = p.locator('momentsnip-pill button');
  await expect(pill).toBeVisible();
  expect((await pill.boundingBox())!.y).toBeCloseTo(top + 10, 0);
  await scroll(p);
  await expect(pills(p)).toHaveCount(0);
});

test('a partly clipped player shifting again without scrolling never keeps a stale hover', async () => {
  const p = await croppedFeed();
  await p.mouse.move(414, 182);
  await expect(p.locator('momentsnip-pill button')).toBeVisible();
  await p.locator('#player').evaluate((e) => {
    e.style.transform = 'translateY(-65px)';
  });
  await expect(pills(p)).toHaveCount(0, { timeout: 1300 });
});
test('a post inserted above a partially clipped active choice also updates its visible outline', async () => {
  const { p, picked } = await chooseFromFeed();
  await p.locator('#scroll').evaluate((e) => {
    e.scrollTop = 226;
  });
  const top = (await p.locator('#scroll').boundingBox())!.y;
  await expect.poll(async () => Math.round((await picked.boundingBox())!.y)).toBe(top);
  await p.waitForTimeout(175);
  await p.locator('#player').evaluate((e) => {
    e.style.transform = 'translateY(-73px)';
  });
  const bottom = async () => {
    const box = (await picked.boundingBox())!;
    const v = (await p.locator('main video').boundingBox())!;
    return Math.round(box.y + box.height - (v.y + v.height));
  };
  await expect.poll(bottom, { timeout: 1500 }).toBe(0);
});

async function hoverBeforeMetadata(p: Page) {
  await p.locator('video').evaluate((old) => {
    const fresh = document.createElement('video');
    fresh.style.cssText = old.style.cssText;
    fresh.dataset.src = (old as HTMLVideoElement).currentSrc;
    old.replaceWith(fresh);
  });
  await p.locator('#layer').hover();
  await p.waitForTimeout(440);
  await expect(pills(p)).toHaveCount(0);
  return () =>
    p.locator('video').evaluate((v) => {
      (v as HTMLVideoElement).src = v.dataset.src!;
    });
}

test('the first hover still works if the player finishes loading after the rest delay', async () => {
  const p = await feed();
  const finishLoading = await hoverBeforeMetadata(p);
  await finishLoading();
  await expect(p.locator('momentsnip-pill button')).toBeVisible({ timeout: 2600 });
  await scroll(p);
  await expect(pills(p)).toHaveCount(0);
});

test('scrolling away before metadata arrives cannot revive an old button', async () => {
  const p = await feed();
  const finishLoading = await hoverBeforeMetadata(p);
  await scroll(p);
  await finishLoading();
  await expect.poll(() => p.locator('video').evaluate((v) => (v as HTMLVideoElement).readyState)).toBeGreaterThan(0);
  await p.waitForTimeout(420);
  await expect(pills(p)).toHaveCount(0);
  await p.mouse.move(1, 1);
  await show(p);
});

test('one small scroll re-arms the same player after rest, Escape dismisses the passive button', async () => {
  const p = await feed();
  for (const pending of [true, false]) {
    await p.mouse.move(2, 2);
    await p.locator('#layer').hover();
    if (pending) await p.waitForTimeout(60);
    else await expect(pills(p)).toHaveCount(1);
    await p.locator('#scroll').evaluate(el => { el.scrollTop += 24; });
    await p.waitForTimeout(100);
    await expect(pills(p)).toHaveCount(0);
    await expect(p.locator('momentsnip-pill button')).toBeVisible();
    expect(await mismatch(p)).toBe(10);
    await p.keyboard.press('Escape');
    await p.waitForTimeout(350);
    await expect(pills(p)).toHaveCount(0);
  }
});

test('a sticky header covering the button corner suppresses hover without disabling manual clipping', async () => {
  const p = await feed();
  await p.evaluate(() => {
    const header = document.createElement('header');
    header.style.cssText = 'position:fixed;inset:0 0 auto;height:310px;background:#162338;z-index:999';
    document.body.append(header);
  });
  await p.mouse.move(400, 440);
  await p.waitForTimeout(650);
  await expect(pills(p)).toHaveCount(0);
  await activate(session, p);
  await waitForBarKind(p, 'ready');
});

test('Clip stays inset when the document root or feed has CSS zoom', async () => {
  const p = await feed();
  for (const root of ['html', 'main']) for (const scale of [1.25, 0.8, 1]) {
    await p.mouse.move(1, 1);
    await p.locator(root).evaluate((el, z) => { el.style.zoom = String(z); }, scale);
    await show(p);
    const video = (await p.locator('video').boundingBox())!;
    const button = (await p.locator('momentsnip-pill button').boundingBox())!;
    expect(button.x - video.x).toBeCloseTo(10, 0);
    expect(button.y - video.y).toBeCloseTo(10, 0);
  }
});

// Before Chrome 128 getBoundingClientRect leaves out CSS zoom, so the hover button stays away (U07). The toolbar must not.
test('the toolbar button opens the bar on a page with CSS zoom', async () => {
  const p = await feed();
  for (const scale of [1.25, 0.8]) {
    await p.evaluate((z) => { document.documentElement.style.zoom = String(z); }, scale);
    await activate(session, p);
    await waitForBarKind(p, 'ready');
    await p.keyboard.press('Escape');
    await expect(bar(p)).toHaveCount(0);
  }
});

test('an earlier player cannot authorize a click on a source assigned in the same turn', async () => {
  const p = await feed();
  await show(p);
  await p.evaluate(() => {
    const v = document.querySelector('video')!;
    v.src = v.currentSrc + '?replacement';
    document.querySelector('momentsnip-pill')!.shadowRoot!.querySelector('button')!.click();
  });
  await p.waitForTimeout(600);
  await expect(bar(p)).toHaveCount(0);
  await p.mouse.move(1, 1);
  await show(p);
  await p.evaluate(() => {
    document.getElementById('scroll')!.scrollTop += 24;
    document.querySelector('momentsnip-pill')!.shadowRoot!.querySelector('button')!.click();
  });
  await p.waitForTimeout(600);
  await expect(bar(p)).toHaveCount(0);
});

test('first hover works before DOMContentLoaded on a delayed page', async () => {
  const p = await session.context.newPage();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await p.route('**/late.js', async route => {
    await gate;
    await route.fulfill({ contentType: 'text/javascript', body: '' });
  });
  await p.route('**/pages/mp4.html', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replace('</head>', '<script defer src="/late.js"></script></head>') });
  });
  try {
    await p.goto(server.url + '/pages/mp4.html', { waitUntil: 'commit' });
    await p.locator('video').hover();
    expect(await p.evaluate(() => performance.getEntriesByType('navigation').map(e => (e as PerformanceNavigationTiming).domContentLoadedEventStart))).toEqual([0]);
  } finally {
    release();
  }
  await p.waitForLoadState();
  await expect(p.locator('momentsnip-pill button')).toBeVisible();
});

test('a video recycled during worker activation cannot open its replacement', async () => {
  const p = await feed();
  await show(p);
  await p.evaluate(() => {
    const v = document.querySelector('video')!;
    document.querySelector('momentsnip-pill')!.shadowRoot!.querySelector('button')!.click();
    v.src = v.currentSrc + '?recycled';
  });
  await waitForBarKind(p, 'stop', 4000);
  await expect(bar(p)).toContainText('The player changed');
  await expect(bar(p).getByRole('button', { name: 'Save' })).toHaveCount(0);
});

test('pausing on a feed player restores Clip without moving the pointer', async () => {
  const p = await feed();
  await p.locator('video').evaluate(async (v: HTMLVideoElement) => { v.muted = true; await v.play(); });
  await show(p);
  await p.mouse.down();
  await p.mouse.up();
  await p.locator('video').evaluate((v: HTMLVideoElement) => v.pause());
  await expect(p.locator('momentsnip-pill button')).toBeVisible();
  expect(await mismatch(p)).toBe(10);
});

test('zooming a feed clip keeps both trim grips inside the rail without editing the range', async () => {
  const p = await feed();
  await activate(session, p);
  await waitForBarKind(p, 'ready');
  const track = p.locator('momentsnip-bar .tl');
  const times = p.locator('momentsnip-bar .ro');
  const original = await times.innerText();
  await track.hover();
  // A plain wheel scrolls the page; Ctrl and the wheel zoom.
  await p.keyboard.down('Control');
  await p.mouse.wheel(0, -900);
  await p.keyboard.up('Control');
  const whole = p.locator('momentsnip-bar .whole');
  await expect(whole).toBeVisible();
  await p.mouse.wheel(650, 0);
  await expect.poll(() => track.evaluate(el => {
    const bounds = el.getBoundingClientRect();
    const grips = Array.from(el.querySelectorAll('.h'));
    return grips.length === 2 && grips.every(h => {
      const r = h.getBoundingClientRect();
      return r.left >= bounds.left && r.right <= bounds.right;
    });
  })).toBe(true);
  expect(await times.innerText()).toBe(original);
  await whole.click();
  await expect(whole).toBeHidden();
});
