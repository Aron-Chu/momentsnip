/**
 * The last guard before a clip is saved. A site can put another file at an address the player has already read, so the
 * file is held against what the bar read there when it opened (compareBytes in clip.ts). And a file worked out from what the page asked for, and not from the video's own
 * address, can be another film: one the page loaded earlier, or beside it. So what the file shows is held against what
 * the player showed at the same moment, both very small, where another size, a little time or another colour range make
 * no difference. Another film stops the save; a picture that says nothing (black, one colour, unreadable) does not.
 */
import { ClipError, ENGINE_MSG, toClipError, type EngineResult, type ExtEngineRunOptions, type EngineRequest, type FileMarks, type Look, type Shot } from '../shared/contracts';
import { clipSection, openFrames } from './clip';

/** Compared at this size, and looked at for black bars at four times it. */
const W = 32, H = 18, FINE = 4;
/**
 * How alike two pictures are, -1 to 1. Measured on nine films, 26 Dec 2026: the same one up to 0.4 s off, in another
 * colour range or brightness, 0.85 or more; two others at most 0.78, and under 0.5 in 93 of 100. Between the two marks
 * nothing is said.
 */
const SAME = 0.7, OTHER = 0.5;
/** Less spread than this (of 255) is one colour: a fade, a black start. */
const FLAT = 8;
/** Seconds around the shown moment to look in a file, nearest first, and in a live clip, whose clock is less exact. */
const NEAR = [0, -0.1, 0.1, -0.3, 0.3, -0.5, 0.5];
const LIVE_NEAR = [0, -0.25, 0.25, -0.5, 0.5, -0.75, 0.75, -1, 1, -1.5, 1.5, -2, 2];
/** A look takes this long at most: the copy itself is mostly slower. */
const LOOK_MS = 6000;
/** On a slow line the bar may still be reading the file when Save is pressed. That read ends by itself when it stalls. */
const MARKS_MS = 45_000;
/** Two more pictures this far apart, and only soon after Save was pressed: a copy can wait for others in the queue. */
const AGAIN_MS = 300, SOON_MS = 3000;
/** A live player's picture is kept this often while its bar is open, the newest this many. */
const KEEP_MS = 2000, KEPT = 20;

type Reader = (time: number) => Promise<CanvasImageSource | null>;
type Box = [x: number, y: number, w: number, h: number];

/** `read`: its pixels are looked at next. Without it the graphics card draws, and the page does not wait for that. */
function shrink(from: CanvasImageSource, w: number, h: number, read: boolean, box?: Box): OffscreenCanvasRenderingContext2D {
  const ctx = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: read })!;
  ctx.imageSmoothingQuality = 'high';
  if (box) ctx.drawImage(from, ...box, 0, 0, w, h);
  else ctx.drawImage(from, 0, 0, w, h);
  return ctx;
}

/** The picture without its black bars, which one copy of a film can have and another not. */
function inside({ data }: ImageData, w: number, h: number): Box {
  const dark = (x: number, y: number): boolean => {
    const i = (y * w + x) * 4;
    return Math.max(data[i]!, data[i + 1]!, data[i + 2]!) < 32;
  };
  /** How many lines from one side are dark all along, up to two in five. */
  const bar = (lines: number, along: number, at: (line: number, i: number) => boolean): number => {
    for (let n = 0; n < lines * 0.4; n++) for (let i = 0; i < along; i++) if (!at(n, i)) return n;
    return 0;
  };
  const left = bar(w, h, (n, i) => dark(n, i)), right = bar(w, h, (n, i) => dark(w - 1 - n, i));
  const top = bar(h, w, (n, i) => dark(i, n)), bottom = bar(h, w, (n, i) => dark(i, h - 1 - n));
  return [left, top, w - left - right, h - top - bottom];
}

/** How alike two pictures of the same size are, whatever their brightness and contrast. NaN when one is a single colour. */
export function likeness(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let n = 0, sa = 0, sb = 0, aa = 0, bb = 0, ab = 0;
  for (let i = 0; i < a.length; i++) {
    if (i % 4 === 3) continue; // alpha
    const x = a[i]!, y = b[i]!;
    n++;
    sa += x;
    sb += y;
    aa += x * x;
    bb += y * y;
    ab += x * y;
  }
  const da = Math.sqrt(aa / n - (sa / n) ** 2), db = Math.sqrt(bb / n - (sb / n) ** 2);
  return da < FLAT || db < FLAT ? NaN : (ab / n - (sa / n) * (sb / n)) / (da * db);
}

interface Picture { whole: Uint8ClampedArray; inner: Uint8ClampedArray; box: Box }

/**
 * What a page draws first, the player's picture and the file's, takes the graphics card 50 ms. Read sooner, it holds the page up.
 * A hidden page has nobody to hold up, and its timers are slow.
 */
let first = 3;
/** Throws when the page may not read the picture. */
async function picture(from: CanvasImageSource): Promise<Picture> {
  if (!globalThis.document?.hidden && first-- > 0) await new Promise((r) => setTimeout(r, 60));
  const w = W * FINE, h = H * FINE;
  const fine = shrink(from, w, h, true);
  const box = inside(fine.getImageData(0, 0, w, h), w, h);
  const small = (b?: Box): Uint8ClampedArray => shrink(fine.canvas, W, H, true, b).getImageData(0, 0, W, H).data;
  return { whole: small(), inner: small(box), box };
}

/** Bars both have say nothing about the film. Where only one has them, the better fit counts. */
function alike(a: Picture, b: Picture): number {
  const inner = likeness(a.inner, b.inner);
  return a.box.every((v, i) => Math.abs(v - b.box[i]!) <= FINE) ? inner : Math.max(inner, likeness(a.whole, b.whole));
}

/** What `video` shows. With a `signal`, it goes on looking until that aborts (a live player: its past cannot be shown again). */
export function look(video: HTMLVideoElement, signal?: AbortSignal): Look {
  const shots: Shot[] = [];
  const src = video.currentSrc, from = performance.now();
  let last = 0;
  const shoot = (): Shot | undefined => {
    if (video.readyState < 2 || video.seeking) return;
    last = performance.now();
    const shot = { time: video.currentTime, picture: shrink(video, W * FINE, H * FINE, false).canvas };
    shots.unshift(shot);
    shots.length = Math.min(shots.length, KEPT);
    return shot;
  };
  shoot();
  if (signal) {
    video.addEventListener('seeked', shoot, { signal, passive: true });
    video.addEventListener('timeupdate', () => {
      if (performance.now() - last > KEEP_MS) shoot();
    }, { signal, passive: true });
  }
  return { shots, shoot, playing: () => !video.paused && video.currentSrc === src && performance.now() - from < SOON_MS };
}

/** True: the same film. False: another. Undefined: it cannot be told. */
async function judge(shots: AsyncIterable<Shot> | Iterable<Shot>, read: Reader, near: readonly number[]): Promise<boolean | undefined> {
  let others = 0, doubts = 0;
  for await (const shot of shots) {
    const shown = await picture(shot.picture);
    let best = NaN;
    for (const off of near) {
      const frame = await read(shot.time + off);
      const like = frame ? alike(shown, await picture(frame)) : NaN;
      if (like >= SAME) return true;
      if (!(best >= like)) best = like;
    }
    if (best >= OTHER) doubts++;
    if (best < OTHER) others++;
  }
  return others > doubts ? false : undefined;
}

/** The moment Save was pressed, and while the player plays two more: one alone may be off by a cut. */
async function* now(l: Look): AsyncGenerator<Shot> {
  const [first] = l.shots;
  if (first) yield first;
  for (let i = 0; i < 2 && l.playing(); i++) {
    await new Promise((r) => setTimeout(r, AGAIN_MS));
    const shot = l.shoot();
    if (shot) yield shot;
  }
}

/** clipSection, and nothing but the film the player showed (`opts.check`) comes out of it. */
export async function clip(req: EngineRequest, opts: ExtEngineRunOptions = {}): Promise<EngineResult> {
  const { check, signal: user } = opts;
  if (!check) {
    if (!req.direct) return clipSection(req, opts);
    // Outside the page there is no player to look at. How long the player's own file is must do.
    const marks: FileMarks = { pieces: new Map(), size: req.size };
    if (!req.size) throw new ClipError('unsupported', ENGINE_MSG.unchecked);
    const made = await clipSection(req, { ...opts, marks });
    if (!marks.met) throw new ClipError('unsupported', ENGINE_MSG.unchecked);
    return made;
  }
  const { look, start, sure, direct } = check;
  const stop = new AbortController();
  const signal = user ? AbortSignal.any([user, stop.signal]) : stop.signal;
  /** Undefined when it takes too long or cannot be read. */
  const soon = <T>(told: Promise<T | undefined>, ms = LOOK_MS): Promise<T | undefined> =>
    Promise.race([told, new Promise<undefined>((r) => {
      setTimeout(r, ms);
      signal.addEventListener('abort', () => r(undefined), { once: true });
    })]).catch(() => undefined);
  const marks = check.marks && (await soon(check.marks, MARKS_MS));
  const copy = clipSection(req, { ...opts, signal, marks });
  copy.catch(() => undefined);

  /** In the file, through the strip's reader while there is one. */
  const inFile = (): Promise<boolean | undefined> => {
    let own: Reader | undefined;
    const read: Reader = async (time) => (await check.frames?.(time).catch(() => null)) ??
      (own ??= openFrames({ url: req.url, kind: req.kind, length: req.length }, { fetchFn: opts.fetchFn, signal }))(time);
    return judge(now(look), read, NEAR);
  };
  /**
   * In the clip that was made, where it holds a moment the player showed: a live file has no other clock to go by, and
   * some servers only give a file whole.
   */
  const inClip = async (blob: Blob): Promise<boolean | undefined> => {
    const url = URL.createObjectURL(blob);
    try {
      const read = openFrames({ url, kind: 'mp4' }, { signal });
      const length = req.end - req.start;
      const held = look.shots.map((s) => ({ ...s, time: s.time - start })).filter((s) => s.time >= 0 && s.time <= length + 0.1);
      return await judge(held.slice(0, 3), async (time) => (time < 0 || time > length ? null : read(time)), LIVE_NEAR);
    } finally {
      URL.revokeObjectURL(url);
    }
  };
  const told = (async () => {
    const same = (req.anchor ? undefined : await soon(inFile())) ??
      await copy.then((r) => soon(inClip(r.blob)), () => undefined);
    // The bytes are still those the bar read when it opened: enough, where the page may not see the picture.
    if (same || user?.aborted || (same === undefined && (sure || (direct && marks?.met)))) return;
    throw new ClipError('unsupported', same === false ? ENGINE_MSG.otherPicture : direct ? ENGINE_MSG.unchecked : ENGINE_MSG.unsure);
  })();
  told.catch(() => stop.abort());
  try {
    return (await Promise.all([copy, told]))[0];
  } catch (e) {
    // The page may not read this file: what comes next may, so say first when nothing ties it to the video.
    // At the player's own address the next copy has a check of its own.
    if (!sure && !direct && toClipError(e).code === 'cors') await told;
    throw e;
  }
}
