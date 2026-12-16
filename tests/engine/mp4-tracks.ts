// Reads the per-track timing of an MP4's moov: tkhd duration and edit list, in movie timescale units.

export interface Edit {
  duration: number;
  /** -1 for an empty edit. */
  mediaTime: number;
}
export interface TrackTiming {
  handler: string;
  duration: number;
  /** Null when the track has no edit list. */
  edits: Edit[] | null;
}
export interface MovieTiming {
  timescale: number;
  duration: number;
  tracks: TrackTiming[];
}

interface Box {
  type: string;
  body: number;
  end: number;
}

function children(b: Uint8Array, from: number, to: number): Box[] {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const out: Box[] = [];
  for (let p = from; p + 8 <= to; ) {
    let size = v.getUint32(p);
    let body = p + 8;
    if (size === 1) {
      size = Number(v.getBigUint64(p + 8));
      body = p + 16;
    } else if (size === 0) size = to - p;
    if (size < 8 || p + size > to) throw new Error(`bad box at ${p}`);
    out.push({ type: String.fromCharCode(...b.subarray(p + 4, p + 8)), body, end: p + size });
    p += size;
  }
  return out;
}

function one(boxes: Box[], type: string): Box {
  const box = boxes.find((x) => x.type === type);
  if (!box) throw new Error(`no ${type} box`);
  return box;
}

/** Timing of every track of `file` (a whole MP4, or just its moov box). */
export function movieTiming(file: Uint8Array): MovieTiming {
  const v = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const u = (p: number, wide: boolean): number => (wide ? Number(v.getBigUint64(p)) : v.getUint32(p));
  const moov = one(children(file, 0, file.length), 'moov');
  const kids = children(file, moov.body, moov.end);
  const mvhd = one(kids, 'mvhd');
  const mv1 = file[mvhd.body] === 1;
  const timescale = v.getUint32(mvhd.body + (mv1 ? 20 : 12));
  const duration = u(mvhd.body + (mv1 ? 24 : 16), mv1);
  const tracks = kids
    .filter((k) => k.type === 'trak')
    .map((trak): TrackTiming => {
      const parts = children(file, trak.body, trak.end);
      const tkhd = one(parts, 'tkhd');
      const tk1 = file[tkhd.body] === 1;
      const mdia = one(parts, 'mdia');
      const hdlr = one(children(file, mdia.body, mdia.end), 'hdlr');
      const handler = String.fromCharCode(...file.subarray(hdlr.body + 8, hdlr.body + 12));
      const edts = parts.find((p) => p.type === 'edts');
      let edits: Edit[] | null = null;
      if (edts) {
        const elst = one(children(file, edts.body, edts.end), 'elst');
        const e1 = file[elst.body] === 1;
        const step = e1 ? 20 : 12;
        edits = [];
        for (let i = 0; i < v.getUint32(elst.body + 4); i++) {
          const q = elst.body + 8 + i * step;
          const mediaTime = e1 ? Number(v.getBigInt64(q + 8)) : v.getInt32(q + 4);
          edits.push({ duration: u(q, e1), mediaTime });
        }
      }
      return { handler, duration: u(tkhd.body + (tk1 ? 28 : 20), tk1), edits };
    });
  return { timescale, duration, tracks };
}

/** Presentation length of a track's edit list, movie timescale units. */
export const editsLength = (t: TrackTiming): number => (t.edits ?? []).reduce((n, e) => n + e.duration, 0);
