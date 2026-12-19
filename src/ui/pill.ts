/**
 * The Clip pill and the video outline (DESIGN §6), plus the hardened host that
 * the bar reuses. Also bundled into the 3 KB boot script: keep it tiny, take
 * labels from the caller, import nothing heavy.
 */
import { MARK } from './icons';

/** Warm ink glass shared by the pill and the picker hint (DESIGN §2). Blur only: a saturation boost pulls the video's colour in. */
export const GLASS =
  'background:rgb(36 28 33/.92);-webkit-backdrop-filter:blur(18px);backdrop-filter:blur(18px);border:1px solid rgb(255 255 255/.1)';
/** The same ground, opaque, for prefers-reduced-transparency. */
export const GLASS_SOLID = 'background:rgb(36 28 33);-webkit-backdrop-filter:none;backdrop-filter:none';

export interface Host {
  readonly el: HTMLElement;
  readonly root: ShadowRoot;
  /** Set host geometry/critical properties inline with !important. */
  set(props: Record<string, string>): void;
  /** Put the host (back) on top of the top layer, e.g. after a fullscreen change. */
  raise(): void;
  remove(): void;
}

// Replaced by esbuild `define`. Read here, not through contracts' IS_E2E, so a store build folds the
// branch below away (a cross-module const is not inlined).
declare const __PC_E2E__: boolean | undefined;

const NO_CHILDREN = /^(video|audio|img|canvas|iframe|embed|object|input|textarea|select)$/;

const BASE: Record<string, string> = {
  display: 'block',
  position: 'fixed',
  margin: '0',
  padding: '0',
  border: '0',
  'min-width': '0',
  'min-height': '0',
  'max-width': 'none',
  'max-height': 'none',
  overflow: 'visible',
  background: 'transparent',
  visibility: 'visible',
  opacity: '1',
  transform: 'none',
  translate: 'none',
  scale: 'none',
  rotate: 'none',
  filter: 'none',
  'clip-path': 'none',
  mask: 'none',
  zoom: '1',
  contain: 'none',
  'pointer-events': 'none',
  'z-index': '2147483647',
  'color-scheme': 'dark',
  direction: 'ltr',
};

/**
 * A custom-named host with a closed shadow root, appended as the last child of
 * <html> and shown in the top layer (DESIGN §3). The tag is only a name:
 * customElements is unavailable in isolated worlds.
 */
export function mountHost(tag: string, css: string, html: string, box: Record<string, string>): Host {
  const el = document.createElement(tag);
  const set = (props: Record<string, string>): void => {
    for (const k in props) el.style.setProperty(k, props[k]!, 'important');
  };
  set(BASE);
  set(box);
  const canPop = typeof el.showPopover === 'function';
  if (canPop) el.setAttribute('popover', 'manual');
  // Test-only escape hatch: e2e builds use an open root so Playwright can reach the UI.
  const root = el.attachShadow({ mode: typeof __PC_E2E__ !== 'undefined' && __PC_E2E__ ? 'open' : 'closed' });
  root.innerHTML = `<style>${css}</style>${html}`;
  document.documentElement.appendChild(el);
  let gone = false;
  let modal: HTMLDialogElement | null = null;
  const raise = (): void => {
    if (gone) return;
    // Chrome makes everything outside the fullscreen element inert (no pointer, no focus), even the top
    // layer. So while a container is fullscreen the host lives inside it. A fullscreen <video> (or other
    // element that cannot hold children) gets a transparent modal <dialog>: the one top-layer element
    // Chrome keeps usable over it (the player's own controls are inert while the bar is shown there).
    const fs = document.fullscreenElement;
    const bare = !!fs && NO_CHILDREN.test(fs.localName);
    if (bare && !modal) {
      modal = document.createElement('dialog');
      for (const [k, v] of Object.entries({ ...BASE, inset: '0', width: '100%', height: '100%' })) modal.style.setProperty(k, v, 'important');
      modal.addEventListener('cancel', (e) => e.preventDefault());
      modal.addEventListener('close', raise);
    }
    const parent = !fs ? document.documentElement : bare ? modal! : fs;
    if (el.parentNode !== parent) parent.appendChild(el);
    if (modal && !bare) {
      const m = modal;
      modal = null;
      m.removeEventListener('close', raise);
      if (m.open) m.close();
      m.remove();
    }
    if (modal) {
      if (!modal.isConnected) document.documentElement.appendChild(modal);
      // showModal() moves focus into the dialog; keep it where it was inside the UI.
      const keep = root.activeElement as HTMLElement | null;
      try {
        if (!modal.open) modal.showModal();
      } catch {
        // No top layer here: nothing usable can be shown over the fullscreen element.
      }
      keep?.focus();
      set({ display: modal.open ? 'block' : 'none' });
      if (canPop && el.matches(':popover-open')) el.hidePopover();
      return;
    }
    set({ display: 'block' });
    if (!canPop) return;
    try {
      if (el.matches(':popover-open')) el.hidePopover();
      el.showPopover();
    } catch {
      // Not in a document that allows popovers (e.g. a detached test DOM): fixed + max z-index still applies.
    }
  };
  raise();
  return {
    el,
    root,
    set,
    raise,
    remove: () => {
      gone = true;
      el.remove();
      modal?.remove();
    },
  };
}

// The outline and the focus ring sit on the video itself: a light line with a dark keyline, so they show on any frame.
// The pill is a small ticket: the orange mark, a dotted perforation, then the word.
const CSS =
  ':host{all:initial}' +
  '.o{position:absolute;inset:0;box-sizing:border-box;border:1.5px solid rgb(0 0 0/.45);box-shadow:inset 0 0 0 1.5px rgb(255 255 255/.45);border-radius:6px;pointer-events:none;animation:f 180ms cubic-bezier(.2,0,0,1) both}' +
  '.p{all:initial;box-sizing:border-box;position:absolute;top:10px;left:10px;display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 12px 0 8px;' +
  `border-radius:6px;${GLASS};` +
  'color:#faf9f4;font:600 13px/1 system-ui,sans-serif;white-space:nowrap;cursor:pointer;pointer-events:auto;' +
  'box-shadow:0 8px 24px rgb(0 0 0/.45);animation:f 180ms cubic-bezier(.2,0,0,1) both;transition:background-color 140ms,border-color 140ms,scale 100ms}' +
  '.p:hover{background:rgb(52 42 47/.94);border-color:rgb(255 255 255/.24)}.p:active{scale:.97}' +
  '.p:focus-visible{outline:2px solid rgb(255 255 255/.9);outline-offset:2px;box-shadow:0 0 0 5px rgb(0 0 0/.55)}.mk{display:block;color:#ff895e;padding-right:6px;border-right:2px dotted #fff6}' +
  '@keyframes f{from{opacity:0}}' +
  '@media (pointer:coarse){.p{height:44px;padding:0 16px 0 12px}}' +
  `@media (prefers-reduced-transparency:reduce){.p{${GLASS_SOLID}}}` +
  '@media (prefers-reduced-motion:reduce){.p:active{scale:none}}' +
  '@media (forced-colors:active){.o{border-color:Highlight;box-shadow:none}.p{border-color:ButtonText;background:ButtonFace;color:ButtonText}}';

export interface Pill {
  readonly el: HTMLElement;
  place(rect: DOMRectReadOnly): void;
  /** Focus the pill's button (the picker moves focus to the first pill). */
  focus(): void;
  destroy(): void;
}

export function createPill(opts: { label: string; ariaLabel: string; onClick(): void }): Pill {
  const host = mountHost('momentsnip-pill', CSS, '<div class="o"></div><button class="p" type="button"></button>', {
    top: '0',
    left: '0',
    width: '0',
    height: '0',
  });
  const btn = host.root.querySelector('button')!;
  btn.innerHTML = MARK;
  btn.append(opts.label);
  btn.setAttribute('aria-label', opts.ariaLabel);
  const ac = new AbortController();
  btn.addEventListener('click', () => opts.onClick(), { signal: ac.signal });
  document.addEventListener('fullscreenchange', host.raise, { signal: ac.signal });
  return {
    el: host.el,
    place(r) {
      // Only the part in view from the top: a player scrolled half out of view keeps its button in view.
      const top = Math.max(r.top, 0);
      host.set({ left: `${r.left}px`, top: `${top}px`, width: `${r.width}px`, height: `${Math.max(r.bottom - top, 0)}px` });
    },
    focus() {
      btn.focus();
    },
    destroy() {
      ac.abort();
      host.remove();
    },
  };
}
