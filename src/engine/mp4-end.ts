// Ends every track of a finished MP4 at the clip's length, using the edit list.
//
// A stream copy cannot stop on any frame it likes. With B-frames, the last wanted frames are
// decoded from a reference frame that is shown after the end, so that frame has to be in the
// file. Mediabunny keeps it and lets the edit list run to the last packet, so a player showed
// one or two frames past the end, and skipped the frame in between. Cutting the edit list at
// the clip length keeps the reference frame for decoding but hides it, so the player shows
// exactly the frames in [start, end).

const u32 = (b: Uint8Array, p: number): number => new DataView(b.buffer, b.byteOffset).getUint32(p);
const u64 = (b: Uint8Array, p: number): number => Number(new DataView(b.buffer, b.byteOffset).getBigUint64(p));
const i32 = (b: Uint8Array, p: number): number => new DataView(b.buffer, b.byteOffset).getInt32(p);
const i64 = (b: Uint8Array, p: number): number => Number(new DataView(b.buffer, b.byteOffset).getBigInt64(p));
const setU32 = (b: Uint8Array, p: number, v: number): void => new DataView(b.buffer, b.byteOffset).setUint32(p, v);
const setU64 = (b: Uint8Array, p: number, v: number): void => new DataView(b.buffer, b.byteOffset).setBigUint64(p, BigInt(v));
const type = (b: Uint8Array, p: number): string => String.fromCharCode(b[p + 4]!, b[p + 5]!, b[p + 6]!, b[p + 7]!);

interface Box {
  type: string;
  start: number;
  /** Where the children or the payload begin. */
  body: number;
  end: number;
}

/** The boxes directly inside [from, to). Null when a size does not fit. */
function childBoxes(b: Uint8Array, from: number, to: number): Box[] | null {
  const out: Box[] = [];
  let p = from;
  while (p + 8 <= to) {
    let size = u32(b, p);
    let body = p + 8;
    if (size === 1) {
      if (p + 16 > to) return null;
      size = u64(b, p + 8);
      body = p + 16;
    } else if (size === 0) size = to - p;
    if (size < body - p || p + size > to) return null;
    out.push({ type: type(b, p), start: p, body, end: p + size });
    p += size;
  }
  return out;
}

const find = (boxes: Box[], t: string): Box | undefined => boxes.find((x) => x.type === t);

/**
 * Duration field of a full box (mvhd, tkhd): its offset and width for the box's version. Null when
 * the box ends before the field does, so no read runs into the next box.
 */
function durationField(b: Uint8Array, box: Box): { at: number; wide: boolean } | null {
  const wide = b[box.body] === 1;
  const at = box.body + (box.type === 'mvhd' ? 16 : 20) + (wide ? 8 : 0);
  return at + (wide ? 8 : 4) <= box.end ? { at, wide } : null;
}
const readDur = (b: Uint8Array, f: { at: number; wide: boolean }): number => (f.wide ? u64(b, f.at) : u32(b, f.at));
function writeDur(b: Uint8Array, f: { at: number; wide: boolean }, v: number): void {
  if (f.wide) setU64(b, f.at, v);
  else setU32(b, f.at, v);
}

/** An edts box with one edit: `duration` (movie timescale) of the media from its time 0. */
function editBox(duration: number): Uint8Array {
  const b = new Uint8Array(36);
  setU32(b, 0, 36);
  b.set([0x65, 0x64, 0x74, 0x73], 4); // edts
  setU32(b, 8, 28);
  b.set([0x65, 0x6c, 0x73, 0x74], 12); // elst, version 0
  setU32(b, 20, 1);
  setU32(b, 24, duration);
  setU32(b, 28, 0); // media time
  setU32(b, 32, 0x10000); // rate 1.0
  return b;
}

/**
 * The moov box `moov` with every track ending at `seconds`, or null when nothing is longer or
 * the box is not one this can change safely. `canGrow`: the moov is the last box of the file, so
 * an edit list may be added to a track that has none (nothing after it moves).
 */
export function endMovieAt(moov: Uint8Array, seconds: number, canGrow: boolean): Uint8Array | null {
  const b = moov.slice();
  const top = childBoxes(b, 0, b.length)?.[0];
  if (!top || top.type !== 'moov') return null;
  const kids = childBoxes(b, top.body, top.end);
  const mvhd = kids && find(kids, 'mvhd');
  const movieDur = mvhd && durationField(b, mvhd);
  if (!kids || !mvhd || !movieDur) return null;
  // The timescale is the 4 bytes just before the duration.
  const timescale = u32(b, movieDur.at - 4);
  if (!timescale) return null;
  const limit = Math.round(seconds * timescale);
  if (limit <= 0) return null;

  let changed = false;
  let longest = 0;
  /** Byte offsets of the traks that need an edit list added, with their header positions. */
  const inserts: Box[] = [];
  for (const trak of kids.filter((k) => k.type === 'trak')) {
    const parts = childBoxes(b, trak.body, trak.end);
    const tkhd = parts && find(parts, 'tkhd');
    if (!parts || !tkhd) return null;
    const dur = durationField(b, tkhd);
    if (!dur) return null;
    let length = readDur(b, dur);
    if (length > limit) {
      const elst = (() => {
        const edts = find(parts, 'edts');
        const inner = edts && childBoxes(b, edts.body, edts.end);
        return inner && find(inner, 'elst');
      })();
      if (elst) {
        if (elst.body + 8 > elst.end) return null;
        const v1 = b[elst.body] === 1;
        const count = u32(b, elst.body + 4);
        const step = v1 ? 20 : 12;
        if (elst.body + 8 + count * step > elst.end) return null;
        let total = 0;
        for (let i = 0; i < count; i++) {
          const q = elst.body + 8 + i * step;
          const seg = v1 ? u64(b, q) : u32(b, q);
          const mediaTime = v1 ? i64(b, q + 8) : i32(b, q + 4);
          const kept = Math.min(seg, limit - total);
          // An edit that would shrink to nothing cannot be dropped in place: leave the file alone.
          if (kept <= 0 && mediaTime !== -1) return null;
          if (v1) setU64(b, q, Math.max(kept, 0));
          else setU32(b, q, Math.max(kept, 0));
          total += Math.max(kept, 0);
        }
        length = total;
      } else {
        if (!canGrow || limit > 0xffffffff) return null;
        inserts.push(tkhd);
        length = limit;
      }
      writeDur(b, dur, length);
      changed = true;
    }
    longest = Math.max(longest, length);
  }
  if (!changed) return null;
  writeDur(b, movieDur, Math.min(readDur(b, movieDur), longest));
  if (!inserts.length) return b;

  // Add an edts after each tkhd that lacked one, and grow the trak and moov sizes to match.
  const pieces: Uint8Array[] = [];
  let at = 0;
  for (const tkhd of inserts) {
    pieces.push(b.subarray(at, tkhd.end), editBox(limit));
    at = tkhd.end;
  }
  pieces.push(b.subarray(at));
  const out = new Uint8Array(b.length + 36 * inserts.length);
  let p = 0;
  for (const piece of pieces) {
    out.set(piece, p);
    p += piece.length;
  }
  const grow = (box: Box, by: number): boolean => {
    const shift = inserts.filter((t) => t.end <= box.start).length * 36;
    const start = box.start + shift;
    if (box.body - box.start === 16) setU64(out, start + 8, box.end - box.start + by);
    else if (box.end - box.start + by > 0xffffffff) return false;
    else setU32(out, start, box.end - box.start + by);
    return true;
  };
  for (const trak of kids.filter((k) => k.type === 'trak')) {
    const added = inserts.filter((t) => t.start >= trak.start && t.end <= trak.end).length * 36;
    if (added && !grow(trak, added)) return null;
  }
  if (!grow(top, 36 * inserts.length)) return null;
  return out;
}
