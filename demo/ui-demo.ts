/**
 * UI-only harness for the clip bar and the Clip pill (demo/ui.html).
 * Everything here that is not createClipBar/createPill is HARNESS: the fake save
 * progress, the fake HLS marks, chapters and the 2 h window exist only to judge
 * the UI and never ship.
 */
import type { BarAction, BarCallbacks, BarModel, BarState, ClipBar, ClipRange, TimeSpan } from '../src/shared/contracts';
import { LIMITS } from '../src/shared/contracts';
import { t } from '../src/shared/i18n';
import { defaultRange, formatDuration } from '../src/shared/time';
import { createClipBar } from '../src/ui/bar';
import { createPill, type Pill } from '../src/ui/pill';

interface SeekTarget {
  readonly seeking: boolean;
  currentTime: number;
}

/**
 * One seek in flight (mockup C): while the element is still seeking only the
 * latest wanted time is kept, and it is applied on `seeked`. The bar itself
 * never seeks; the controller has its own fuller queue.
 */
function createSeekQueue(target: SeekTarget): { want(t: number): void; seeked(): void } {
  let pending: number | null = null;
  return {
    want(t) {
      if (target.seeking) pending = t;
      else {
        pending = null;
        target.currentTime = t;
      }
    },
    seeked() {
      if (pending === null) return;
      const t = pending;
      pending = null;
      target.currentTime = t;
    },
  };
}

const video = document.getElementById('v') as HTMLVideoElement;
const log = document.getElementById('log') as HTMLOutputElement;
const seeker = createSeekQueue(video);
video.addEventListener('seeked', () => seeker.seeked());

let bar: ClipBar | null = null;
let pill: Pill | null = null;
let range: ClipRange = { start: 0, end: 30 };
let long = false;
let marks = false;
let mode: 'mp4' | 'hls' | 'record' = 'mp4';
let height: number | null = null;
let job = 0;
let stopAt: number | null = null;
const calls: Record<string, number> = {};

const say = (s: string): void => {
  log.textContent = s;
};
const spans = (r: TimeRanges): TimeSpan[] => Array.from({ length: r.length }, (_, i) => [r.start(i), r.end(i)] as const);
const windowEnd = (): number => (long ? 7200 : Number.isFinite(video.duration) ? video.duration : 0);

function marksFor(): BarModel['marks'] {
  if (!marks) return {};
  const end = windowEnd();
  const segments: number[] = [];
  for (let s = 6; s < end; s += 6) segments.push(s);
  return {
    segments,
    chapters: [
      { time: 30, label: 'Key light' },
      { time: 75, label: 'Bounce card' },
    ],
  };
}

function modeFields(): Pick<BarModel, 'mode' | 'modeDetail' | 'heights' | 'height' | 'maxClip'> {
  const len = range.end - range.start;
  if (mode === 'record') {
    return {
      mode: 'record',
      // The controller localizes this; the harness only shows its shape.
      modeDetail: `${formatDuration(len)} takes ${formatDuration(len)}`,
      heights: [],
      height: null,
      maxClip: LIMITS.maxRecordClip,
    };
  }
  if (mode === 'hls') {
    return {
      mode: 'fast',
      modeDetail: `HLS · ${height ?? 1080}p`,
      heights: [1080, 720, 360],
      height,
      maxClip: LIMITS.maxFastClip,
    };
  }
  return { mode: 'fast', modeDetail: 'MP4 · 360p', heights: [360], height: null, maxClip: LIMITS.maxFastClip };
}

function model(state: BarState = { kind: 'ready' }): BarModel {
  return {
    windowStart: 0,
    windowEnd: windowEnd(),
    range,
    playhead: video.currentTime,
    state,
    buffered: spans(video.buffered),
    played: spans(video.played),
    marks: marksFor(),
    ...modeFields(),
  };
}

const count = (name: string): void => {
  calls[name] = (calls[name] ?? 0) + 1;
};

const seekTo = (s: number): void => seeker.want(Math.min(s, Math.max(0, video.duration - 0.05)));

const callbacks: BarCallbacks & { onSeek(time: number): void } = {
  onRangeChange(r, edge, phase) {
    count('onRangeChange');
    range = r;
    seekTo(edge === 'end' ? r.end : r.start);
    say(`onRangeChange ${r.start}-${r.end} ${edge} ${phase}`);
    if (phase === 'commit' && mode === 'record') bar?.update({ modeDetail: modeFields().modeDetail });
  },
  onSave() {
    count('onSave');
    startFakeSave();
  },
  onCancel() {
    count('onCancel');
    clearInterval(job);
    bar?.update({ state: { kind: 'notice', tone: 'info', message: t('noticeCancelled'), actions: [] } });
  },
  onClose() {
    count('onClose');
    close();
  },
  onAction(id) {
    count('onAction');
    say(`onAction ${id}`);
    if (id === 'record-instead') {
      mode = 'record';
      bar?.update({ ...modeFields(), state: { kind: 'ready' } });
    } else if (id === 'retry') startFakeSave();
    else bar?.update({ state: { kind: 'ready' } });
  },
  onPlaySelection() {
    count('onPlaySelection');
    // The controller's toggle: the same control pauses the selection while it plays.
    if (stopAt !== null && !video.paused) {
      stopAt = null;
      video.pause();
      return;
    }
    stopAt = range.end;
    video.currentTime = range.start;
    void video.play();
  },
  onHeight(h) {
    count('onHeight');
    height = h;
    bar?.update(modeFields());
  },
  onSeek(time) {
    count('onSeek');
    seekTo(time);
  },
};

/** HARNESS ONLY: fake progress so the saving state can be judged. The product uses real engine progress. */
function startFakeSave(): void {
  clearInterval(job);
  const kind = mode === 'record' ? 'recording' : 'saving';
  let f = 0;
  bar?.update({ state: { kind, fraction: 0 } });
  job = window.setInterval(() => {
    f = Math.min(1, f + 0.04);
    if (f >= 1) {
      clearInterval(job);
      bar?.update({ state: savedState() });
    } else bar?.update({ state: { kind, fraction: f } });
  }, 120);
}

function savedState(): BarState {
  const actions: BarAction[] = [{ id: 'open-handoff', label: t('actionOpenHandoff') }];
  return { kind: 'saved', filename: 'clip-spring-workshop-session-3-0m45s-1m15s.mp4', actions };
}

let placeQueued = 0;
function queuePlace(): void {
  if (placeQueued || (!bar && !pill)) return;
  placeQueued = requestAnimationFrame(() => {
    placeQueued = 0;
    bar?.place(video.getBoundingClientRect(), { width: document.documentElement.clientWidth, height: innerHeight });
    if (pill) pill.place(video.getBoundingClientRect());
  });
}

function open(): void {
  pill?.destroy();
  pill = null;
  if (bar) return bar.focus();
  range = defaultRange(video.currentTime, 0, windowEnd(), LIMITS.defaultClip);
  bar = createClipBar(model(), callbacks);
  bar.place(video.getBoundingClientRect(), { width: document.documentElement.clientWidth, height: innerHeight });
  bar.focus();
}

function close(): void {
  clearInterval(job);
  bar?.destroy();
  bar = null;
}

function showPill(): void {
  close();
  pill?.destroy();
  pill = createPill({ label: t('pillClip'), ariaLabel: t('pillClipAria'), onClick: open });
  pill.place(video.getBoundingClientRect());
}

// Video -> bar. A rAF follows the playhead only while the video plays.
let follow = 0;
function pushVideo(): void {
  bar?.update({
    playhead: video.currentTime,
    buffered: spans(video.buffered),
    played: spans(video.played),
    playingSelection: stopAt !== null && !video.paused,
  });
}
function followLoop(): void {
  follow = 0;
  if (stopAt !== null && video.currentTime >= stopAt) {
    video.pause();
    stopAt = null;
  }
  pushVideo();
  if (!video.paused) follow = requestAnimationFrame(followLoop);
}
video.addEventListener('play', () => {
  if (!follow) follow = requestAnimationFrame(followLoop);
});
for (const ev of ['play', 'pause', 'seeked', 'progress', 'durationchange']) video.addEventListener(ev, pushVideo);
addEventListener('scroll', queuePlace, { passive: true, capture: true });
addEventListener('resize', queuePlace, { passive: true });
new ResizeObserver(queuePlace).observe(video);

const stateFor: Record<string, () => BarState> = {
  ready: () => ({ kind: 'ready' }),
  saving: () => ({ kind: 'saving', fraction: 0.42 }),
  recording: () => ({ kind: 'recording', fraction: 0.4 }),
  saved: savedState,
  notice: () => ({
    kind: 'notice',
    tone: 'warn',
    message: t('noticeCors'),
    actions: [{ id: 'record-instead', label: t('actionRecordInstead'), primary: true }],
  }),
  error: () => ({
    kind: 'notice',
    tone: 'error',
    message: t('noticeNetwork'),
    actions: [
      { id: 'retry', label: t('actionRetry'), primary: true },
      { id: 'dismiss', label: t('actionDismiss') },
    ],
  }),
  drm: () => ({ kind: 'stop', reason: 'drm', message: t('stopDrm') }),
  blocked: () => ({ kind: 'stop', reason: 'blocked-host', message: t('stopBlockedHost') }),
  novideo: () => ({ kind: 'stop', reason: 'no-video', message: t('stopNoVideo') }),
};

function force(f: string, btn?: HTMLElement): void {
  const toggle = (): boolean => {
    const v = btn?.getAttribute('aria-pressed') !== 'true';
    btn?.setAttribute('aria-pressed', String(v));
    return v;
  };
  if (f === 'open') return open();
  if (f === 'pill') return showPill();
  if (f === 'close') return close();
  if (f === 'fullscreen') {
    void (document.querySelector('.player') as HTMLElement).requestFullscreen();
    return;
  }
  if (f === 'fullscreen-video') {
    void video.requestFullscreen();
    return;
  }
  if (f === 'rtl') {
    document.documentElement.dir = toggle() ? 'rtl' : 'ltr';
    return queuePlace();
  }
  if (!bar) open();
  clearInterval(job);
  if (f === 'mp4' || f === 'hls' || f === 'record') {
    mode = f;
    return bar!.update({ ...modeFields(), state: { kind: 'ready' } });
  }
  if (f === 'marks') {
    marks = toggle();
    return bar!.update({ marks: marksFor() });
  }
  if (f === 'long') {
    long = toggle();
    range = defaultRange(video.currentTime, 0, windowEnd(), LIMITS.defaultClip);
    return bar!.update({ windowEnd: windowEnd(), range, marks: marksFor() });
  }
  if (f === 'toolong') {
    range = { start: 0, end: Math.min(windowEnd(), 100) };
    return bar!.update({ range, maxClip: 60, state: { kind: 'ready' } });
  }
  const st = stateFor[f];
  if (st) bar!.update({ state: st(), maxClip: modeFields().maxClip });
  // The picker's page-level message: no video rect, so it docks at the bottom centre of the viewport.
  if (f === 'novideo') bar!.place(new DOMRect(0, innerHeight + 1, 0, 0), { width: document.documentElement.clientWidth, height: innerHeight });
}

document.querySelector('.strip')!.addEventListener('click', (e) => {
  const b = (e.target as Element).closest('button');
  if (!b) return;
  if (b.dataset.page) {
    b.setAttribute('aria-pressed', String(document.body.classList.toggle(b.dataset.page)));
    return;
  }
  if (b.dataset.f) force(b.dataset.f, b);
});

// For tests/ui/shoot-ui.mjs.
Object.assign(window, {
  __h: {
    open,
    close,
    showPill,
    force: (f: string) => force(f, document.querySelector<HTMLElement>(`[data-f="${f}"]`) ?? undefined),
    calls,
    bar: () => bar,
    range: () => range,
  },
});

const start = (): void => {
  video.currentTime = 45;
  if (new URLSearchParams(location.search).has('pill')) showPill();
  else if (!new URLSearchParams(location.search).has('idle')) open();
};
// A cached reload can have metadata before this script runs.
if (video.readyState >= HTMLMediaElement.HAVE_METADATA) start();
else video.addEventListener('loadedmetadata', start, { once: true });
