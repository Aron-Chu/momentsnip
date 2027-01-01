/**
 * The clip bar (DESIGN §3–7): a hardened top-layer host with a closed shadow
 * root, the timeline, two DOM sliders over the canvas, readouts, mode chip,
 * Save, Close/Cancel, notices and the saved toast. It never touches the
 * <video>: range changes go out through callbacks and the controller seeks.
 */
import type { BarAction, BarCallbacks, BarModel, BarState, ClipBar, ClipRange, RangeEdge } from '../shared/contracts';
import { clamp, LIMITS, PAGE_ESC } from '../shared/contracts';
import { t } from '../shared/i18n';
import { ariaTime, formatDuration, formatTime, round3 } from '../shared/time';
import { CHECK, CHEVRON, CLOSE, DOTS, DOWN, GEAR, PAUSE, PLAY } from './icons';
import { mountHost } from './pill';
import * as S from './scrub';
import { barCSS } from './styles.js';
const CSS = barCSS();
import { createTimeline, DARK, forcedPalette, G } from './timeline';
import { filmColumns, filmstrip, previewFrames } from './filmstrip';
import { autoZoomTarget, centreOn, fullView, panBy, span, tOf, wheelFactor, zoomAround, type FieldMap } from './view';

// Shadow-tree buttons have no form to submit, so they carry no type.
const HTML = `<div class="L"><section class="bar dock slim" data-kind="ready">
<div class="row">
<button class="btn ico play">${PLAY}</button>
<div class="tl"><svg class="pet" viewBox="0 0 96 90" aria-hidden="true" hidden><rect x="20" y="60" width="16" height="30" rx="8"/><rect x="58" y="60" width="16" height="30" rx="8"/><path d="M13 34L3 17Q0 7 12 10L38 19L55 6Q63 1 65 12L66 22Q90 24 93 45Q98 68 72 74H14Q2 68 3 54Q3 42 13 34Z"/><path/></svg><canvas aria-hidden="true"></canvas><div class="grp" role="group">
<div class="h" role="slider" tabindex="0"></div><div class="h" role="slider" tabindex="0"></div></div>
<div class="ro"><span class="in"><bdi dir="ltr"></bdi></span><span class="out"><bdi dir="ltr"></bdi></span></div></div>
<button class="btn ico settings">${GEAR}</button>
<button class="btn ico more" aria-expanded="false" aria-controls="ms-precision">${DOTS}</button>
<span class="end"><button class="btn quiet cancel" hidden></button><button class="btn ico close">${CLOSE}</button></span>
<button class="btn pri save" aria-describedby="pc-mode pc-msg"><span class="fill"></span><span class="lbl"></span><span class="len"><i class="sr"></i><bdi dir="ltr"></bdi></span></button></div>
<p class="stopm" hidden></p>
<div class="msgrow"><button class="whole" hidden></button><p class="msg" id="pc-msg"></p><span class="acts"></span><div class="toast" role="status" hidden><span class="ti"></span><span class="tt"></span><span class="acts tacts"></span></div></div>
<div class="precision" id="ms-precision" hidden><span class="qw"></span><label><span></span><input type="range" min="320" max="960" step="8"></label><button></button><small></small></div>
</section><span class="sr" aria-live="polite"></span><span class="sr" role="alert"></span></div>`;

/** Widest stop message, px: a sentence and Close (DESIGN §4). */
const STOP_W = 480;
/** Exit motion, ms (--sc-ui). */
const EXIT_MS = 140;
/** The dock with no message, and what a message adds, px: on one line, and under NARROW with the strip on its own. */
const REST = 90, REST_NARROW = 130, LINE = 40, LINE_NARROW = 64, NARROW = 720;
/** The strip is this much wider than the dock on each side, px: the two times stay inside the dock. */
const EDGE = 10;
/** The frame bubble over the strip, px. */
const PEEK_W = 164, PEEK_H = 116;

const busyKind = (s: BarState): boolean => s.kind === 'saving';

export function createClipBar(model: BarModel, cb: BarCallbacks, player?: HTMLVideoElement, near = player): ClipBar {
  const calls = cb;
  const m: BarModel = { ...model, range: { ...model.range } };
  const returnFocus = document.activeElement as HTMLElement | null;
  const host = mountHost('momentsnip-bar', CSS, HTML, { top: '0', left: '0', width: '100%', height: '100%' }, near);
  const root = host.root;
  const q = <T extends Element = HTMLElement>(s: string): T => root.querySelector(s) as T;
  const bar = q('.bar');
  const tlEl = q('.tl');
  const canvas = q<HTMLCanvasElement>('canvas');
  const hs = q('.h');
  const he = q('.h + .h');
  const whole = q<HTMLButtonElement>('.whole');
  const stopm = q('.stopm');
  /** Each edge: its time, which is also the tag it is dragged by, its slider on the strip, and its name. */
  const EDGES = [[q('.in bdi'), hs, 'start'], [q('.out bdi'), he, 'end']] as const;
  const roLen = q('.len bdi');
  const play = q<HTMLButtonElement>('.play');
  const qw = q('.qw');
  const save = q<HTMLButtonElement>('.save');
  const lbl = q('.lbl');
  const cancelBtn = q<HTMLButtonElement>('.cancel');
  const closeBtn = q<HTMLButtonElement>('.close');
  const msg = q('.msg');
  const acts = q('.acts');
  const toast = q('.toast');
  const tt = q('.tt');
  const ti = q('.ti');
  const tacts = q('.tacts');
  const live = q('[aria-live]');
  const alertEl = q('[role=alert]');

  // Static text.
  bar.ariaLabel = t('extName');
  q('.grp').ariaLabel = t('ariaGroup');
  hs.ariaLabel = t('ariaStart');
  he.ariaLabel = t('ariaEnd');
  const keys = t('rangeKeys');
  hs.title = he.title = keys;
  // Keep shortcuts available on the handles and on keyboard focus, without a third permanent line.
  const guidance = document.createElement('span');
  guidance.className = 'guide';
  guidance.textContent = ' ' + keys;
  for (const [at, key] of [['.len i', 'labelDuration'], ['.cancel', 'barCancel'],
    ['.whole', 'barWholeVideo'], ['.precision label span', 'barWidth'], ['.precision button', 'barFit'], ['.precision small', 'barTips'],
  ] as const) q(at).textContent = t(key);
  let playing: boolean | null = null;
  // While the selection plays the same control pauses it (the controller toggles): icon and name follow.
  const renderPlay = (): void => {
    const on = !!m.playingSelection;
    if (on === playing) return;
    playing = on;
    play.innerHTML = on ? PAUSE : PLAY;
    play.ariaLabel = t(on ? 'barPauseSelection' : 'barPlaySelection');
  };
  renderPlay();

  closeBtn.ariaLabel = t('barCloseAria');
  closeBtn.dataset.tip = t('barClose');

  const ac = new AbortController();
  const on = <K extends string>(el: EventTarget, type: K, fn: (e: never) => void, opts: AddEventListenerOptions = {}): void =>
    el.addEventListener(type, fn as EventListener, { ...opts, signal: ac.signal });

  const mqMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const reduced = () => mqMotion.matches || bar.hasAttribute('data-quiet');
  const mqForced = matchMedia('(forced-colors: active)');

  let gesture: S.Gesture | null = null;
  let pan: { pointerId: number } | null = null;
  /** The time under a press that did not move yet: letting go of it there types in it. */
  let tapped: HTMLElement | null = null;
  /** The pointer that started the drag or pan. Capture does not keep a second finger's events off the timeline. */
  let owner = 0;
  
  let focusInside = false;
  let menuOpen = false;
  let lastQuarter = 0;
  let announceTimer = 0;
  let placed: { rect: DOMRectReadOnly; vw: number; vh: number } | null = null;
  /** Where a tight bar scrolls to when it is next placed. */
  let jump: number | null = null;
  let destroyed = false;
  const more = q<HTMLButtonElement>('.more');
  const precision = q('.precision');
  const widthInput = q<HTMLInputElement>('.precision input');
  widthInput.ariaLabel = t("barWidth");
  const resetWidth = q<HTMLButtonElement>('.precision button');
  const settingsBtn = q('.settings');
  settingsBtn.ariaLabel = t('actionSettings');
  on(settingsBtn, 'click', async () => {
    try {
      const { barView } = await chrome.storage.local.get('barView');
      // A message that sends people to settings means the whole page: its switch is not on the back of the bar.
      if (m.state.kind !== 'stop' && !destroyed && !acts.querySelector('[data-id=open-settings]')) return back || turn(makeBack(barView ?? {}));
    } catch { /* The page of settings says what is wrong. */ }
    calls.onAction('open-settings');
  });
  let width = 0, touched = false;
  /** The dock alone, then with a line that says what to do, then with every tool. The dock never moves for them. */
  let level: 0 | 1 | 2 = 0;
  /** Nobody has saved a clip with this installation yet. */
  let first = false;
  /** The pictures of the section being saved, as they were when Save was pressed. */
  let piece: HTMLCanvasElement | undefined;
  let peek: HTMLElement | undefined;
  let looked: { x: number; time: number; near: number } | null = null;
  let syncScan: (() => void) | undefined;
  /** Long enough that a clip on the whole strip would put one edge on top of the other. */
  const isLong = () => m.windowEnd - m.windowStart >= 600;
  // X can report a sub-millisecond tail beyond the rounded selection.
  const coversWindow = (r: ClipRange) =>
    round3(r.start) <= round3(m.windowStart) && round3(r.end) >= round3(m.windowEnd);
  // In capture: a handle keeps its own keys from going further.
  on(bar, 'keydown', () => bar.classList.add('keys'), { capture: true });
  on(bar, 'pointerdown', () => bar.classList.remove('keys'));
  // Nobody can tell yet how it was opened: the focus shows until a pointer moves.
  bar.classList.add('keys');
  on(window, 'pointermove', () => bar.classList.remove('keys'), { once: true });
  on(more, 'click', () => {
    touched = true;
    setLevel(level === 2 ? 1 : 2);
  });
  if (player) {
    peek = document.createElement('div');
    peek.className = 'peek';
    peek.hidden = true;
    peek.setAttribute('aria-hidden', 'true');
    peek.innerHTML = '<canvas width="320" height="180"></canvas><span></span>';
    q('.L').append(peek);
  }
  // The tiles near a mouse grow, like a taskbar's. Over the strip none does: the edges stay where they are.
  const row = q('.row');
  let grown = false;
  const near01 = (e?: PointerEvent): void => {
    if (e && (e.buttons || e.pointerType !== 'mouse' || reduced())) return;
    // Measured first and written after, so a move costs one layout.
    const p = pet.getBoundingClientRect(), near = !!e && !tlEl.contains(e.target as Node);
    if (near || grown) {
      const tiles = [...row.querySelectorAll<HTMLElement>('.btn')];
      const away = tiles.map((tile) => {
        const b = tile.getBoundingClientRect();
        return near ? Math.max(0, Math.abs(e!.clientX - b.left - b.width / 2) - (b.width > 70 ? 32 : 0)) : 120;
      });
      tiles.forEach((tile, i) => tile.style.setProperty('--m', (Math.max(0, 1 - away[i]! / 120) ** 1.5).toFixed(2)));
      grown = near;
    }
    look(e ? (e.clientX - p.left - p.width / 2) / 24 : 0);
  };
  on(row, 'pointermove', near01);
  on(row, 'pointerleave', () => near01());
  // ---------------------------------------------------------------- the back: what is changed most (barView)
  // `back` is the side asked for: it is on show once the bar is half way round.
  let back: HTMLElement | undefined;
  /** Turns the bar over to `next`, or to its front. The other side is not there meanwhile. */
  function turn(next?: HTMLElement): void {
    const was = back;
    back = next;
    const swap = (): void => {
      if (destroyed) return;
      const focus = focusInside;
      was?.remove();
      if (next) bar.append(next);
      bar.classList.toggle('turned', !!next);
      again();
      const kind = m.state.kind;
      if (focus) (next?.querySelector<HTMLElement>(':not([hidden])>input:enabled') ?? (kind === 'stop' ? closeBtn : kind === 'saving' ? cancelBtn : settingsBtn)).focus();
    };
    if (reduced()) return swap();
    const side = (deg: number) => ({ transform: `perspective(900px) rotateX(${deg}deg)` });
    bar.animate([side(0), side(90)], { duration: 150, easing: 'ease-in' }).onfinish = () => {
      swap();
      bar.animate([side(-90), side(0)], { duration: 260, easing: 'cubic-bezier(.2,1.4,.4,1)' });
    };
  }
  /** Quiet mode and the mascot, as chosen in settings. Nobody meets the mascot without asking for it. */
  function dress(view?: Record<string, unknown>): void {
    const quiet = view?.quiet === true;
    bar.toggleAttribute('data-quiet', quiet);
    pet.toggleAttribute('hidden', quiet || view?.mascot !== true);
  }
  function makeBack(view: Record<string, unknown>): HTMLElement {
    const el = document.createElement('div'), row = '<label><span></span><input type="checkbox" role="switch"></label>';
    el.className = 'back';
    el.role = 'group';
    el.ariaLabel = t('popupTitle');
    el.innerHTML = row + '<label><span></span><select><option></option><option></option></select></label>' + row + row + row +
      '<p role="status"></p><button class="act"></button><button class="btn quiet"></button>';
    const say = el.querySelector('p')!, corner = el.querySelector('select')!;
    const [hover, quiet, detail, mascot] = el.querySelectorAll('input') as unknown as HTMLInputElement[];
    const [all, done] = el.querySelectorAll('button');
    ['hoverLabel', 'sideLabel', 'quietLabel', 'viewMode', 'mascotLabel'].forEach((k, i) => (el.querySelectorAll('span')[i]!.textContent = t(k)));
    corner.options[0]!.text = t('sideLeft');
    corner.options[1]!.text = t('sideRight');
    all!.textContent = t('settingsAll');
    done!.textContent = t('settingsDone');
    const show = (): void => {
      quiet!.checked = view.quiet === true;
      detail!.checked = view.detail === true;
      hover!.checked = view.hover !== false;
      mascot!.checked = view.mascot === true;
      corner.selectedIndex = +(view.right === true);
      hover!.disabled = mascot!.disabled = quiet!.checked;
      corner.disabled = quiet!.checked || !hover!.checked;
      hover!.parentElement!.hidden = corner.parentElement!.hidden = !m.allSites;
      dress(view);
    };
    show();
    on(el, 'change', async () => {
      const next = { hover: hover!.checked, right: !!corner.selectedIndex, quiet: quiet!.checked, detail: detail!.checked, mascot: mascot!.checked };
      let text = '';
      try {
        const { barView } = await chrome.storage.local.get('barView');
        await chrome.storage.local.set({ barView: { ...barView, ...next } });
        view = next;
      } catch {
        text = t('viewError');
      }
      setText(say, text);
      show();
    });
    on(all!, 'click', () => calls.onAction('open-settings'));
    on(done!, 'click', () => turn());
    return el;
  }

  /** Places the bar again where it is. */
  function again(): void {
    if (placed) place(placed.rect, { width: placed.vw, height: placed.vh });
  }
  function setLevel(next: 0 | 1 | 2): void {
    level = next;
    bar.classList.toggle('slim', !next);
    bar.classList.toggle('tools', next === 2);
    precision.hidden = next < 2;
    more.setAttribute('aria-expanded', String(next === 2));
    more.ariaLabel = t(next === 2 ? 'barLess' : 'barMore');
    hidePeek();
    again();
    // In a tiny window the strip and its two times stay in view. Only the tools, which were asked for, scroll in.
    if (next === 2 && bar.classList.contains('tight')) precision.scrollIntoView({ block: 'nearest' });
    else bar.scrollTop = 0;
  }
  /** A first real change on the strip brings the line under it. Never the tools. */
  const wake = (): void => {
    if (!level && !destroyed) setLevel(1);
  };
  setLevel(0);
  // Keep the track under the pointer until release. Keyboard input commits
  // immediately. Re-centring during a drag otherwise moves the thumb away.
  function showWidth(w: number) {
    const text = Math.round(w) + ' px';
    widthInput.setAttribute('aria-valuetext', text);
    q('.precision label span').textContent = t('barWidth') + ' · ' + text;
  }
  on(widthInput, 'input', () => { touched = true; showWidth(widthInput.valueAsNumber); });
  on(widthInput, 'change', () => { width = widthInput.valueAsNumber; again(); });
  on(resetWidth, 'click', () => { touched = true; width = 0; again(); });
  // Apply the local effects preference without disturbing an active gesture.
  // Accept only bounded local preferences. A late read must never
  // disturb an interaction or resurrect a closed bar.
  try {
    const view = chrome.storage.local.get(['barView', 'clipped']);
    // Until the answer is in, nobody knows whether this may move: the bar waits unseen, but takes focus.
    bar.setAttribute('data-quiet','');
    bar.classList.add('wait');
    void view.then(({barView, clipped}) => {
      if (destroyed) return;
      dress(barView);
      if (!reduced() && m.state.kind !== 'stop') bar.classList.add('enter');
      // Until a first clip was saved, the bar opens with its controls and says what to do.
      first = !!player && !clipped && m.state.kind !== 'stop';
      bar.classList.toggle('first', first);
      renderMessage();
      if (!(barView || first) || touched || gesture || pan || busyKind(m.state)) return;
      const n = barView?.width;
      width = Number.isSafeInteger(n) && n >= 320 && n <= 960 ? n : 0;
      setLevel(barView?.detail === true ? 2 : first ? 1 : level);
    }).catch(() => {}).finally(() => bar.classList.remove('wait'));
    // Its place can change later (scrolling, full screen): that is not another opening.
    on(canvas, 'animationend', () => bar.classList.remove('enter'));
  } catch { /* Fall back to fitting the player. */ }

  /** How wide the two times are, px. */
  const chips = [0, 0];

  // ---------------------------------------------------------------- the mascot
  // Off until someone turns it on. It stands on the film between the two times and goes where the selection goes. It
  // has no control of its own: everything it shows is also said in words.
  const pet = q<SVGElement>('.pet'), eyes = pet.lastElementChild!;
  const face = (glad: boolean): void => eyes.setAttribute('d', glad
    ? 'M43 52a6 7 0 0 1 12 0h-3.4a2.6 3.4 0 0 0-5.2 0zM63 52a6 7 0 0 1 12 0h-3.4a2.6 3.4 0 0 0-5.2 0z'
    : 'M44 44a5 5 0 0 1 10 0v7a5 5 0 0 1-10 0zM64 44a5 5 0 0 1 10 0v7a5 5 0 0 1-10 0z');
  face(false);
  const look = (x: number): void => pet.style.setProperty('--l', clamp(x, -5, 5).toFixed(1));
  const act = (el: Element, transform: string[], duration: number, more?: KeyframeAnimationOptions): void => {
    if (!reduced()) el.animate?.({ transform }, { duration, easing: 'ease-out', ...more });
  };
  const blink = (): void => act(eyes, ['none', 'scaleY(.1)', 'none'], 170);
  const hop = (): void => act(pet, ['none', 'translateY(-11px)', 'none'], 300, { iterations: 2 });
  /** The two times come down on the film as the save starts. */
  const snip = (): void => {
    for (const [time] of EDGES) act(time, ['none', 'translateY(-9px)', 'translateY(5px)', 'none'], 380);
    act(pet, ['none', 'translateY(-8px)', 'translateY(6px)', 'none'], 380);
  };
  const filmLife = new AbortController();
  let cellCount = 0;
  const film = player ? filmstrip(player, filmLife.signal, () => {
    timeline.kick();
    drawPeek();
    syncScan?.();
  }, () => cellCount || filmColumns(fieldMap().width), () => !busyKind(m.state)) : undefined;
  const timeline = createTimeline(canvas, {
    film,
    reducedMotion: reduced,
    onFrame: ({ xa, xb }) => {
      // The two sliders keep 16 px between them, however short the clip is.
      const offset = Math.max(0, 16 - (xb - xa)) / 2;
      // When both edges fall beyond the same end of a zoomed view,
      // separate them inward so the complete hit targets stay on the bar.
      const high = timeline.map().width + G.pad;
      const pa = clamp(xa - offset, G.pad, high - 16);
      const pb = clamp(xb + offset, pa + 16, high);
      const ta = `translateX(${pa.toFixed(1)}px)`;
      const tb = `translateX(${pb.toFixed(1)}px)`;
      if (hs.style.transform !== ta) hs.style.transform = ta;
      if (he.style.transform !== tb) he.style.transform = tb;
      // Each time stands on its corner of the clip, the start's to the left and the end's to the right, and neither
      // over the other.
      const wide = high + G.pad - EDGE - chips[1]!, at = clamp(pa - chips[0]!, EDGE, Math.max(EDGE, wide - chips[0]! - 6));
      const to = Math.max(at + chips[0]! + 6, Math.min(pb, wide));
      for (const [i, x] of [at, to].entries()) EDGES[i]![0].parentElement!.style.transform = `translateX(${x.toFixed(1)}px)`;
      // The mascot stands between the times, or on top of them over a short clip. A save walks it across.
      const from = at + chips[0]!, room = to - from - 44;
      const along = m.state.kind === 'saving' ? clamp(m.state.fraction, 0, 1) : .5;
      pet.style.translate = room > 0 ? `${(from + 22 + room * along).toFixed(1)}px` : `${((from + to) / 2).toFixed(1)}px -29px`;
    },
  });

  // ---------------------------------------------------------------- helpers
  const setText = (el: Element, s: string): void => {
    if (el.textContent !== s) el.textContent = s;
  };
  const setAttr = (el: Element, name: string, v: string | null): void => {
    if (v === null) el.removeAttribute(name);
    else if (el.getAttribute(name) !== v) el.setAttribute(name, v);
  };
  const win = (): [number, number] => {
    const ws = Number.isFinite(m.windowStart) ? m.windowStart : 0;
    const we = Number.isFinite(m.windowEnd) && m.windowEnd > ws ? m.windowEnd : ws + 1;
    return [ws, we];
  };
  const limits = (): S.KeyCtx['limits'] => ({ min: LIMITS.minClip, max: m.maxClip });
  const keyCtx = (): S.KeyCtx => ({ window: win(), limits: limits() });
  const fieldMap = (): FieldMap => timeline.map();
  // Only releasing an edge snaps. Do not copy a multi-hour playlist on every pointer move.
  // Never to the playhead: the drag moves it itself, so a quick release would stick to an older preview frame.
  const scrubCtx = (snap = false): S.ScrubCtx => ({
    ...keyCtx(),
    map: fieldMap(),
    marks: snap ? [...timeline.scene.segments, ...timeline.scene.chapters] : [],
  });
  const current = (): ClipRange => (gesture && gesture.kind !== 'dead' ? gesture.range : m.range);
  const locked = (): boolean => m.state.kind === 'stop' || (m.state.kind === 'saving' && !m.state.free);
  const lengthIssue = (r: ClipRange): 'short' | 'long' | null => {
    const len = r.end - r.start;
    return len < LIMITS.minClip - 1e-6 ? 'short' : len > m.maxClip + 1e-6 ? 'long' : null;
  };

  const say = (s: string): void => {
    live.textContent = '';
    live.textContent = s;
  };

  // ---------------------------------------------------------------- range
  const sizes = [0, 0];
  function readouts(r: ClipRange, hot: RangeEdge | null): void {
    if (hot) look(hot === 'start' ? -5 : 5);
    for (const [i, [el, , edge]] of EDGES.entries()) {
      // Never over what is being typed there. Thousandths only for a time that has them and stands still.
      if (el !== root.activeElement) setText(el, formatTime(r[edge], { tenths: true, precise: !hot, forceHours: win()[1] >= 3600 }));
      // Digits are all as wide as each other, so only a longer time is measured again.
      if (sizes[i] !== el.textContent!.length) {
        sizes[i] = el.textContent!.length;
        chips[i] = el.offsetWidth;
        timeline.kick();
      }
      el.classList.toggle('hot', hot === edge || hot === 'both');
    }
    setText(roLen, formatDuration(r.end - r.start));
    q('.len').classList.toggle('bad', !!lengthIssue(r));
    const kc = keyCtx();
    aria(hs, r.start, S.edgeBounds(r, 'start', kc));
    aria(he, r.end, S.edgeBounds(r, 'end', kc));
  }

  function aria(h: HTMLElement, v: number, [lo, hi]: [number, number]): void {
    setAttr(h, 'aria-valuenow', String(round3(v)));
    setAttr(h, 'aria-valuemin', String(lo));
    setAttr(h, 'aria-valuemax', String(hi));
    setAttr(h, 'aria-valuetext', ariaTime(v));
    setAttr(h, 'aria-disabled', locked() ? 'true' : null);
  }

  function announceRange(): void {
    clearTimeout(announceTimer);
    announceTimer = window.setTimeout(() => {
      const r = m.range;
      say(t('ariaDuration', [ariaTime(r.start), ariaTime(r.end), ariaTime(r.end - r.start)]));
    }, 500);
  }

  /** A finished change from the keyboard or a gesture. */
  function commit(r: ClipRange, edge: RangeEdge, how: 'settle' | 'jump'): void {
    m.range = { ...r };
    timeline.setRange(r, how, edge);
    readouts(r, null);
    renderMessage();
    calls.onRangeChange({ ...r }, edge, 'commit');
    announceRange();
  }

  function keepEdgeInView(time: number): void {
    const v = timeline.target();
    if (time < v.start || time > v.end) timeline.zoomTo(centreOn(v, time, ...win()), false);
  }

  // ---------------------------------------------------------------- pointer
  // The canvas box is read once per drag or pan (no forced layout per move) and dropped when it ends
  // or when place() moves the bar; a drag still running then caches the new box on its next move.
  let box: DOMRect | null = null;
  const rect = (): DOMRect => {
    if (box) return box;
    const b = canvas.getBoundingClientRect();
    if (gesture || pan) box = b;
    return b;
  };
  const localX = (e: PointerEvent | WheelEvent): number => e.clientX - rect().left;
  const localY = (e: PointerEvent): number => e.clientY - rect().top;
  const foreign = (e: PointerEvent): boolean => (gesture !== null || pan !== null) && e.pointerId !== owner;
  const midX = (el: Element): number => {
    const b = el.getBoundingClientRect();
    return b.left + b.width / 2;
  };

  on(tlEl, 'pointerdown', (e: PointerEvent) => {
    touched = true;
    if (e.button !== 0 || locked() || gesture || pan) return;
    const tag = (e.target as Element).closest('.ro span');
    // Where a time is being typed, a press places the caret.
    if (tag?.contains(root.activeElement)) return;
    const held = tag && EDGES[+(tag.className === 'out')]!;
    tapped = held && held[0];
    hidePeek();
    box = canvas.getBoundingClientRect();
    const x = localX(e);
    tlEl.setPointerCapture(e.pointerId);
    e.preventDefault();
    owner = e.pointerId;
    if (!held && localY(e) < 12 && timeline.zoomed()) {
      pan = { pointerId: e.pointerId };
      panTo(x);
      return;
    }
    // A 44 px touch target is wider than the 16 px the pills keep between them, and the end handle lies on top:
    // the press takes the handle whose pill is nearer, so both stay reachable at their visible centres.
    const handle = held ? held[1] : (e.target as Element).closest('.h') && (Math.abs(e.clientX - midX(hs)) <= Math.abs(e.clientX - midX(he)) ? hs : he);
    const hit: S.Hit = handle === hs ? 'start' : handle === he ? 'end' : 'field';
    if (handle) (handle as HTMLElement).focus({ preventScroll: true });
    const kind = (e.pointerType === 'touch' || e.pointerType === 'pen' ? e.pointerType : 'mouse') as S.PointerKind;
    gesture = S.press(m.range, x, hit, kind, e.timeStamp, scrubCtx());
    if (!handle && gesture.anchor > m.range.start && gesture.anchor < m.range.end &&
        !coversWindow(m.range)) gesture.slide = true;
    timeline.setHover(null);
  });

  on(tlEl, 'pointermove', (e: PointerEvent) => {
    if (foreign(e)) return;
    const x = localX(e);
    if (pan) {
      panTo(x);
      return;
    }
    if (!gesture) {
      if (locked()) return;
      const over = x >= G.pad - 4 && x <= canvas.clientWidth - G.pad + 4 && !(e.target as Element).closest('.ro');
      timeline.setHover(over ? x : null);
      tlEl.classList.toggle('pan', timeline.zoomed() && localY(e) < 12);
      if (over) showPeek(e.clientX, clamp(tOf(fieldMap(), x), ...win()));
      else hidePeek();
      return;
    }
    if (tapped && Math.abs(x - gesture.downX) < 4) return;
    tapped = null;
    if (!S.move(gesture, x, e.timeStamp, scrubCtx())) return;
    timeline.setRange(gesture.range, 'drive', gesture.edge);
    timeline.setOver(gesture.over);
    readouts(gesture.range, gesture.slide ? 'both' : gesture.edge);
    calls.onRangeChange({ ...gesture.range }, gesture.edge, 'drag');
    // The controls grow under the finger while it drags.
    if (gesture.kind !== 'pending' && gesture.kind !== 'dead') wake();
  });

  const endPointer = (e: PointerEvent, cancelled: boolean): void => {
    if (foreign(e)) return;
    const x = localX(e);
    box = null;
    pan = null;
    const g = gesture;
    if (!g) return;
    gesture = null;
    if (cancelled) return restore(g);
    if (tapped) return tapped.focus();
    timeline.setOver(0);
    const res = S.release(g, x, e.altKey, scrubCtx(!e.altKey));
    if (res.kind === 'seek') calls.onSeek?.(res.time);
    else if (res.kind === 'commit') {
      const moved = !S.sameRange(res.range, g.before) || g.kind === 'dead';
      if (moved) {
        commit(res.range, res.edge, 'settle');
        frameRange(res.range, true);
      } else readouts(m.range, null);
    }
    syncWhole();
    if (res.kind !== 'none') wake();
  };
  on(tlEl, 'pointerup', (e: PointerEvent) => endPointer(e, false));
  on(tlEl, 'pointercancel', (e: PointerEvent) => endPointer(e, true));
  on(tlEl, 'lostpointercapture', (e: PointerEvent) => {
    if (gesture || pan) endPointer(e, true);
  });
  on(tlEl, 'pointerleave', () => {
    timeline.setHover(null);
    hidePeek();
  });

  function restore(g: S.Gesture): void {
    gesture = null;
    timeline.setOver(0);
    if (g.kind === 'draw' || g.kind === 'handle') {
      const before = S.cancel(g);
      m.range = { ...before };
      timeline.setRange(before, 'settle', 'both');
      readouts(before, null);
      calls.onRangeChange({ ...before }, 'both', 'commit');
    }
  }

  function panTo(x: number): void {
    const rail = timeline.railMap();
    timeline.zoomTo(centreOn(timeline.target(), tOf(rail, x), ...win()), false);
  }

  on(
    tlEl,
    'wheel',
    (e: WheelEvent) => {
      const zoom = e.ctrlKey || e.metaKey;
      // The page scrolls under a plain wheel. Only Ctrl zooms, and a sideways wheel moves a strip that is zoomed in.
      if (locked() || gesture || (!zoom && (Math.abs(e.deltaX) <= Math.abs(e.deltaY) || !timeline.zoomed()))) return;
      e.preventDefault();
      hidePeek();
      const map = fieldMap();
      const v = timeline.target();
      if (!zoom) {
        timeline.zoomTo(panBy(v, (e.deltaX / map.width) * span(v), ...win()), false);
      } else {
        const at = tOf(map, localX(e));
        timeline.zoomTo(zoomAround(v, at, wheelFactor(e.deltaY, e.deltaMode), ...win()), false);
      }
      syncWhole();
      if (timeline.zoomed()) wake();
    },
    { passive: false },
  );

  on(whole, 'click', () => {
    timeline.zoomTo(fullView(...win()), true);
    syncWhole();
  });
  on(whole, 'pointerdown', (e: PointerEvent) => e.stopPropagation());

  function syncWhole(): void {
    whole.hidden = !timeline.zoomed() || locked();
  }

  // ---------------------------------------------------------------- keyboard
  function setEdge(edge: 'start' | 'end', time: number): void {
    wake();
    const next = S.setEdgeAt(m.range, edge, time, keyCtx());
    if (S.sameRange(next, m.range)) return;
    commit(next, S.movedEdge(m.range, next), 'settle');
    keepEdgeInView(next[edge]);
  }

  for (const [time, h, edge] of EDGES) {
    // Each time can be typed over once it is clicked: Enter sets it, and leaving it any other way puts it back.
    time.contentEditable = 'plaintext-only';
    time.role = 'textbox';
    time.ariaLabel = h.ariaLabel;
    time.title = t('timeHint');
    on(time, 'focus', () => getSelection()?.selectAllChildren(time));
    on(time, 'blur', () => readouts(current(), null));
    on(time, 'keydown', (e: KeyboardEvent) => {
      // The page's own shortcuts must not see what is typed here.
      e.stopPropagation();
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const to = time.textContent!.split(':').reduce((sum, part) => sum * 60 + parseFloat(part.replace(',', '.')), 0);
      h.focus();
      if (!locked() && to >= 0) setEdge(edge, to);
    });
    on(h, 'keydown', (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey || locked()) return;
      const next = S.keyRange(m.range, edge, e.key, e.shiftKey, keyCtx());
      if (!next) return;
      e.preventDefault();
      e.stopPropagation();
      if (S.sameRange(next, m.range)) return;
      wake();
      commit(next, edge, 'jump');
      keepEdgeInView(next[edge]);
      syncWhole();
    });
  }

  on(bar, 'keydown', (e: KeyboardEvent) => {
    if (e.altKey || e.ctrlKey || e.metaKey) {
      return;
    }
    // While the bar has focus the page's own player shortcuts (K, F, M, arrows) must not act on its keys too.
    e.stopPropagation();
    if (e.target === widthInput || back) return;
    const target = e.target as Element;
    const onButton = target.closest('button');
    const k = e.key;
    if (k === 'Enter' && e.repeat && onButton) {
      e.preventDefault();
      return;
    }
    if (menuOpen && target.closest('.menu')) return menuKey(e);
    if (k === 'Enter' && !onButton) {
      e.preventDefault();
      if (!level && m.state.kind === 'ready') return setLevel(1);
      trySave();
    } else if (k === ' ' && !onButton) {
      e.preventDefault();
      if (!locked() && !e.repeat) calls.onPlaySelection();
    } else if (/^[io]$/i.test(k) && !e.shiftKey && !locked()) {
      e.preventDefault();
      // The frame on show now: `playhead` follows four times a second at best.
      setEdge(/i/i.test(k) ? 'start' : 'end', near?.currentTime ?? m.playhead);
    }
  });

  // Esc (DESIGN §6): only while our UI has focus or the pointer, or a drag runs; never from page fields or dialogs.
  on(
    window,
    'keydown',
    (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // An open list on the back shuts by itself, and only the list.
      if (back && root.activeElement?.localName === 'option') return e.stopImmediatePropagation();
      const ours = e.composedPath().includes(host.el);
      if (!ours && !gesture && !pan) {
        if (!bar.matches(':hover')) return;
        if ((e.target as Element).closest?.(PAGE_ESC)) return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      const typing = EDGES.find(([time]) => time === root.activeElement);
      if (gesture) {
        restore(gesture);
      } else if (pan) pan = null;
      else if (menuOpen) closeMenu(true);
      else if (back) turn();
      else if (typing) typing[1].focus();
      // A save that goes on by itself outlives the bar; only one that needs the bar is cancelled.
      else if (closeBtn.hidden) calls.onCancel();
      else if (level > 1) {
        if (precision.contains(root.activeElement)) more.focus();
        setLevel(1);
      }
      else calls.onClose();
    },
    { capture: true },
  );
  on(root, 'focusin', () => (focusInside = true));
  on(root, 'focusout', (e: FocusEvent) => (focusInside = !!(e.relatedTarget && root.contains(e.relatedTarget as Node))));

  // ---------------------------------------------------------------- buttons
  // When no source could be matched, the only useful press is the
  // notice's explicit retry. Do not present two active ways to do it.
  function trySave(): void {
    if (busyKind(m.state) || m.state.kind === 'stop') return;
    const issue = lengthIssue(m.range);
    if (issue) {
      alertEl.textContent = msg.textContent;
      return;
    }
    stopScan?.();
    calls.onSave();
  }
  on(save, 'click', trySave);
  let stopScan: (() => void) | undefined;
  if (player) {
    const scan = document.createElement('button');
    scan.textContent = t('previewFrames');
    scan.title = t('previewFramesHint');
    scan.setAttribute('aria-description', scan.title);
    precision.prepend(scan);
    const available = () => Number.isFinite(player.duration) && player.duration > 0 && !player.mediaKeys &&
      !player.srcObject && player.seekable.length === 1 && player.seekable.start(0) <= 0.1 &&
      player.seekable.end(0) >= player.duration - 0.1;
    const sync = syncScan = () => { scan.hidden = !!film?.reads() || !available(); };
    sync();
    for (const name of ['loadeddata','durationchange','progress','emptied']) on(player, name, sync);
    stopScan = previewFrames(player, scan, filmLife.signal, () => {
      timeline.zoomTo(fullView(...win()), false);
      syncWhole();
      cellCount = Math.min(player.videoHeight >= 2160 ? 5 : 10, filmColumns(fieldMap().width));
      return cellCount;
    }, () => !!placed && !gesture && !m.playingSelection && m.state.kind === 'ready', t('previewFramesStop'), cb.onFrameSeek);
  }
  on(play, 'click', () => !locked() && calls.onPlaySelection());
  on(closeBtn, 'click', () => calls.onClose());
  on(cancelBtn, 'click', () => calls.onCancel());
  const onActionClick = (e: MouseEvent): void => {
    const b = (e.target as Element).closest<HTMLElement>('[data-id]');
    if (b) stopScan?.();
    if (b) calls.onAction(b.dataset.id as BarAction['id']);
  };
  on(acts, 'click', onActionClick);
  on(tacts, 'click', onActionClick);

  // ---------------------------------------------------------------- mode chip + quality menu
  let chipSig = '';
  function renderChip(): void {
    qw.hidden = m.mode === 'none';
    bar.classList.toggle('copying', !qw.hidden);
    const menu = m.heights.length > 1;
    const sig = [m.mode, m.modeDetail, menu, m.height, m.heights.join(',')].join('|');
    if (sig === chipSig) return;
    chipSig = sig;
    menuOpen = false;
    if (qw.hidden) return qw.replaceChildren();
    const chip = document.createElement(menu ? 'button' : 'span');
    chip.className = 'chip';
    // The chip is the one flexible item in the control row: its text truncates, the full text stays in its name and title.
    const ct = document.createElement('span');
    ct.className = 'ct';
    // Save's description: the mode says how the clip is made.
    ct.id = 'pc-mode';
    ct.append(t('modeFast'));
    if (m.modeDetail) {
      const em = document.createElement('em');
      em.textContent = ` · ${m.modeDetail}`;
      ct.append(em);
    }
    chip.append(ct);
    chip.title = `${ct.textContent}
${t('modeFastHint')}`;
    // A height picked with Enter re-renders the chip it just focused: focus moves to the new one, unless the user left the control.
    const refocus = qw.contains(root.activeElement);
    qw.replaceChildren(chip);
    if (!menu) return;
    const b = chip as HTMLButtonElement;
    b.insertAdjacentHTML('beforeend', CHEVRON);
    b.setAttribute('aria-haspopup', 'menu');
    b.setAttribute('aria-expanded', 'false');
    const list = document.createElement('div');
    list.className = 'menu';
    list.setAttribute('role', 'menu');
    list.ariaLabel = t('labelQuality');
    list.hidden = true;
    for (const h of [null, ...m.heights]) {
      const item = document.createElement('button');
      item.setAttribute('role', 'menuitemradio');
      item.setAttribute('aria-checked', String(h === m.height));
      item.tabIndex = -1;
      // Every item carries the check; CSS shows it only on the checked one, so the labels stay aligned.
      item.innerHTML = CHECK;
      // "Highest available" names the height it resolves to, the one the chip shows.
      const best = m.heights[0];
      item.append(h !== null ? t('qualityHeight', String(h)) : best ? t('qualityBestHeight', String(best)) : t('qualityBest'));
      on(item, 'click', () => {
        closeMenu(true);
        calls.onHeight(h);
      });
      list.append(item);
    }
    qw.append(list);
    on(b, 'click', () => (menuOpen ? closeMenu(true) : openMenu()));
    if (refocus) b.focus();
  }
  function openMenu(): void {
    if (busyKind(m.state)) return;
    const list = qw.querySelector<HTMLElement>('.menu');
    if (!list) return;
    menuOpen = true;
    list.hidden = false;
    // The menu opens above the chip. A scrolling bar clips what leaves it: there the menu takes the side
    // with more room when it does not fit above, and scrolls when it fits neither.
    list.classList.remove('down');
    list.style.maxHeight = '';
    if (bar.classList.contains('tight')) {
      const b = bar.getBoundingClientRect();
      const c = qw.getBoundingClientRect();
      const up = c.top - b.top - 8;
      const down = b.bottom - c.bottom - 8;
      if (list.offsetHeight > up && down > up) list.classList.add('down');
      list.style.maxHeight = `${Math.max(up, down)}px`;
    }
    qw.querySelector('.chip')!.setAttribute('aria-expanded', 'true');
    (list.querySelector<HTMLElement>('[aria-checked=true]') ?? list.querySelector<HTMLElement>('button'))?.focus();
  }
  function closeMenu(refocus: boolean): void {
    const list = qw.querySelector<HTMLElement>('.menu');
    if (!list || !menuOpen) return;
    menuOpen = false;
    list.hidden = true;
    const chip = qw.querySelector<HTMLElement>('.chip')!;
    chip.setAttribute('aria-expanded', 'false');
    if (refocus) chip.focus();
  }
  function menuKey(e: KeyboardEvent): void {
    const items = [...qw.querySelectorAll<HTMLElement>('.menu button')];
    const i = items.indexOf(root.activeElement as HTMLElement);
    const to = ({ ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: -1 } as Record<string, number>)[e.key];
    if (to !== undefined) {
      e.preventDefault();
      items.at(to % items.length)?.focus();
    } else if (e.key === 'Tab') closeMenu(false);
  }
  // A press away from the chip and its menu closes the menu. The root is closed, so outside it the event path
  // ends at the host: the document dismisses presses outside the bar, the root those inside it but not on .qw.
  on(document, 'pointerdown', (e: PointerEvent) => {
    if (menuOpen && !e.composedPath().includes(host.el)) closeMenu(false);
  }, { capture: true });
  on(root, 'pointerdown', (e: PointerEvent) => {
    if (menuOpen && !(e.target as Element).closest('.qw')) closeMenu(false);
  }, { capture: true });

  // ---------------------------------------------------------------- state
  let prevKind: BarState['kind'] | '' = '';
  let prevState: BarState | null = null;

  function renderMessage(): void {
    const s = m.state;
    let text = (first ? t('firstSteps') + ' ' : '') + t('rightsLine');
    let tone = '';
    const issue = lengthIssue(m.range);
    if (s.kind === 'notice') {
      text = s.message;
      tone = s.tone;
    } else if (issue && !busyKind(s)) {
      text =
        issue === 'short'
          ? t('noticeTooShort', formatDuration(LIMITS.minClip))
          : t('noticeTooLong', formatDuration(m.maxClip));
      tone = 'warn';
    } else if (m.waiting! < 0) {
      text = t('setAsideFailed');
      tone = 'error';
    } else if (s.kind === 'saving' && s.free) text = t('savingNext');
    const ready = s.kind === 'ready' && !issue;
    msg.tabIndex = s.kind === 'ready' || s.kind === 'notice' ? 0 : -1;
    if (ready && m.waiting! > 0) text = t('stillSaving') + ' ' + text;
    if (ready) {
      if (msg.lastChild !== guidance || msg.firstChild!.textContent !== text) msg.replaceChildren(text, guidance);
    } else setText(msg, text);
    setAttr(msg, 'data-tone', tone || null);
    setAttr(save, 'aria-disabled', issue || busyKind(s) ? 'true' : null);
  }

  function renderActions(el: Element, list: readonly BarAction[]): void {
    const next = el.cloneNode() as Element;
    for (const a of list) {
      const b = document.createElement('button');
      b.className = 'act' + (a.primary ? ' primary' : '');
      b.dataset.id = a.id;
      b.textContent = a.label;
      next.append(b);
    }
    // Other words beside the same buttons: a press or the focus on one of them is not lost.
    if (!next.isEqualNode(el)) el.replaceChildren(...next.children);
  }

  function renderState(): void {
    const s = m.state;
    const kind = s.kind;
    const changed = prevState !== s;
    // Read before anything below hides the focused control.
    const hadFocus = focusInside || root.activeElement !== null;
    bar.dataset.kind = kind;
    bar.classList.toggle('dock', kind !== 'stop');
    if (kind !== 'ready') {
      hidePeek();
      // A save, a notice or its result always needs the line. update() places the bar after this.
      if (!level && kind !== 'stop') {
        const at = placed;
        placed = null;
        setLevel(1);
        placed = at;
      }
    }
    // The stop is one row, with what can be done about it on a line of its own: Tab goes as the eye does.
    if (kind === 'stop') q('.row').append(settingsBtn, q('.end'), acts);
    if (kind !== 'ready') stopScan?.();
    if (kind === 'stop') filmLife.abort();
    const busy = busyKind(s);
    const isLocked = locked();
    tlEl.classList.toggle('lock', isLocked);
    timeline.setLocked(isLocked);
    if (isLocked) timeline.setHover(null);

    // Save label and progress fill.
    let label = t(m.checkingSource ? 'savingStart' : 'barSave');
    let fraction = 0;
    if (s.kind === 'saving') {
      fraction = clamp(s.fraction, 0, 1);
      label = fraction > 0 ? t('savingProgress', String(Math.round(fraction * 100))) : t(s.fraction < 0 ? 'savingWait' : 'savingStart');
    }
    timeline.setLit(busy ? fraction : 1);
    setText(lbl, label);
    setAttr(save, 'aria-busy', busy ? 'true' : null);
    save.style.setProperty('--p', fraction.toFixed(3));
    cancelBtn.hidden = !busy;
    closeBtn.hidden = busy && isLocked;
    renderMessage();

    if (changed) {
      // What a save says comes after the range it was asked for, never the other way round.
      if (kind !== prevKind) clearTimeout(announceTimer);
      // The page can show another film before the save ends: the receipt keeps what was asked for.
      if (kind !== prevKind) {
        face(kind === 'saved');
        if (kind === 'saved') hop();
        else blink();
        if (kind === 'saving') {
          piece = timeline.cut();
          snip();
        }
      }
      timeline.kick();
      // Progress in quarters.
      if (busy) {
        const quarter = Math.floor(fraction * 4);
        if (quarter > 0 && quarter < 4 && quarter !== lastQuarter) say(t('ariaProgress', String(quarter * 25)));
        lastQuarter = quarter;
      } else lastQuarter = 0;

      // A new notice or stop replaces the one shown (e.g. DRM found after a blocked-host stop): re-render it too.
      if (kind !== prevKind || ((s.kind === 'notice' || s.kind === 'stop') && prevState?.kind === s.kind)) {
        // A previous failure no longer describes the active action.
        if (s.kind !== 'stop' && (s.kind !== 'notice' || s.tone === 'info')) alertEl.textContent = '';
        renderActions(acts, s.kind === 'notice' || s.kind === 'stop' ? s.actions ?? [] : []);
        clearToast();
        if (s.kind === 'saved') showToast(s);
        // A scrolling bar shows a new notice or toast, which sit at its bottom, and goes back to the strip
        // and its times once a clip can be made. Never mid-drag.
        if (!gesture) jump = s.kind === 'notice' || s.kind === 'saved' ? 1e5 : s.kind === 'ready' ? 0 : null;
        if (s.kind === 'stop') {
          stopm.hidden = false;
          stopm.textContent = s.message;
          alertEl.textContent = s.message;
        } else stopm.hidden = true;
        if (s.kind === 'notice') {
          // Warnings and errors interrupt; info (e.g. "the range was reset") is spoken politely.
          if (s.tone === 'info') say(s.message);
          else alertEl.textContent = s.message;
        }
        if (s.kind === 'saved') say(t(s.confirmed ? 'ariaSaved' : 'ariaStarted') + (s.note ? ' ' + s.note : ''));
        if (isLocked) closeMenu(false);
        if (hadFocus) moveFocus(prevKind, kind);
      } else if (s.kind === 'saved' && prevState?.kind === 'saved') {
        clearToast();
        showToast(s);
      }
    }
    prevKind = kind;
    prevState = s;
    readouts(current(), null);
    syncWhole();
  }

  function moveFocus(from: BarState['kind'] | '', to: BarState['kind']): void {
    if (!from) return;
    const wasBusy = from === 'saving';
    const isBusy = to === 'saving';
    // Marking the next section goes on where it is.
    if (to !== 'stop' && root.activeElement?.matches('.h')) return;
    if (isBusy && !wasBusy) cancelBtn.focus();
    else if (wasBusy && !isBusy) (to === 'stop' ? closeBtn : save).focus();
    else if (to === 'stop') closeBtn.focus();
    // The focused control went away (e.g. a notice's Dismiss): never leave focus on nothing.
    if (!root.activeElement) save.focus();
  }

  /** The saved toast sits in the message row, in place of the rights line (DESIGN §4, principle 1). */
  function showToast({ filename, actions, confirmed, note }: Extract<BarState, { kind: 'saved' }>): void {
    if (first) {
      first = false;
      bar.classList.remove('first');
      renderMessage();
      // After an update the storage is gone, and that is no reason to call the clip lost.
      void (async () => chrome.storage.local.set({ clipped: true }))().catch(() => {});
    }
    const marker = '\u0001';
    // With the hand-off, say what to do with the file: the editor does not pick it up by itself.
    const handoff = __PC_HANDOFF__ && actions.some((a) => a.id === 'open-handoff');
    // "Saved" only when Chrome reported the download complete; a page-side save only knows the browser took it.
    const key = confirmed
      ? handoff ? 'toastSavedHandoff' : 'toastSaved'
      : handoff ? 'toastStartedHandoff' : 'toastStarted';
    const [before = '', after = ''] = t(key, marker).split(marker);
    const b = document.createElement('b');
    b.textContent = b.title = filename;
    tt.replaceChildren(note ? note + ' ' + before : before, b, after);
    // The green check only for a download Chrome reported complete; a page download gets the neutral arrow.
    ti.innerHTML = confirmed ? CHECK : DOWN;
    toast.toggleAttribute('data-done', !!confirmed);
    renderActions(tacts, actions);
    toast.hidden = false;
    tear();
  }
  /** The saved piece leaves the strip like a ticket and stays beside the line that says so. */
  function tear(): void {
    const x = hs.getBoundingClientRect();
    if (!piece) return;
    piece.className = 'piece';
    // One scale all the way, so the pictures keep their shape; what is too long to stay is cut off as it lands.
    const w = parseFloat(piece.style.width), k = 20 / Math.max(44, canvas.clientHeight - 6), over = Math.max(0, w * k - 86);
    piece.style.cssText = `width:${w * k}px;margin-right:${-over}px;clip-path:inset(0 ${over}px 0 0 round 4px)`;
    ti.before(piece);
    if (reduced()) return;
    toast.classList.add('torn');
    timeline.setLit(-.6, 0);
    timeline.setLit(1, 700);
    // The row it lands in can still be opening: measure once the bar has its new shape.
    requestAnimationFrame(() => {
      if (!piece) return;
      const to = piece.getBoundingClientRect(), at = canvas.getBoundingClientRect();
      const from = (up: number, tilt: number) => ({
        transform: `translate(${x.left + x.width / 2 - to.left}px,${at.top + 3 - up - to.top}px) rotate(${-tilt}deg) scale(${1 / k})`,
        clipPath: 'inset(0 0 0 0 round 4px)',
      });
      piece.animate([
        { ...from(0, 0), easing: 'cubic-bezier(.2,1.4,.4,1)' },
        { ...from(15, Math.min(3.5, 900 / w)), offset: .36, easing: 'ease-in-out' },
        {},
      ], 720);
    });
  }
  function clearToast(): void {
    toast.querySelector('.piece')?.remove();
    toast.classList.remove('torn');
    toast.hidden = true;
  }

  // ---------------------------------------------------------------- colours, size
  function palette(): void {
    if (!mqForced.matches) return timeline.setPalette(DARK);
    const c = (s: string): string => {
      live.style.color = s;
      return getComputedStyle(live).color;
    };
    timeline.setPalette(forcedPalette(c('CanvasText'), c('GrayText'), c('Highlight'), c('Canvas')));
  }
  on(mqForced, 'change', palette);
  on(mqMotion, 'change', () => timeline.kick());
  const raise = (): void => {
    host.raise();
    if (placed) place(placed.rect, { width: innerWidth, height: innerHeight });
  };
  on(document, 'fullscreenchange', raise);
  // A dialog that opens around the player leaves everything outside it dead.
  on(document, 'toggle', (e: Event) => {
    if (e.target instanceof HTMLDialogElement) raise();
  }, { capture: true, passive: true });

  const ro = new ResizeObserver((entries) => {
    // Nothing to draw on while the bar shows its back.
    for (const en of entries) if (!back) timeline.resize(en.contentRect.width, devicePixelRatio || 1, en.contentRect.height);
  });
  ro.observe(tlEl);
  // Moving the window to a screen with another scale changes the ratio but not the CSS size.
  const watchDpr = (): void =>
    on(
      matchMedia(`(resolution: ${devicePixelRatio || 1}dppx)`),
      'change',
      () => {
        timeline.resize(tlEl.clientWidth, devicePixelRatio || 1);
        watchDpr();
      },
      { once: true },
    );
  watchDpr();

  // ---------------------------------------------------------------- placement (DESIGN §3)
  // Make both handles usable before the first drag on long VODs. Only do this
  // when opening a source, so ordinary progress and scroll never undo a pan.
  function frameRange(range: ClipRange, animate = false): void {
    const target = autoZoomTarget(range, timeline.target(), ...win(), fieldMap().width);
    if (target) timeline.zoomTo(target, animate);
    syncWhole();
  }

  function place(rect: DOMRectReadOnly, viewport: { width: number; height: number }): void {
    if (destroyed) return;
    const firstPlacement = !placed;
    // The page threw away the dialog or full-screen box we were in.
    if (!host.el.isConnected) host.raise();
    placed = { rect, vw: viewport.width, vh: viewport.height };
    box = null; // the canvas may have moved (scroll, resize, fullscreen)
    const vw = viewport.width;
    const vh = viewport.height;
    const r = rect;
    const fs = !!document.fullscreenElement;
    const visible = r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw;
    const usable = !fs && visible && r.width >= LIMITS.minVideoWidth && r.height >= LIMITS.minVideoHeight;
    const maxW = Math.max(0, vw - 16);
    widthInput.max = String(clamp(maxW, 320, 960));
    widthInput.disabled = maxW <= 320;
    resetWidth.disabled = !width;
    if (m.state.kind !== 'stop') return placeDock(r, vw, vh, usable, fs, maxW, firstPlacement);
    // A stop is one short sentence: a compact message centred in the slot the dock would take.
    bar.classList.remove('up', 'split');
    bar.style.bottom = '';
    // Only the compact layout scrolls. Reading scrollTop can force layout.
    const scroll = bar.classList.contains('tight') ? bar.scrollTop : 0;
    const setBox = (left: number, w: number): number => {
      const target = Math.min(w, STOP_W);
      bar.style.width = `${target}px`;
      bar.style.left = `${left + (w - target) / 2}px`;
      bar.classList.remove('tight');
      // offsetHeight rounds to whole pixels. Keep the bottom anchored as wrapped notices resize.
      return bar.getBoundingClientRect().height;
    };
    const clampLeft = (l: number, w: number): number => clamp(l, 8, Math.max(8, vw - 8 - w));

    let w = Math.min(Math.max(r.width, 320), maxW);
    let left = clampLeft(r.left, w);
    // A notice without a player, or fullscreen, must dock to the viewport.
    // Skip a synchronous layout if even the two 8 px margins cannot fit.
    const roomBelow = usable && r.bottom + 16 < vh;
    let h = roomBelow ? setBox(left, w) : 0;
    let top: number | null = null;
    const below = roomBelow && r.bottom + 8 + h <= vh - 8;
    if (below) top = r.bottom + 8;
    if (top === null && usable) {
      // Inside the video, lifted above the player's control row.
      w = Math.min(Math.max(r.width - 16, 320), maxW);
      left = clampLeft(r.left + 8, w);
      h = setBox(left, w);
      const bottom = Math.min(r.bottom, vh) - (r.bottom <= vh ? 56 : 0) - 8;
      if (bottom - h >= Math.max(r.top, 0) + 8) top = bottom - h;
    }
    if (top === null) {
      w = Math.min(960, maxW);
      left = (vw - w) / 2;
      h = setBox(left, w);
      top = vh - 8 - h - (fs ? 56 : 0);
    }
    const tight = vh <= 200 || h > vh - 16;
    bar.classList.toggle('tight', tight);
    bar.classList.toggle('below', below);
    if (tight) bar.scrollTop = jump ?? scroll;
    jump = null;
    bar.style.top = `${Math.max(8, tight ? 8 : top)}px`;
  }

  // The dock keeps its place whatever is open: the line and the tools come out on its free side. Its place comes
  // from the player and the room one line needs, never from what is open now.
  let tall = 0, barTop = 0;
  function placeDock(r: DOMRectReadOnly, vw: number, vh: number, usable: boolean, fs: boolean, maxW: number, first: boolean): void {
    let w = Math.min(Math.max(r.width, 320), maxW);
    let left = clamp(r.left, 8, Math.max(8, vw - 8 - w));
    const wide = (): number => Math.min(maxW, width || w, 960);
    const size = (): [number, number] => (wide() < NARROW ? [REST_NARROW, LINE_NARROW] : [REST, LINE]);
    let [rest, line] = size();
    const below = usable && r.bottom + 4 + rest + line <= vh - 8;
    let dock = r.bottom + 4;
    if (!below) {
      const floor = Math.min(r.bottom, vh) - (r.bottom <= vh ? 56 : 0) - 8;
      if (usable && floor - rest - line >= Math.max(r.top, 0) + 8) {
        w = Math.min(Math.max(r.width - 16, 320), maxW);
        left = clamp(r.left + 8, 8, Math.max(8, vw - 8 - w));
        [rest, line] = size();
        dock = floor - rest;
      } else {
        w = Math.min(960, maxW);
        left = (vw - w) / 2;
        [rest, line] = size();
        dock = vh - 8 - rest - (fs ? 56 : 0);
      }
    }
    const target = wide();
    left = clamp(left + (w - target) / 2, 8, Math.max(8, vw - 8 - target));
    w = target;
    if (!widthInput.matches(':active')) {
      // This runs with every scrolled frame: write only what changed.
      if (first || widthInput.valueAsNumber !== w) {
        widthInput.value = String(w);
        showWidth(w);
      }
    }
    const scroll = bar.classList.contains('tight') ? bar.scrollTop : 0;
    bar.classList.remove('tight');
    bar.style.width = `${w}px`;
    bar.style.left = `${left}px`;
    // The dock alone has one height: nothing to measure.
    const h = level || bar.matches('.turned') ? bar.getBoundingClientRect().height : rest;
    const tools = level === 2 ? precision.offsetHeight + 8 : 0;
    let way = below ? 'down' : 'up';
    if (below && dock + h > vh - 8) way = tools && dock + h - tools <= vh - 8 && dock - tools >= 8 ? 'split' : 'up';
    const top = way === 'down' ? dock : way === 'split' ? dock - tools : dock + rest - h;
    const tight = top < 8 || top + h > vh - 8 || vh <= 200;
    bar.classList.toggle('up', way === 'up' && !tight);
    bar.classList.toggle('split', way === 'split' && !tight);
    bar.classList.toggle('below', below);
    bar.classList.toggle('tight', tight);
    barTop = tight ? 8 : top;
    if (way === 'down' || tight) {
      bar.style.top = `${barTop}px`;
      bar.style.bottom = '';
    } else {
      bar.style.top = 'auto';
      bar.style.bottom = `calc(100% - ${top + h}px)`;
    }
    if (tight) bar.scrollTop = jump ?? scroll;
    jump = null;
    tall = h;
    if (first) timeline.resize(tlEl.clientWidth, devicePixelRatio || 1, tlEl.clientHeight);
  }

  // ---------------------------------------------------------------- the frame under the pointer
  function showPeek(x: number, time: number): void {
    if (!film || !peek) return;
    const v = timeline.target(), px = span(v) / Math.max(1, fieldMap().width);
    looked = { x, time, near: px * 44 };
    film.look(time, Math.max(0.2, px * 10));
    drawPeek();
  }
  function hidePeek(): void {
    if (!looked || !peek) return;
    looked = null;
    film?.look(null);
    peek.hidden = true;
  }
  function drawPeek(): void {
    if (!looked || !peek || !placed) return;
    const tile = film?.at(looked.time, looked.near);
    const c = peek.firstElementChild as HTMLCanvasElement;
    peek.classList.toggle('bare', !tile);
    setText(peek.lastElementChild!, formatTime(looked.time, { tenths: true, forceHours: win()[1] >= 3600 }));
    if (tile) {
      const g = c.getContext('2d');
      const k = Math.min(c.width / tile.width, c.height / tile.height);
      g?.clearRect(0, 0, c.width, c.height);
      g?.drawImage(tile, (c.width - tile.width * k) / 2, (c.height - tile.height * k) / 2, tile.width * k, tile.height * k);
    }
    const w = tile ? PEEK_W : 76, h = tile ? PEEK_H : 26;
    const x = clamp(looked.x - w / 2, 8, Math.max(8, placed.vw - 8 - w));
    const y = barTop - 8 - h >= 8 ? barTop - 8 - h : barTop + tall + 8;
    peek.style.transform = `translate(${Math.round(x)}px,${Math.round(y)}px)`;
    peek.hidden = false;
  }

  // ---------------------------------------------------------------- update
  const none: number[] = [];
  function sceneFromModel(): void {
    const [ws, we] = win();
    const opening = timeline.scene.we - timeline.scene.ws < 600 && isLong();
    timeline.update({
      ws,
      we,
      playhead: m.playhead,
      buffered: m.buffered,
      played: m.played,
      segments: m.marks.segments ?? none,
      chapters: (m.marks.chapters ?? []).map((c) => c.time),
    });
    if (opening && !gesture) frameRange(m.range);
  }

  function update(patch: Partial<BarModel>): void {
    if (destroyed) return;
    // A live window slides with every segment and re-sends the same range: only a real change moves or announces it.
    const rangeIn = patch.range && !S.sameRange(patch.range, m.range) ? patch.range : undefined;
    const kindBefore = m.state.kind;
    const msgBefore = msg.textContent, failed = m.waiting! < 0;
    Object.assign(m, patch);
    if ('frames' in patch) film?.use(patch.frames);
    m.range = { ...(rangeIn ?? m.range) };
    sceneFromModel();
    if (rangeIn && !gesture) {
      if (coversWindow(rangeIn)) {
        timeline.zoomTo(fullView(...win()), false);
        syncWhole();
      }
      timeline.setRange(m.range, 'settle', 'both');
      announceRange();
    }
    renderChip();
    if (patch.playingSelection !== undefined) renderPlay();
    if ('waiting' in patch) {
      renderMessage();
      if (m.waiting! < 0 && !failed) alertEl.textContent = t('setAsideFailed');
    }
    if (patch.checkingSource !== undefined || patch.state || patch.maxClip !== undefined || rangeIn || patch.mode) renderState();
    else readouts(current(), gesture ? gesture.edge : null);
    // Anything that can change the bar's height re-places it: a new kind, a new notice/stop/toast (other sentence
    // or actions), a range or limit that changes the message line, mode, heights. Progress ticks (same busy
    // kind, new fraction) never do: that forced layouts and reset an inner scroll.
    const reshaped =
      (patch.state && (patch.state.kind !== kindBefore || !busyKind(patch.state))) ||
      patch.checkingSource !== undefined ||
      msg.textContent !== msgBefore ||
      patch.mode ||
      patch.heights;
    if (back && m.state.kind !== kindBefore) turn();
    if (reshaped) again();
  }

  // ---------------------------------------------------------------- start
  sceneFromModel();
  timeline.setRange(m.range, 'jump', 'both');
  palette();
  if (m.frames) film?.use(m.frames);
  renderChip();
  renderState();
  // Callers place synchronously with the player or notice rect before focus.
  // A placeholder placement here would force two extra height measurements.

  return {
    el: host.el,
    update,
    place,
    focus() {
      // Some pages clear away what they did not put there.
      if (!host.el.isConnected) raise();
      (m.state.kind === 'stop' ? closeBtn : hs).focus({ preventScroll: true });
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      const hadFocus = focusInside || document.activeElement === host.el;
      ac.abort();
      filmLife.abort();
      hidePeek();
      ro.disconnect();
      timeline.destroy();
      clearTimeout(announceTimer);
      // Close motion (DESIGN §5): fade + 2 px drop, then remove. Nothing listens any more and the host is
      // inert, so a re-open during the exit gets a fresh bar. No motion when reduced or not visible.
      if (reduced() || document.hidden) host.remove();
      else {
        host.el.setAttribute('inert', '');
        let timer = 0;
        const done = (e?: AnimationEvent): void => {
          if (e && e.target !== bar) return;
          clearTimeout(timer);
          bar.removeEventListener('animationend', done);
          host.remove();
        };
        bar.addEventListener('animationend', done);
        timer = window.setTimeout(done, EXIT_MS + 60);
        bar.classList.add('out');
      }
      if (hadFocus && returnFocus && returnFocus.isConnected && returnFocus !== document.body) {
        returnFocus.focus({ preventScroll: true });
      }
    },
  };
}
