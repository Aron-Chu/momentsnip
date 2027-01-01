// A media playlist can change its setup (EXT-X-MAP) midway, as with a stitched-in ad. Mediabunny copies every
// segment with the setup of the first one listed, so it is handed a playlist with one setup only.
import { parseAttributes } from '../detect/hls-probe';

/** A run of segments read with one setup. */
interface Part {
  /** The EXT-X-MAP attributes that name the setup. */
  uri: string;
  range: string | undefined;
  /** Its first line: the one after the segment before it. */
  line: number;
  /** Its start, seconds, on the playlist's timeline. */
  time: number;
  sequence: number;
  discontinuity: number;
}

/** The parts of a playlist that hold a section, and the playlist that lists nothing else. */
export interface HlsCut {
  /** The setups in use, in order, as absolute URLs. */
  setups: { url: string; range: string | undefined }[];
  text: string;
  /** Seconds of the playlist's timeline left out before the first segment. */
  skipped: number;
}

/**
 * Cuts the playlist `text` down to the parts that hold `start`..`end` (its own timeline, 0 at the first segment
 * listed). Null when it has one setup throughout. A part the section enters by `slack` seconds or less is left out.
 */
export function cutToParts(text: string, base: string, start: number, end: number, slack: number): HlsCut | null {
  const lines = text.split(/\r\n|\r|\n/).map((l) => l.trim());
  const parts: Part[] = [];
  let uri = '';
  let range: string | undefined;
  let line = 0;
  let time = 0;
  let duration = 0;
  let sequence = 0;
  let discontinuity = 0;
  let breaks = 0;
  lines.forEach((l, i) => {
    const value = l.slice(l.indexOf(':') + 1);
    if (l.startsWith('#EXT-X-MEDIA-SEQUENCE:')) sequence = parseInt(value, 10) || 0;
    else if (l.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) discontinuity = parseInt(value, 10) || 0;
    else if (l === '#EXT-X-DISCONTINUITY') breaks++;
    else if (l.startsWith('#EXTINF:')) duration = parseFloat(value) || 0;
    else if (l.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributes(value);
      uri = attrs.get('URI') ?? '';
      range = attrs.get('BYTERANGE');
    } else if (l && !l.startsWith('#')) {
      const last = parts.at(-1);
      if (!last || last.uri !== uri || last.range !== range) parts.push({ uri, range, line, time, sequence, discontinuity });
      time += duration;
      discontinuity += breaks;
      breaks = 0;
      sequence++;
      line = i + 1;
    }
  });
  if (parts.length < 2) return null;
  const until = (i: number): number => parts[i + 1]?.time ?? Infinity;
  // The part that holds the start, and the last one entered before the end.
  const a = parts.findIndex((_, i) => start < until(i) - slack);
  let b = a;
  while (until(b) < end - slack) b++;
  const first = parts[a]!;
  const next = parts[b + 1];
  const head = lines
    .slice(0, a ? parts[1]!.line : 0)
    .filter((l) => /^#(EXTM3U|EXT-X-(VERSION|TARGETDURATION|DEFINE))\b/.test(l));
  if (a) head.push(`#EXT-X-MEDIA-SEQUENCE:${first.sequence}`, `#EXT-X-DISCONTINUITY-SEQUENCE:${first.discontinuity}`);
  // Without it, a list that starts at a later number is taken for one that lost its first segments.
  if (a && lines.includes('#EXT-X-ENDLIST')) head.push('#EXT-X-PLAYLIST-TYPE:VOD');
  return {
    setups: parts.slice(a, b + 1).map((p) => ({ url: new URL(p.uri, base).href, range: p.range })),
    text: [...head, ...lines.slice(first.line, next?.line), ...(next ? ['#EXT-X-ENDLIST'] : [])].join('\n'),
    skipped: first.time,
  };
}
