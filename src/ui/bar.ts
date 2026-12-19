/**
 * The clip bar (DESIGN §3–7): a hardened top-layer host with a closed shadow
 * root, the timeline, two DOM sliders over the canvas, readouts, mode chip,
 * Save, Close/Cancel, notices and the saved toast. It never touches the
 * <video>: range changes go out through callbacks and the controller seeks.
 */
import type { BarAction, BarCallbacks, BarModel, BarState, ClipBar, ClipRange, RangeEdge } from '../shared/contracts';
import { LIMITS } from '../shared/contracts';
import { t } from '../shared/i18n';
import { ariaTime, formatDuration, formatTime, round3 } from '../shared/time';
import { CHECK, CHEVRON, CLOSE, DOWN, MARK, PAUSE, PLAY } from './icons';
import { mountHost } from './pill';
import * as S from './scrub';
import { CSS } from './styles';
import { createTimeline, DARK, forcedPalette, G } from './timeline';
import { autoZoomTarget, centreOn, fullView, panBy, span, tOf, wheelFactor, zoomAround, type FieldMap } from './view';

const HTML = `<div class="L"><section class="bar" data-kind="ready">
<div class="tl"><canvas aria-hidden="true"></canvas><div class="grp" role="group">
<div class="h" role="slider" tabindex="0"><i></i></div><div class="h" role="slider" tabindex="0"><i></i></div></div>
<button class="whole" type="button" hidden></button></div>
<p class="stopm" hidden></p>
<div class="row"><span class="brand">${MARK}</span>
<button class="btn ico play" type="button">${PLAY}</button>
<span class="ro"><span class="in"><i></i><bdi dir="ltr"></bdi></span><span class="out"><i></i><bdi dir="ltr"></bdi></span><span class="len"><i class="sr"></i><bdi dir="ltr"></bdi></span></span>
<span class="qw"></span>
<button class="btn pri save" type="button" aria-describedby="pc-mode pc-msg"><span class="fill"></span><span class="lbl"></span></button>
<span class="end"><span class="btn quiet szc" aria-hidden="true"></span><button class="btn quiet cancel" type="button" hidden></button><button class="btn ico close" type="button">${CLOSE}</button></span></div>
<div class="msgrow"><p class="msg" id="pc-msg"></p><span class="acts"></span><div class="toast" role="status" hidden><span class="ti"></span><span class="tt"></span><span class="acts tacts"></span></div></div>
</section><span class="sr" aria-live="polite"></span><span class="sr" role="alert"></span>
<i class="fc a"></i><i class="fc b"></i><i class="fc c"></i><i class="fc d"></i></div>`;

/** Widest stop message, px: a sentence and Close (DESIGN §4). */
const STOP_W = 480;
/** Exit motion, ms (--sc-ui). */
const EXIT_MS = 140;

const busyKind = (s: BarState): boolean => s.kind === 'saving' || s.kind === 'recording';

export function createClipBar(model: BarModel, cb: BarCallbacks): ClipBar {
  const calls = cb;
  const m: BarModel = { ...model, range: { ...model.range } };
  const returnFocus = document.activeElement as HTMLElement | null;
  const host = mountHost('momentsnip-bar', CSS, HTML, { top: '0', left: '0', width: '100%', height: '100%' });
  const root = host.root;
  const q = <T extends Element = HTMLElement>(s: string): T => root.querySelector(s) as T;
  const bar = q('.bar');
  const tlEl = q('.tl');
  const canvas = q<HTMLCanvasElement>('canvas');
  const hs = q('.h');
  const he = q('.h + .h');
  const whole = q<HTMLButtonElement>('.whole');
  const stopm = q('.stopm');
  const roIn = q('.in bdi');
  const roOut = q('.out bdi');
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
  bar.setAttribute('aria-label', t('extName'));
  q('.grp').setAttribute('aria-label', t('ariaGroup'));
  hs.setAttribute('aria-label', t('ariaStart'));
  he.setAttribute('aria-label', t('ariaEnd'));
  const keys = t('rangeKeys');
  hs.title = he.title = keys;
  q('.in i').textContent = t('labelIn');
  q('.out i').textContent = t('labelOut');
  q('.len i').textContent = t('labelDuration');
  let playing: boolean | null = null;
  // While the selection plays the same control pauses it (the controller toggles): icon and name follow.
  const renderPlay = (): void => {
    const on = !!m.playingSelection;
    if (on === playing) return;
    playing = on;
    play.innerHTML = on ? PAUSE : PLAY;
    const name = t(on ? 'barPauseSelection' : 'barPlaySelection');
    play.setAttribute('aria-label', name);
    play.title = name;
  };
  renderPlay();

  // The layout depends only on the bar's width (DESIGN §4): Save and the Close/Cancel slot are as wide as
  // their longest label in this locale, so no state change moves anything. Sizers are aria-hidden and
  // drawn with ::before, so they are not in the accessible name or textContent.
  q('.szc').dataset.a = cancelBtn.textContent = t('barCancel');
  const maxRec = formatTime(LIMITS.maxRecordClip);
  for (const s of [t('barSave'), t('savingStart'), t('savingProgress', '100'), t('recordingProgress', [maxRec, maxRec])]) {
    const sz = document.createElement('span');
    sz.className = 'sz';
    sz.setAttribute('aria-hidden', 'true');
    sz.dataset.a = s;
    save.append(sz);
  }
  closeBtn.setAttribute('aria-label', t('barCloseAria'));
  closeBtn.title = t('barClose');
  whole.textContent = t('barWholeVideo');

  const ac = new AbortController();
  const on = <K extends string>(el: EventTarget, type: K, fn: (e: never) => void, opts: AddEventListenerOptions = {}): void =>
    el.addEventListener(type, fn as EventListener, { ...opts, signal: ac.signal });

  const mqMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const mqForced = matchMedia('(forced-colors: active)');

  let gesture: S.Gesture | null = null;
  let pan: { pointerId: number } | null = null;
  /** The pointer that started the drag or pan. Capture does not keep a second finger's events off the timeline. */
  let owner = 0;
  let pointerInside = false;
  let focusInside = false;
  let overTl = false;
  let menuOpen = false;
  let lastQuarter = 0;
  let announceTimer = 0;
  let toastTimer = 0;
  let toastHold = false;
  let placed: { rect: DOMRectReadOnly; vw: number; vh: number } | null = null;
  let reveal = false;
  let destroyed = false;

  const timeline = createTimeline(canvas, {
    reducedMotion: () => mqMotion.matches,
    onFrame: ({ xa, xb }) => {
      // Pills separate visually at tight ranges so they never overlap.
      const offset = Math.max(0, 16 - (xb - xa)) / 2;
      const pa = xa - offset;
      const pb = xb + offset;
      const ta = `translateX(${pa.toFixed(1)}px)`;
      const tb = `translateX(${pb.toFixed(1)}px)`;
      if (hs.style.transform !== ta) hs.style.transform = ta;
      if (he.style.transform !== tb) he.style.transform = tb;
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
  const scrubCtx = (): S.ScrubCtx => ({
    window: win(),
    limits: limits(),
    map: fieldMap(),
    marks: [...(m.marks.segments ?? []), ...(m.marks.chapters ?? []).map((c) => c.time), m.playhead],
  });
  const current = (): ClipRange => (gesture && gesture.kind !== 'dead' ? gesture.range : m.range);
  const locked = (): boolean => m.state.kind !== 'ready' && m.state.kind !== 'saved' && m.state.kind !== 'notice';
  const lengthIssue = (r: ClipRange): 'short' | 'long' | null => {
    const len = r.end - r.start;
    return len < LIMITS.minClip - 1e-6 ? 'short' : len > m.maxClip + 1e-6 ? 'long' : null;
  };
  const forceHours = (): boolean => win()[1] >= 3600;
  const say = (s: string): void => {
    live.textContent = '';
    live.textContent = s;
  };

  // ---------------------------------------------------------------- range
  function readouts(r: ClipRange, hot: RangeEdge | null): void {
    const opts = { tenths: true, precise: true, forceHours: forceHours() };
    setText(roIn, formatTime(r.start, opts));
    setText(roOut, formatTime(r.end, opts));
    setText(roLen, formatDuration(r.end - r.start));
    roIn.classList.toggle('hot', hot === 'start' || hot === 'both');
    roOut.classList.toggle('hot', hot === 'end' || hot === 'both');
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
  const engaged = (): void => timeline.setEngaged(overTl || !!gesture || !!pan || focusInHandles());
  const focusInHandles = (): boolean => root.activeElement === hs || root.activeElement === he;
  const foreign = (e: PointerEvent): boolean => (gesture !== null || pan !== null) && e.pointerId !== owner;
  const midX = (el: Element): number => {
    const b = el.getBoundingClientRect();
    return b.left + b.width / 2;
  };

  on(tlEl, 'pointerdown', (e: PointerEvent) => {
    if (e.button !== 0 || locked() || gesture || pan) return;
    if ((e.target as Element).closest('.whole')) return;
    box = canvas.getBoundingClientRect();
    const x = localX(e);
    tlEl.setPointerCapture(e.pointerId);
    e.preventDefault();
    owner = e.pointerId;
    if (localY(e) < G.railHit && timeline.zoomed()) {
      pan = { pointerId: e.pointerId };
      panTo(x);
      engaged();
      return;
    }
    // A 44 px touch target is wider than the 16 px the pills keep between them, and the end handle lies on top:
    // the press takes the handle whose pill is nearer, so both stay reachable at their visible centres.
    const handle = (e.target as Element).closest('.h') && (Math.abs(e.clientX - midX(hs)) <= Math.abs(e.clientX - midX(he)) ? hs : he);
    const hit: S.Hit = handle === hs ? 'start' : handle === he ? 'end' : 'field';
    if (handle) (handle as HTMLElement).focus({ preventScroll: true });
    const kind = (e.pointerType === 'touch' || e.pointerType === 'pen' ? e.pointerType : 'mouse') as S.PointerKind;
    gesture = S.press(m.range, x, hit, kind, e.timeStamp, scrubCtx());
    timeline.setHover(null);
    engaged();
  });

  on(tlEl, 'pointermove', (e: PointerEvent) => {
    if (foreign(e)) return;
    const x = localX(e);
    if (pan) {
      panTo(x);
      return;
    }
    if (!gesture) {
      if (!locked()) timeline.setHover(x >= G.pad - 4 && x <= canvas.clientWidth - G.pad + 4 ? x : null);
      return;
    }
    const was = gesture.kind;
    if (!S.move(gesture, x, e.timeStamp, scrubCtx())) return;
    if (was === 'pending' && gesture.kind === 'draw') setLive(true);
    timeline.setRange(gesture.range, 'drive', gesture.edge);
    timeline.setOver(gesture.over);
    readouts(gesture.range, gesture.edge);
    calls.onRangeChange({ ...gesture.range }, gesture.edge, 'drag');
  });

  const endPointer = (e: PointerEvent, cancelled: boolean): void => {
    if (foreign(e)) return;
    const x = localX(e);
    box = null;
    if (pan) {
      pan = null;
      engaged();
      return;
    }
    const g = gesture;
    if (!g) return;
    gesture = null;
    setLive(false);
    timeline.setOver(0);
    if (cancelled) {
      if (g.kind === 'draw' || g.kind === 'handle') restore(g);
      engaged();
      return;
    }
    const res = S.release(g, x, e.altKey, scrubCtx());
    if (res.kind === 'seek') calls.onSeek?.(res.time);
    else if (res.kind === 'commit') {
      const moved = !S.sameRange(res.range, g.before) || g.kind === 'dead';
      if (moved) {
        commit(res.range, res.edge, 'settle');
        const target = autoZoomTarget(res.range, timeline.target(), ...win(), fieldMap().width);
        if (target) timeline.zoomTo(target, true);
      } else readouts(m.range, null);
    }
    syncWhole();
    engaged();
  };
  on(tlEl, 'pointerup', (e: PointerEvent) => endPointer(e, false));
  on(tlEl, 'pointercancel', (e: PointerEvent) => endPointer(e, true));
  on(tlEl, 'lostpointercapture', (e: PointerEvent) => {
    if (gesture || pan) endPointer(e, true);
  });
  on(tlEl, 'pointerenter', () => {
    overTl = true;
    engaged();
  });
  on(tlEl, 'pointerleave', () => {
    overTl = false;
    timeline.setHover(null);
    engaged();
  });
  on(bar, 'pointerenter', () => (pointerInside = true));
  on(bar, 'pointerleave', () => (pointerInside = false));

  function setLive(on: boolean): void {
    tlEl.classList.toggle('live', on);
    timeline.setLive(on);
  }

  function restore(g: S.Gesture): void {
    const before = S.cancel(g);
    m.range = { ...before };
    timeline.setRange(before, 'settle', 'both');
    readouts(before, null);
    calls.onRangeChange({ ...before }, 'both', 'commit');
  }

  function panTo(x: number): void {
    const rail = timeline.railMap();
    timeline.zoomTo(centreOn(timeline.target(), tOf(rail, x), ...win()), false);
  }

  on(
    tlEl,
    'wheel',
    (e: WheelEvent) => {
      if (locked() || gesture) return;
      e.preventDefault();
      const map = fieldMap();
      const v = timeline.target();
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && !e.ctrlKey) {
        timeline.zoomTo(panBy(v, (e.deltaX / map.width) * span(v), ...win()), false);
      } else {
        const at = tOf(map, localX(e));
        timeline.zoomTo(zoomAround(v, at, wheelFactor(e.deltaY, e.deltaMode), ...win()), false);
      }
      syncWhole();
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
  for (const [h, edge] of [
    [hs, 'start'],
    [he, 'end'],
  ] as const) {
    on(h, 'keydown', (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey || locked()) return;
      const next = S.keyRange(m.range, edge, e.key, e.shiftKey, keyCtx());
      if (!next) return;
      e.preventDefault();
      e.stopPropagation();
      if (S.sameRange(next, m.range)) return;
      commit(next, edge, 'jump');
      keepEdgeInView(next[edge]);
      syncWhole();
    });
    on(h, 'focus', () => {
      timeline.kick();
      engaged();
    });
    on(h, 'blur', () => engaged());
  }

  on(bar, 'keydown', (e: KeyboardEvent) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const target = e.target as Element;
    const onButton = !!target.closest('button');
    const k = e.key;
    if (menuOpen && target.closest('.menu')) return menuKey(e);
    // Keys handled here stop at the bar, so the page's own player shortcuts (bubble phase) do not act on them too.
    if (k === 'Enter' && !onButton) {
      e.preventDefault();
      e.stopPropagation();
      trySave();
    } else if (k === ' ' && !onButton) {
      e.preventDefault();
      e.stopPropagation();
      if (!locked()) calls.onPlaySelection();
    } else if ((k === 'i' || k === 'I' || k === 'o' || k === 'O') && !e.shiftKey && !locked()) {
      e.preventDefault();
      e.stopPropagation();
      const edge = k.toLowerCase() === 'i' ? 'start' : 'end';
      const next = S.setEdgeAt(m.range, edge, m.playhead, keyCtx());
      if (!S.sameRange(next, m.range)) {
        commit(next, S.movedEdge(m.range, next), 'settle');
        keepEdgeInView(next[edge]);
      }
    }
  });

  // Esc (DESIGN §6): only while our UI has focus or the pointer, or a drag runs; never from page fields or dialogs.
  on(
    window,
    'keydown',
    (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const ours = e.composedPath().includes(host.el);
      if (!ours && !gesture && !pan) {
        if (!pointerInside) return;
        const tgt = e.target as Element | null;
        if (tgt && tgt.closest?.('input,textarea,select,[contenteditable=""],[contenteditable=true],dialog,[role=dialog]')) return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      if (gesture) {
        const g = gesture;
        gesture = null;
        setLive(false);
        timeline.setOver(0);
        if (g.kind === 'draw' || g.kind === 'handle') restore(g);
        engaged();
      } else if (pan) pan = null;
      else if (menuOpen) closeMenu(true);
      else if (busyKind(m.state)) calls.onCancel();
      else calls.onClose();
    },
    { capture: true },
  );
  on(root, 'focusin', () => (focusInside = true));
  on(root, 'focusout', (e: FocusEvent) => (focusInside = !!(e.relatedTarget && root.contains(e.relatedTarget as Node))));

  // ---------------------------------------------------------------- buttons
  function trySave(): void {
    if (busyKind(m.state) || m.state.kind === 'stop') return;
    const issue = lengthIssue(m.range);
    if (issue) {
      alertEl.textContent = msg.textContent;
      return;
    }
    calls.onSave();
  }
  on(save, 'click', trySave);
  on(play, 'click', () => !locked() && calls.onPlaySelection());
  on(closeBtn, 'click', () => calls.onClose());
  on(cancelBtn, 'click', () => calls.onCancel());
  const onActionClick = (e: MouseEvent): void => {
    const b = (e.target as Element).closest<HTMLElement>('[data-id]');
    if (b) calls.onAction(b.dataset.id as BarAction['id']);
  };
  on(acts, 'click', onActionClick);
  on(tacts, 'click', onActionClick);
  on(toast, 'pointerenter', () => (toastHold = true));
  on(toast, 'pointerleave', () => {
    toastHold = false;
    armToast();
  });
  // Only action buttons can take focus. Toasts with actions never time out (armToast).

  // ---------------------------------------------------------------- mode chip + quality menu
  let chipSig = '';
  function renderChip(): void {
    const record = m.mode === 'record';
    const menu = !record && m.heights.length > 1;
    const sig = [m.mode, m.modeDetail, menu, m.height, m.heights.join(',')].join('|');
    if (sig === chipSig) return;
    chipSig = sig;
    menuOpen = false;
    const chip = document.createElement(menu ? 'button' : 'span');
    chip.className = 'chip';
    chip.dataset.mode = m.mode;
    // The chip is the one flexible item in the control row: its text truncates, the full text stays in its name and title.
    const ct = document.createElement('span');
    ct.className = 'ct';
    // Save's description: the mode says how the clip is made (and, recording, how long that takes).
    ct.id = 'pc-mode';
    ct.append(t(record ? 'modeRecord' : 'modeFast'));
    if (m.modeDetail) {
      const em = document.createElement('em');
      em.textContent = ` · ${m.modeDetail}`;
      ct.append(em);
    }
    chip.append(ct);
    chip.title = `${ct.textContent}
${t(record ? 'modeRecordHint' : 'modeFastHint', formatDuration(m.range.end - m.range.start))}`;
    // A height picked with Enter re-renders the chip it just focused: focus moves to the new one, unless the user left the control.
    const refocus = qw.contains(root.activeElement);
    qw.replaceChildren(chip);
    if (!menu) return;
    const b = chip as HTMLButtonElement;
    b.type = 'button';
    b.insertAdjacentHTML('beforeend', CHEVRON);
    b.setAttribute('aria-haspopup', 'menu');
    b.setAttribute('aria-expanded', 'false');
    const list = document.createElement('div');
    list.className = 'menu';
    list.setAttribute('role', 'menu');
    list.setAttribute('aria-label', t('labelQuality'));
    list.hidden = true;
    for (const h of [null, ...m.heights]) {
      const item = document.createElement('button');
      item.type = 'button';
      item.setAttribute('role', 'menuitemradio');
      item.setAttribute('aria-checked', String(h === m.height));
      item.tabIndex = -1;
      // Every item carries the check; CSS shows it only on the checked one, so the labels stay aligned.
      item.innerHTML = CHECK;
      // "Highest available" names the height it resolves to, the one the chip shows.
      const best = m.heights[0];
      item.append(h !== null ? t('qualityHeight', String(h)) : best ? t('qualityBestHeight', String(best)) : t('qualityBest'));
      item.addEventListener(
        'click',
        () => {
          closeMenu(true);
          calls.onHeight(h);
        },
        { signal: ac.signal },
      );
      list.append(item);
    }
    qw.append(list);
    b.addEventListener('click', () => (menuOpen ? closeMenu(true) : openMenu()), { signal: ac.signal });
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
    const items = Array.from(qw.querySelectorAll<HTMLElement>('.menu button'));
    const i = items.indexOf(root.activeElement as HTMLElement);
    const go = (n: number): void => {
      e.preventDefault();
      items[(n + items.length) % items.length]?.focus();
    };
    if (e.key === 'ArrowDown') go(i + 1);
    else if (e.key === 'ArrowUp') go(i - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(items.length - 1);
    else if (e.key === 'Tab') closeMenu(false);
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
    const hint = m.mode === 'record' && m.highResolution ? t('recordQualityHint') : keys;
    let text = (locked() ? '' : hint + ' ') + t('rightsLine');
    let tone = '';
    const issue = lengthIssue(m.range);
    if (s.kind === 'notice') {
      text = s.message;
      // Record instead starts immediately, without the ready-state quality tip.
      if (m.highResolution && s.actions.some((a) => a.id === 'record-instead')) text += ' ' + t('recordQualityHint');
      tone = s.tone;
    } else if (s.kind === 'recording') {
      text = t('recordingHint');
      tone = 'warn';
    } else if (issue && !busyKind(s)) {
      text =
        issue === 'short'
          ? t('noticeTooShort', formatDuration(LIMITS.minClip))
          : t('noticeTooLong', formatDuration(m.maxClip));
      tone = 'warn';
    }
    setText(msg, text);
    setAttr(msg, 'data-tone', tone || null);
    setAttr(save, 'aria-disabled', !busyKind(s) && issue ? 'true' : busyKind(s) ? 'true' : null);
  }

  function renderActions(el: Element, list: readonly BarAction[]): void {
    el.replaceChildren(
      ...list.map((a) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = a.primary ? 'act primary' : 'act';
        b.dataset.id = a.id;
        if (a.id === 'record-instead') b.setAttribute('aria-describedby', 'pc-msg');
        b.textContent = a.label;
        return b;
      }),
    );
  }

  function renderState(): void {
    const s = m.state;
    const kind = s.kind;
    const changed = prevState !== s;
    // Read before anything below hides the focused control.
    const hadFocus = focusInside || root.activeElement !== null;
    bar.dataset.kind = kind;
    const busy = busyKind(s);
    const isLocked = locked();
    tlEl.classList.toggle('lock', isLocked);
    timeline.setLocked(isLocked);
    if (isLocked) timeline.setHover(null);

    // Save label and progress fill.
    let label = t('barSave');
    let fraction = 0;
    if (s.kind === 'saving') {
      fraction = Math.min(1, Math.max(0, s.fraction));
      label = fraction > 0 ? t('savingProgress', String(Math.round(fraction * 100))) : t('savingStart');
    } else if (s.kind === 'recording') {
      fraction = Math.min(1, Math.max(0, s.fraction));
      const len = m.range.end - m.range.start;
      label = t('recordingProgress', [formatTime(fraction * len), formatTime(len)]);
    }
    setText(lbl, label);
    setAttr(save, 'aria-busy', busy ? 'true' : null);
    save.style.setProperty('--p', fraction.toFixed(3));
    cancelBtn.hidden = !busy;
    closeBtn.hidden = busy;
    renderMessage();

    if (changed) {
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
        if (s.kind === 'notice') renderActions(acts, s.actions);
        else acts.replaceChildren();
        clearToast();
        if (s.kind === 'saved') showToast(s);
        // A scrolling bar shows a new notice or toast: they sit below the pinned actions (not mid-drag).
        reveal = !gesture && (s.kind === 'notice' || s.kind === 'saved');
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
        if (s.kind === 'saved') say(t(s.confirmed ? 'ariaSaved' : 'ariaStarted'));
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
    const wasBusy = from === 'saving' || from === 'recording';
    const isBusy = to === 'saving' || to === 'recording';
    if (isBusy && !wasBusy) cancelBtn.focus();
    else if (wasBusy && !isBusy) (to === 'stop' ? closeBtn : save).focus();
    else if (to === 'stop') closeBtn.focus();
    // The focused control went away (e.g. a notice's Dismiss): never leave focus on nothing.
    if (!root.activeElement) save.focus();
  }

  /** The saved toast sits in the message row, in place of the rights line (DESIGN §4, principle 1). */
  function showToast({ filename, actions, confirmed }: Extract<BarState, { kind: 'saved' }>): void {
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
    const a = document.createElement('span');
    a.textContent = after;
    tt.replaceChildren(before, b, a);
    // The green check only for a download Chrome reported complete; a page download gets the neutral arrow.
    ti.innerHTML = confirmed ? CHECK : DOWN;
    toast.toggleAttribute('data-done', !!confirmed);
    renderActions(tacts, actions);
    toast.hidden = false;
    msg.hidden = true;
    armToast();
  }
  /** A toast with an action stays until the state changes (next save, range edit, close); one without hides after 6 s. */
  function armToast(): void {
    clearTimeout(toastTimer);
    if (toast.hidden || toastHold || tacts.childElementCount > 0) return;
    toastTimer = window.setTimeout(() => {
      if (!toastHold) clearToast();
    }, 6000);
  }
  function clearToast(): void {
    clearTimeout(toastTimer);
    toast.hidden = true;
    msg.hidden = false;
    toastHold = false;
  }

  // ---------------------------------------------------------------- colours, size
  function palette(): void {
    if (!mqForced.matches) return timeline.setPalette(DARK);
    const c = (s: string): string => getComputedStyle(q(s)).color;
    timeline.setPalette(forcedPalette(c('.fc.a'), c('.fc.b'), c('.fc.c'), c('.fc.d')));
  }
  on(mqForced, 'change', palette);
  on(mqMotion, 'change', () => timeline.kick());
  on(document, 'fullscreenchange', () => {
    host.raise();
    if (placed) place(placed.rect, { width: innerWidth, height: innerHeight });
  });

  const ro = new ResizeObserver((entries) => {
    for (const en of entries) timeline.resize(en.contentRect.width, devicePixelRatio || 1);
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
  function place(rect: DOMRectReadOnly, viewport: { width: number; height: number }): void {
    if (destroyed) return;
    placed = { rect, vw: viewport.width, vh: viewport.height };
    box = null; // the canvas may have moved (scroll, resize, fullscreen)
    const vw = viewport.width;
    const vh = viewport.height;
    const r = rect;
    const fs = !!document.fullscreenElement;
    const visible = r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw;
    const usable = !fs && visible && r.width >= LIMITS.minVideoWidth && r.height >= LIMITS.minVideoHeight;
    const maxW = Math.max(0, vw - 16);
    // A stop is one short sentence: a compact message centred in the slot the bar would take.
    const stopKind = m.state.kind === 'stop';
    // Only the compact layout scrolls. Reading scrollTop can force layout.
    const scroll = bar.classList.contains('tight') ? bar.scrollTop : 0;
    const setBox = (left: number, w: number): number => {
      if (stopKind && w > STOP_W) {
        left += (w - STOP_W) / 2;
        w = STOP_W;
      }
      bar.style.width = `${w}px`;
      bar.style.left = `${left}px`;
      bar.classList.remove('tight');
      // offsetHeight rounds to whole pixels. Keep the bottom anchored as wrapped notices resize.
      return bar.getBoundingClientRect().height;
    };
    const clampLeft = (l: number, w: number): number => Math.min(Math.max(l, 8), Math.max(8, vw - 8 - w));

    let w = Math.min(Math.max(r.width, 320), maxW);
    let left = clampLeft(r.left, w);
    // A notice without a player, or fullscreen, must dock to the viewport.
    // Skip a synchronous layout if even the two 8 px margins cannot fit.
    const roomBelow = usable && r.bottom + 16 < vh;
    let h = roomBelow ? setBox(left, w) : 0;
    let top: number | null = null;
    // Below the player the bar sits on page content: solid there, glass only over the video (DESIGN §2).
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
    const tight = h > vh - 16;
    bar.classList.toggle('tight', tight);
    bar.classList.toggle('below', below);
    if (tight) bar.scrollTop = reveal ? bar.scrollHeight : scroll;
    reveal = false;
    bar.style.top = `${Math.max(8, tight ? 8 : top)}px`;
  }

  // ---------------------------------------------------------------- update
  function sceneFromModel(): void {
    const [ws, we] = win();
    timeline.update({
      ws,
      we,
      playhead: m.playhead,
      buffered: m.buffered,
      played: m.played,
      segments: m.marks.segments ?? [],
      chapters: (m.marks.chapters ?? []).map((c) => c.time),
    });
  }

  function update(patch: Partial<BarModel>): void {
    if (destroyed) return;
    // A live window slides with every segment and re-sends the same range: only a real change moves or announces it.
    const rangeIn = patch.range && !S.sameRange(patch.range, m.range) ? patch.range : undefined;
    const kindBefore = m.state.kind;
    const msgBefore = msg.textContent;
    Object.assign(m, patch);
    m.range = { ...(rangeIn ?? m.range) };
    sceneFromModel();
    if (rangeIn && !gesture) {
      timeline.setRange(m.range, 'settle', 'both');
      announceRange();
    }
    renderChip();
    if ('playingSelection' in patch) renderPlay();
    if (patch.state || patch.maxClip !== undefined || rangeIn || patch.mode || patch.highResolution !== undefined) renderState();
    else readouts(current(), gesture ? gesture.edge : null);
    // Anything that can change the bar's height re-places it: a new kind, a new notice/stop/toast (other sentence
    // or actions), a range or limit that changes the message line, mode, heights. Progress ticks (same busy
    // kind, new fraction) never do: that forced layouts and reset an inner scroll.
    const reshaped =
      (patch.state && (patch.state.kind !== kindBefore || !busyKind(patch.state))) ||
      msg.textContent !== msgBefore ||
      patch.mode ||
      patch.heights;
    if (placed && reshaped) place(placed.rect, { width: placed.vw, height: placed.vh });
  }

  // ---------------------------------------------------------------- start
  sceneFromModel();
  timeline.setRange(m.range, 'open', 'both');
  tlEl.classList.add('on');
  palette();
  renderChip();
  renderState();
  // Callers place synchronously with the player or notice rect before focus.
  // A placeholder placement here would force two extra height measurements.

  return {
    el: host.el,
    update,
    place,
    focus() {
      (m.state.kind === 'stop' ? closeBtn : hs).focus({ preventScroll: true });
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      const hadFocus = focusInside || document.activeElement === host.el;
      ac.abort();
      ro.disconnect();
      timeline.destroy();
      clearTimeout(announceTimer);
      clearTimeout(toastTimer);
      // Close motion (DESIGN §5): fade + 2 px drop, then remove. Nothing listens any more and the host is
      // inert, so a re-open during the exit gets a fresh bar. No motion when reduced or not visible.
      if (mqMotion.matches || document.hidden) host.remove();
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
