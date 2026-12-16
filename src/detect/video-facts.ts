import type { TimeSpan, TimelineMarks, VideoFacts } from '../shared/contracts';

type Ranges = Pick<TimeRanges, 'length' | 'start' | 'end'>;

/** The parts of a <video> the facts are read from (a real element fits). */
export interface FactsVideo {
  duration: number;
  currentTime: number;
  videoWidth: number;
  videoHeight: number;
  seekable: Ranges;
  buffered: Ranges;
}

function seekableWindow(r: Ranges | null | undefined): TimeSpan | null {
  if (!r || r.length === 0) return null;
  const start = r.start(0);
  const end = r.end(r.length - 1);
  return Number.isFinite(start) && Number.isFinite(end) && end > start ? [start, end] : null;
}

export function readVideoFacts(video: FactsVideo): VideoFacts {
  const d = video.duration;
  const base = {
    currentTime: Number.isFinite(video.currentTime) ? video.currentTime : 0,
    videoWidth: video.videoWidth || 0,
    videoHeight: video.videoHeight || 0,
  };
  if (Number.isFinite(d) && d > 0) {
    return { ...base, duration: d, live: false, windowStart: 0, windowEnd: d };
  }
  // Live (or MSE without a known end): duration is Infinity or NaN; the window is what the player can seek in.
  const win = seekableWindow(video.seekable);
  if (win || d === Infinity) {
    const [start, end] = win ?? [base.currentTime, base.currentTime];
    return { ...base, duration: Infinity, live: true, windowStart: start, windowEnd: end };
  }
  return { ...base, duration: 0, live: false, windowStart: 0, windowEnd: 0 };
}

export function bufferedSpans(video: Pick<FactsVideo, 'buffered'>): TimeSpan[] {
  const out: TimeSpan[] = [];
  const b = video.buffered;
  if (!b) return out;
  for (let i = 0; i < b.length; i++) {
    const s = b.start(i);
    const e = b.end(i);
    if (Number.isFinite(s) && Number.isFinite(e) && e > s) out.push([s, e]);
  }
  return out;
}

interface ChapterTrackLike {
  kind: string;
  cues: ArrayLike<{ startTime: number; text?: string; id?: string }> | null;
}

/** Chapter starts from text tracks of kind "chapters". Cues are null while a track is disabled. */
export function chapterMarks(video: { textTracks?: ArrayLike<ChapterTrackLike> | null }): NonNullable<TimelineMarks['chapters']> {
  const out: { time: number; label: string }[] = [];
  const tracks = video.textTracks;
  if (!tracks) return out;
  for (let i = 0; i < tracks.length; i++) {
    const track = tracks[i];
    if (!track || track.kind !== 'chapters' || !track.cues) continue;
    for (let j = 0; j < track.cues.length; j++) {
      const cue = track.cues[j];
      if (!cue || !Number.isFinite(cue.startTime)) continue;
      out.push({ time: cue.startTime, label: (cue.text ?? cue.id ?? '').trim() });
    }
  }
  return out.sort((a, b) => a.time - b.time);
}

export interface EligibilityLimits {
  minVideoWidth: number;
  minVideoHeight: number;
}

type RectLike = Pick<DOMRectReadOnly, 'width' | 'height' | 'top' | 'left' | 'bottom' | 'right'>;

/**
 * REQUIREMENTS F2: visible, at least 200x112 on screen, and has a duration or a live
 * seekable window. readyState is deliberately not checked: metadata may still be loading.
 */
export function isEligible(
  video: FactsVideo & { isConnected?: boolean },
  rect: RectLike,
  limits: EligibilityLimits,
): boolean {
  if (video.isConnected === false) return false;
  if (rect.width < limits.minVideoWidth || rect.height < limits.minVideoHeight) return false;
  const vw = globalThis.innerWidth;
  const vh = globalThis.innerHeight;
  if (typeof vw === 'number' && typeof vh === 'number' && vw > 0 && vh > 0) {
    if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= vw || rect.top >= vh) return false;
  }
  if (typeof getComputedStyle === 'function' && video instanceof Element) {
    const style = getComputedStyle(video);
    if (style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') return false;
  }
  const facts = readVideoFacts(video);
  return facts.live ? facts.windowEnd > facts.windowStart : facts.duration > 0;
}
