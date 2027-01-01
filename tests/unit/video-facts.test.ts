// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LIMITS } from '../../src/shared/contracts';
import { bufferedSpans, chapterMarks, isEligible, readVideoFacts, type FactsVideo } from '../../src/detect/video-facts';

function ranges(...spans: [number, number][]): TimeRanges {
  return {
    length: spans.length,
    start: (i: number) => spans[i]![0],
    end: (i: number) => spans[i]![1],
  } as TimeRanges;
}

function fake(over: Partial<FactsVideo> = {}): FactsVideo {
  return {
    duration: 120,
    currentTime: 10,
    videoWidth: 1280,
    videoHeight: 720,
    seekable: ranges([0, 120]),
    buffered: ranges(),
    ...over,
  };
}

function rect(width: number, height: number, left = 0, top = 0): DOMRect {
  return { width, height, left, top, right: left + width, bottom: top + height, x: left, y: top } as DOMRect;
}

describe('readVideoFacts', () => {
  it('uses 0..duration for VOD', () => {
    expect(readVideoFacts(fake())).toEqual({
      duration: 120, live: false, windowStart: 0, windowEnd: 120, currentTime: 10, videoWidth: 1280, videoHeight: 720,
    });
  });

  it('uses the seekable window for live with Infinity duration', () => {
    const f = readVideoFacts(fake({ duration: Infinity, seekable: ranges([3600, 3700], [3700, 3720]), currentTime: 3715 }));
    expect(f).toMatchObject({ duration: Infinity, live: true, windowStart: 3600, windowEnd: 3720 });
  });

  it('never joins disconnected DVR windows across a gap', () => {
    const seekable = ranges([35500, 35700], [35700, 35800], [36000, 36200]);
    const at = (currentTime: number) => readVideoFacts(fake({ duration: Infinity, seekable, currentTime }));
    expect(at(35600)).toMatchObject({ windowStart: 35500, windowEnd: 35800 });
    expect(at(35900)).toMatchObject({ windowStart: 36000, windowEnd: 36200 });
    expect(at(36100)).toMatchObject({ windowStart: 36000, windowEnd: 36200 });
  });

  it('treats NaN duration with seekable ranges as live', () => {
    expect(readVideoFacts(fake({ duration: NaN, seekable: ranges([5, 65]) }))).toMatchObject({ live: true, windowStart: 5, windowEnd: 65 });
  });

  it('reports an empty window when nothing is known yet', () => {
    const f = readVideoFacts(fake({ duration: NaN, seekable: ranges(), videoWidth: 0, videoHeight: 0 }));
    expect(f).toMatchObject({ duration: 0, live: false, windowStart: 0, windowEnd: 0, videoWidth: 0 });
  });
});

describe('bufferedSpans', () => {
  it('lists the buffered ranges', () => {
    expect(bufferedSpans(fake({ buffered: ranges([0, 12.5], [30, 44]) }))).toEqual([[0, 12.5], [30, 44]]);
  });
});

describe('chapterMarks', () => {
  it('reads chapter cues, skips other kinds and null cues', () => {
    const tracks = [
      { kind: 'subtitles', cues: [{ startTime: 1, text: 'hello' }] },
      { kind: 'chapters', cues: null },
      { kind: 'chapters', cues: [{ startTime: 60, text: 'Boss fight ' }, { startTime: 0, text: 'Intro' }] },
    ];
    expect(chapterMarks({ textTracks: tracks })).toEqual([
      { time: 0, label: 'Intro' },
      { time: 60, label: 'Boss fight' },
    ]);
  });

  it('is empty without text tracks', () => {
    expect(chapterMarks({ textTracks: null })).toEqual([]);
    expect(chapterMarks(document.createElement('video'))).toEqual([]);
  });
});

describe('isEligible', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('accepts a big VOD in view', () => {
    expect(isEligible(fake(), rect(640, 360), LIMITS)).toBe(true);
  });

  it('accepts exactly the minimum size', () => {
    expect(isEligible(fake(), rect(200, 112), LIMITS)).toBe(true);
  });

  it('rejects a small video', () => {
    expect(isEligible(fake(), rect(199, 300), LIMITS)).toBe(false);
    expect(isEligible(fake(), rect(300, 111), LIMITS)).toBe(false);
  });

  it('rejects a video with no duration and no seekable window (readyState may be low)', () => {
    expect(isEligible(fake({ duration: NaN, seekable: ranges() }), rect(640, 360), LIMITS)).toBe(false);
    expect(isEligible(fake({ duration: Infinity, seekable: ranges() }), rect(640, 360), LIMITS)).toBe(false);
  });

  it('accepts live with a seekable window', () => {
    expect(isEligible(fake({ duration: Infinity, seekable: ranges([0, 30]) }), rect(640, 360), LIMITS)).toBe(true);
  });

  it('rejects a video scrolled out of the viewport', () => {
    vi.stubGlobal('innerWidth', 1024);
    vi.stubGlobal('innerHeight', 768);
    expect(isEligible(fake(), rect(640, 360, 0, 2000), LIMITS)).toBe(false);
  });

  it('rejects a hidden or detached element', () => {
    const v = document.createElement('video');
    Object.defineProperty(v, 'duration', { value: 120 });
    Object.defineProperty(v, 'seekable', { value: ranges([0, 120]) });
    expect(isEligible(v, rect(640, 360), LIMITS)).toBe(false); // not in the document
    document.body.appendChild(v);
    expect(isEligible(v, rect(640, 360), LIMITS)).toBe(true);
    v.style.visibility = 'hidden';
    expect(isEligible(v, rect(640, 360), LIMITS)).toBe(false);
    v.remove();
  });
});
