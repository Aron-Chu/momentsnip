import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClipError, ENGINE_MSG, type EngineRequest, type FileMarks, type Look, type Shot } from '../../src/shared/contracts';

/** A picture here is a rule that says how bright it is (0 to 255) at each point of a unit square. */
type Paint = (u: number, v: number) => number;
interface Drawn { paint: Paint }
const pic = (paint: Paint): CanvasImageSource => ({ paint }) as unknown as CanvasImageSource;

class FakeCanvas {
  paint: Paint = () => 0;
  constructor(public width: number, public height: number) {}
  /** Its pixels are asked for right away, so the page waits for the drawing. */
  read = false;
  getContext(_kind?: string, how?: { willReadFrequently: boolean }): unknown {
    this.read = !!how?.willReadFrequently;
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const canvas = this;
    return {
      canvas,
      drawImage(from: Drawn & Partial<FakeCanvas>, ...at: number[]) {
        const { paint } = from;
        if (at.length === 4) canvas.paint = paint;
        else {
          const [x, y, w, h] = at as [number, number, number, number];
          canvas.paint = (u, v) => paint((x + u * w) / from.width!, (y + v * h) / from.height!);
        }
      },
      getImageData(_x: number, _y: number, w: number, h: number) {
        const data = new Uint8ClampedArray(w * h * 4);
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
          const g = canvas.paint((x + 0.5) / w, (y + 0.5) / h);
          data.set([g, g, g, 255], (y * w + x) * 4);
        }
        return { data };
      },
    };
  }
}

const read = vi.hoisted(() => ({ clip: vi.fn(), frames: vi.fn(), opened: [] as string[] }));
vi.mock('../../src/engine/clip', () => ({
  clipSection: read.clip,
  openFrames: (req: { url: string }) => {
    read.opened.push(req.url);
    return read.frames;
  },
}));
const { clip, likeness, look } = await import('../../src/engine/same');

const WAVES: Paint = (u, v) => 128 + 100 * Math.sin(9 * u) * Math.cos(5 * v);
const STRIPES: Paint = (u, v) => 128 + 100 * Math.sin(31 * v + 3 * u);
const BLACK: Paint = () => 4;
const REQ: EngineRequest = { url: 'https://cdn.test/a/index.m3u8', kind: 'hls', start: 10, end: 14 };
const RESULT = { blob: new Blob(['x']) };

const shows = (paint: Paint, time = 12, playing = false): Look => {
  const shots: Shot[] = [{ time, picture: pic(paint) }];
  return { shots, shoot: () => shots[0], playing: () => playing };
};
const check = (l: Look, sure = true) => ({ check: { look: l, start: 10, sure } });
const reads = (paint: Paint): void => {
  read.frames.mockImplementation(async () => pic(paint));
};

beforeEach(() => {
  vi.stubGlobal('OffscreenCanvas', FakeCanvas);
  Object.assign(URL, { createObjectURL: () => 'blob:made', revokeObjectURL: () => undefined });
  read.clip.mockReset().mockImplementation(async (_r, o: { signal?: AbortSignal }) => {
    await new Promise((r) => setTimeout(r, 20));
    if (o.signal?.aborted) throw new ClipError('cancelled');
    return RESULT;
  });
  read.frames.mockReset();
  read.opened.length = 0;
});
afterEach(() => vi.unstubAllGlobals());

describe('likeness', () => {
  const px = (f: (i: number) => number): number[] => Array.from({ length: 64 }, (_, i) => (i % 4 === 3 ? 255 : f(i)));

  it('ignores brightness, contrast and alpha', () => {
    const a = px((i) => 60 + (i * 37) % 120);
    expect(likeness(a, a)).toBeCloseTo(1);
    expect(likeness(a, a.map((v) => 16 + v * 0.8))).toBeCloseTo(1);
  });

  it('says that two pictures differ, and nothing about one colour', () => {
    const a = px((i) => 60 + (i * 37) % 120);
    expect(likeness(a, a.map((v) => 255 - v))).toBeLessThan(0);
    expect(likeness(a, px(() => 20))).toBeNaN();
  });
});

describe('clip', () => {
  it('saves the film the player shows, also a little off in time or in another colour range', async () => {
    read.frames.mockImplementation(async (t: number) => pic(Math.abs(t - 12.3) < 0.01 ? (u, v) => 16 + WAVES(u, v) * 0.86 : STRIPES));
    await expect(clip(REQ, check(shows(WAVES)))).resolves.toBe(RESULT);
  });

  it('saves the same film with black bars, and one under a small overlay', async () => {
    reads((u, v) => (v < 0.125 || v > 0.875 ? 0 : WAVES(u, (v - 0.125) / 0.75)));
    await expect(clip(REQ, check(shows(WAVES)))).resolves.toBe(RESULT);
    reads(WAVES);
    await expect(clip(REQ, check(shows((u, v) => (u > 0.8 && v < 0.2 ? 255 : WAVES(u, v)))))).resolves.toBe(RESULT);
  });

  it('stops another film, and the copy with it', async () => {
    reads(STRIPES);
    await expect(clip(REQ, check(shows(WAVES)))).rejects.toMatchObject({ message: ENGINE_MSG.otherPicture });
    expect(read.clip.mock.calls[0]![1].signal.aborted).toBe(true);
  });

  it('says nothing about a black picture or a file it cannot read, unless the requests could not be trusted', async () => {
    reads(WAVES);
    await expect(clip(REQ, check(shows(BLACK)))).resolves.toBe(RESULT);
    await expect(clip(REQ, check(shows(BLACK), false))).rejects.toMatchObject({ message: ENGINE_MSG.unsure });
    read.frames.mockRejectedValue(new Error('no'));
    await expect(clip(REQ, check(shows(WAVES)))).resolves.toBe(RESULT);
    await expect(clip(REQ, check(shows(WAVES), false))).rejects.toMatchObject({ message: ENGINE_MSG.unsure });
  });

  it('looks in the finished clip when the file itself cannot be read in parts', async () => {
    read.frames.mockImplementation(async () => {
      if (read.opened.at(-1) !== 'blob:made') throw new Error('no ranges');
      return pic(STRIPES);
    });
    await expect(clip(REQ, check(shows(WAVES)))).rejects.toMatchObject({ message: ENGINE_MSG.otherPicture });
    expect(read.opened).toEqual([REQ.url, 'blob:made']);
  });

  it('looks for what a live player showed inside the clip only, and only at moments the clip holds', async () => {
    reads(STRIPES);
    const live = { ...REQ, anchor: { url: 'https://cdn.test/a/9.ts', time: 11 } } as unknown as EngineRequest;
    await expect(clip(live, check(shows(WAVES)))).rejects.toMatchObject({ message: ENGINE_MSG.otherPicture });
    expect(read.opened).toEqual(['blob:made']);
    await expect(clip(live, check(shows(WAVES, 40)))).resolves.toBe(RESULT);
  });

  it('goes by most of what it saw while the player plays', async () => {
    // One moment is over a cut: the file is a different scene there and only there.
    let n = 0;
    const l = { ...shows(WAVES, 12, true), shoot: () => ({ time: 12.3 + n++, picture: pic(WAVES) }) };
    read.frames.mockImplementation(async (t: number) => pic(t > 12.6 ? WAVES : STRIPES));
    await expect(clip(REQ, check(l))).resolves.toBe(RESULT);
  });

  it('keeps the reason of a copy that failed, and passes one with nothing to check', async () => {
    reads(WAVES);
    read.clip.mockRejectedValue(new ClipError('drm'));
    await expect(clip(REQ, check(shows(WAVES)))).rejects.toMatchObject({ code: 'drm' });
    read.clip.mockResolvedValue(RESULT);
    read.opened.length = 0;
    await expect(clip(REQ, {})).resolves.toBe(RESULT);
    expect(read.opened).toEqual([]);
  });
});

describe('a file at the player\'s own address', () => {
  const FILE: EngineRequest = { url: 'https://cdn.test/v.mp4', kind: 'mp4', start: 10, end: 14 };
  const own = (l: Look, marks?: Promise<FileMarks | undefined>, sure = false) => ({ check: { look: l, start: 10, sure, direct: true, marks } });
  const known = (met = false) => Promise.resolve<FileMarks>({ pieces: new Map([[1, 7]]), met });

  it('is saved when the picture is the player\'s, or when its bytes are still the same', async () => {
    reads(WAVES);
    await expect(clip(FILE, own(shows(WAVES)))).resolves.toBe(RESULT);
    // A page may show a film it may not read.
    read.frames.mockRejectedValue(new Error('no'));
    const marks = known(true);
    await expect(clip(FILE, own(shows(WAVES), marks))).resolves.toBe(RESULT);
    expect(read.clip.mock.lastCall![1].marks).toBe(await marks);
  });

  it('is not saved when it shows another film, even with the bytes the bar read: it may have changed before that', async () => {
    reads(STRIPES);
    await expect(clip(FILE, own(shows(WAVES), known(true)))).rejects.toMatchObject({ message: ENGINE_MSG.otherPicture });
  });

  it('is not saved without a word when neither could be compared, unless that was said before', async () => {
    reads(WAVES);
    for (const marks of [() => undefined, known, () => Promise.reject(new Error('no')), () => Promise.resolve(undefined)]) {
      await expect(clip(FILE, own(shows(BLACK), marks()))).rejects.toMatchObject({ message: ENGINE_MSG.unchecked });
    }
    await expect(clip(FILE, own(shows(BLACK), known(), true))).resolves.toBe(RESULT);
  });

  it('keeps the reason when the page may not read it: the next copy has its own check', async () => {
    read.frames.mockRejectedValue(new ClipError('cors'));
    read.clip.mockRejectedValue(new ClipError('cors'));
    await expect(clip(FILE, own(shows(WAVES)))).rejects.toMatchObject({ code: 'cors' });
  });

  it('outside the page needs the length of the player\'s file, and the copy to have been held against it', async () => {
    await expect(clip({ ...FILE, direct: true })).rejects.toMatchObject({ message: ENGINE_MSG.unchecked });
    expect(read.clip).not.toHaveBeenCalled();
    await expect(clip({ ...FILE, direct: true, size: 1000 })).rejects.toMatchObject({ message: ENGINE_MSG.unchecked });
    read.clip.mockImplementation(async (_r, o: { marks: FileMarks }) => {
      expect(o.marks.size).toBe(1000);
      o.marks.met = true;
      return RESULT;
    });
    await expect(clip({ ...FILE, direct: true, size: 1000 })).resolves.toBe(RESULT);
  });
});

describe('the wait before the first pictures are read', () => {
  /** How long the check waited, each time it did, on a page of its own. */
  async function waits(hidden: boolean): Promise<unknown[]> {
    vi.resetModules();
    vi.stubGlobal('document', { hidden });
    const timer = vi.spyOn(globalThis, 'setTimeout');
    const page = await import('../../src/engine/same');
    reads(WAVES);
    for (let i = 0; i < 3; i++) await page.clip(REQ, check(shows(WAVES)));
    const all = timer.mock.calls.map(([, ms]) => ms).filter((ms) => ms === 60);
    timer.mockRestore();
    return all;
  }

  it('is there for three only, and never on a hidden page, where each would take a second', async () => {
    expect(await waits(false)).toEqual([60, 60, 60]);
    expect(await waits(true)).toEqual([]);
  });
});

describe('look', () => {
  const player = () => Object.assign(new EventTarget(), {
    readyState: 4, seeking: false, paused: false, currentTime: 5, currentSrc: 'blob:a', paint: WAVES,
  });
  const watch = (v: ReturnType<typeof player>, signal?: AbortSignal): Look => look(v as unknown as HTMLVideoElement, signal);

  it('takes one picture, and stops taking more when the video changes', () => {
    const v = player();
    const l = watch(v);
    expect(l.shots.map((s) => s.time)).toEqual([5]);
    expect(l.playing()).toBe(true);
    v.currentSrc = 'blob:b';
    expect(l.playing()).toBe(false);
  });

  it('only draws at the press: reading it there would hold the page up', () => {
    expect((watch(player()).shoot()!.picture as unknown as FakeCanvas).read).toBe(false);
  });

  it('takes none while there is no picture', () => {
    const v = player();
    v.seeking = true;
    expect(watch(v).shots).toEqual([]);
  });

  it('goes on for a live player until its bar closes', () => {
    const v = player();
    const bar = new AbortController();
    const l = watch(v, bar.signal);
    v.currentTime = 3;
    v.dispatchEvent(new Event('seeked'));
    expect(l.shots.map((s) => s.time)).toEqual([3, 5]);
    bar.abort();
    v.currentTime = 9;
    v.dispatchEvent(new Event('seeked'));
    expect(l.shots).toHaveLength(2);
  });
});
