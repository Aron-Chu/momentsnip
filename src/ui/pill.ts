/**
 * The Clip pill and the video outline (DESIGN §6), plus the hardened host that
 * the bar reuses. Also bundled into the 3 KB boot script: keep it tiny, take
 * labels from the caller, import nothing heavy.
 */
import { MARK } from './icons';

/** The chooser can appear on several videos simultaneously. Avoid per-player blur. */
export const GLASS_SOLID = 'background:#241c21;border:1px solid #fff3';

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

// Reset host page styling in one declaration. Direction is excluded from "all".
// From Chrome 128 getBoundingClientRect is already zoomed by the page. Before it, a zoomed page gets no
// hover button (boot.ts finds something else at the point); the toolbar button works there.
const BASE: Record<string, string> = {
  all: 'initial',
  display: 'block',
  position: 'fixed',
  overflow: 'visible',
  'pointer-events': 'none',
  'z-index': '2147483647',
  'color-scheme': 'dark',
  direction: 'ltr',
};
const zoom = () => String(1 / parseFloat(getComputedStyle(document.documentElement).zoom || '1'));

/** The element whose shadow tree this is in. A link that left the page is its own root, and its `host` is a web address. */
export const hostOf = (e: Element): Element | null => (e.isConnected ? (e.getRootNode() as ShadowRoot).host : null);
/** The element around this one as the page draws it: its slot, its parent, or the host of its shadow root. */
export const above = (e: Element): Element | null => e.assignedSlot || e.parentElement || hostOf(e);

/**
 * What makes the rest of the page inert around `near`: a full-screen element or a modal dialog, also one
 * inside a shadow root, which the document itself cannot name. Our own UI is usable only inside it.
 */
function holder(near?: Element): Element | null {
  for (let e: Element | null | undefined = near; e; e = above(e)) {
    if (e.matches(':modal,:fullscreen')) return e;
  }
  return document.fullscreenElement;
}

/**
 * A custom-named host with a closed shadow root, appended as the last child of
 * <html> and shown in the top layer (DESIGN §3). The tag is only a name:
 * customElements is unavailable in isolated worlds. `near` is the video it belongs to.
 */
export function mountHost(tag: string, css: string, html: string, box: Record<string, string>, near?: Element): Host {
  const el = document.createElement(tag);
  const set = (props: Record<string, string>): void => {
    for (const k in props) el.style.setProperty(k, props[k]!, 'important');
  };
  set({ ...BASE, zoom: zoom() });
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
    const fs = holder(near);
    const bare = !!fs && NO_CHILDREN.test(fs.localName);
    if (bare && !modal) {
      modal = document.createElement('dialog');
      for (const [k, v] of Object.entries({ ...BASE, inset: '0', width: '100%', height: '100%' })) modal.style.setProperty(k, v, 'important');
      modal.addEventListener('cancel', (e) => e.preventDefault());
      modal.addEventListener('close', raise);
    }
    const parent = !fs ? document.documentElement : bare ? modal! : fs;
    if (el.parentNode !== parent) {
      parent.appendChild(el);
      // A closed dialog is not rendered, nor is anything in it.
      if (fs?.localName === 'dialog') fs.addEventListener('close', raise, { once: true });
    }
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
  '.o{position:absolute;inset:0;box-sizing:border-box;border:1.5px solid #00000073;box-shadow:inset 0 0 0 1.5px #ffffff73;border-radius:6px;pointer-events:none}' +
  '.p{all:initial;box-sizing:border-box;position:absolute;top:10px;left:10px;display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 12px 0 8px;' +
  `border-radius:6px;${GLASS_SOLID};` +
  'color:#faf9f4;font:600 13px/1 system-ui,sans-serif;white-space:nowrap;cursor:pointer;pointer-events:auto;' +
  'box-shadow:0 8px 24px #00000073}' +
  '.p:hover{background:#342a2ff0;border-color:#ffffff3d}' +
  '.p:focus-visible{outline:2px solid rgb(255 255 255/.9);outline-offset:2px;box-shadow:0 0 0 5px #0000008c}.mk{display:block;color:#ff895e;padding-right:6px;border-right:2px dotted #fff6}' +
  '@media (pointer:coarse){.p{height:44px;padding:0 16px 0 12px}}' +
  '@media (forced-colors:active){.o{border-color:Highlight}}';

export interface Pill {
  readonly el: HTMLElement;
  place(rect: DOMRectReadOnly): void;
  /** Focus the pill's button (the picker moves focus to the first pill). */
  focus(): void;
  destroy(): void;
}

export function createPill(opts: { label: string; ariaLabel: string; near?: Element; onClick(): void }): Pill {
  const host = mountHost('momentsnip-pill', CSS, '<div class="o"></div><button class="p" type="button"></button>', {
    top: '0',
    left: '0',
    width: '0',
    height: '0',
  }, opts.near);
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
      const top = Math.max(r.top,0), left = Math.max(r.left,0);
      const width = Math.min(r.right,innerWidth)-left;
      const height = Math.min(r.bottom,innerHeight)-top;
      // A button is absolutely positioned inside the host. A zero-height box
      // alone would leave the button over the next post.
      host.set({ display: width>=110 && height>=54 ? 'block' : 'none',
        left:left+'px', top:top+'px', width:Math.max(0,width)+'px', height:Math.max(0,height)+'px' });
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

// Passive hover has no player-sized box, animation or backdrop filter.
// A native fullscreen video must never become inert just from a hover.
export function hoverButton(x:number,y:number,right:boolean,click:()=>void,near?:Element):HTMLElement|undefined {
  const frame=holder(near);
  if (frame && NO_CHILDREN.test(frame.localName)) return;
  const el=document.createElement('momentsnip-pill');
  for(const [k,v] of Object.entries({...BASE,zoom:zoom(),left:x+'px',top:y+'px',width:'0',height:'0'})){
    el.style.setProperty(k,v,'important');
  }
  const root=el.attachShadow({mode:__PC_E2E__?'open':'closed'});
  const b=document.createElement('button');
  b.style.cssText='all:initial;display:flex;align-items:center;gap:6px;height:32px;padding:0 11px 0 8px;border-radius:8px;cursor:pointer;pointer-events:auto;background:#241c21;color:#faf9f4;font:600 13px system-ui;box-shadow:0 0 0 1px #fff5';
  if (right) b.style.transform='translateX(-100%)';
  b.innerHTML='<span aria-hidden="true" style="color:#ff895e">✂</span>';
  try {
    b.append(chrome.i18n.getMessage('pillClip')||'Clip');
    b.setAttribute('aria-label',chrome.i18n.getMessage('pillClipAria')||'Clip this video');
  } catch { return; }
  b.onclick=click;
  b.onfocus=()=>{b.style.outline='2px solid white';};
  b.onblur=()=>{b.style.outline='';};
  root.appendChild(b);
  el.setAttribute('popover','manual');
  (frame||document.documentElement).appendChild(el);
  try { el.showPopover(); } catch { el.remove();return; }
  return el;
}
