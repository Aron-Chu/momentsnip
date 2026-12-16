// endMovieAt on hand-built moov boxes: both ways of ending a track (cut its edit list in place, or add one).
import { describe, expect, it } from 'vitest';
import { endMovieAt } from '../../src/engine/mp4-end';
import { editsLength, movieTiming, type Edit } from '../engine/mp4-tracks';

const TS = 1000;

function u32s(...values: number[]): Uint8Array {
  const b = new Uint8Array(values.length * 4);
  values.forEach((x, i) => new DataView(b.buffer).setInt32(i * 4, x | 0));
  return b;
}
function box(type: string, ...parts: Uint8Array[]): Uint8Array {
  const size = 8 + parts.reduce((n, p) => n + p.length, 0);
  const b = new Uint8Array(size);
  new DataView(b.buffer).setUint32(0, size);
  b.set([...type].map((c) => c.charCodeAt(0)), 4);
  let p = 8;
  for (const part of parts) {
    b.set(part, p);
    p += part.length;
  }
  return b;
}

/** A track `duration` long (movie timescale), with `edits` as its edit list when given. */
function trak(handler: string, duration: number, edits?: Edit[]): Uint8Array {
  const tkhd = box('tkhd', u32s(0xf, 0, 0, 1, 0, duration), new Uint8Array(60));
  const hdlr = box('hdlr', u32s(0, 0), new TextEncoder().encode(handler), new Uint8Array(13));
  const edts = edits && box('edts', box('elst', u32s(0, edits.length, ...edits.flatMap((e) => [e.duration, e.mediaTime, 0x10000]))));
  return box('trak', tkhd, ...(edts ? [edts] : []), box('mdia', hdlr));
}
function moov(duration: number, ...traks: Uint8Array[]): Uint8Array {
  return box('moov', box('mvhd', u32s(0, 0, 0, TS, duration), new Uint8Array(80)), ...traks);
}

describe('endMovieAt', () => {
  it('adds an edit list to a track that has none, when the moov may grow', () => {
    const before = moov(4000, trak('vide', 4000), trak('soun', 4000, [{ duration: 4000, mediaTime: 1024 }]));
    const out = endMovieAt(before, 2, true)!;
    expect(out.length).toBe(before.length + 36); // one edts box, the moov size follows
    const m = movieTiming(out);
    expect(m.duration).toBe(2000);
    expect(m.tracks.map((t) => [t.handler, t.duration, t.edits])).toEqual([
      ['vide', 2000, [{ duration: 2000, mediaTime: 0 }]],
      ['soun', 2000, [{ duration: 2000, mediaTime: 1024 }]],
    ]);
  });

  it('leaves the movie alone when a track needs an edit list and the moov may not grow', () => {
    const before = moov(4000, trak('vide', 4000), trak('soun', 4000, [{ duration: 4000, mediaTime: 1024 }]));
    expect(endMovieAt(before, 2, false)).toBeNull();
  });

  it('cuts existing edit lists in place, an empty edit at the start included', () => {
    // A video track that starts 21 ms after the audio, as ffmpeg writes it for a source with AAC priming.
    const before = moov(
      4021,
      trak('vide', 4021, [
        { duration: 21, mediaTime: -1 },
        { duration: 4000, mediaTime: 0 },
      ]),
      trak('soun', 4021, [{ duration: 4021, mediaTime: 1024 }]),
    );
    for (const canGrow of [true, false]) {
      const out = endMovieAt(before, 2, canGrow)!;
      expect(out.length).toBe(before.length);
      const m = movieTiming(out);
      expect(m.duration).toBe(2000);
      for (const t of m.tracks) expect([t.duration, editsLength(t)]).toEqual([2000, 2000]);
      expect(m.tracks[0]!.edits).toEqual([
        { duration: 21, mediaTime: -1 },
        { duration: 1979, mediaTime: 0 },
      ]);
    }
  });

  it('changes nothing when no track is longer than the end', () => {
    expect(endMovieAt(moov(2000, trak('vide', 2000), trak('soun', 1990, [{ duration: 1990, mediaTime: 0 }])), 2, true)).toBeNull();
  });

  it('leaves the movie alone when a timing box is too short to hold its fields', () => {
    const hdlr = box('mdia', box('hdlr', u32s(0, 0), new TextEncoder().encode('vide'), new Uint8Array(13)));
    // An empty mvhd at the very end of the moov: the timescale would be read past the buffer.
    expect(endMovieAt(box('moov', box('mvhd')), 2, true)).toBeNull();
    // A tkhd that stops before its duration: the duration would be read from the next box.
    expect(endMovieAt(moov(4000, box('trak', box('tkhd', u32s(0, 0, 0)), hdlr)), 2, true)).toBeNull();
    // An elst with no entry count, last in the moov.
    const tkhd = box('tkhd', u32s(0, 0, 0, 1, 0, 4000));
    expect(endMovieAt(moov(4000, box('trak', tkhd, box('edts', box('elst')))), 2, true)).toBeNull();
  });
});
